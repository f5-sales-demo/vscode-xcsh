// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import {
  ContextError,
  DuplicateContextError,
  isNamespaceName,
  normalizeXcshCredentialInput,
  savedContextOrigin,
  verifyDraftCredentials,
  XCSH_API_TOKEN,
  XCSH_API_URL,
} from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import {
  type ContextManager,
  MissingScopeNamespaceError,
  type PreparedScope,
  type ScopeSource,
  type ScopeTenant,
  type VerifiedScopeHistoryEntry,
} from '../../config/contextManager';
import type { XCSHContext } from '../../config/contextTypes';
import { credentialValidationFailureMessage } from '../contextCredentialValidation';
import {
  type ConnectionPresentation,
  copyProfileSelector,
  isActiveScope,
  joinDetails,
  matchesContextSearch,
  presentConnection,
  presentConnections,
  presentDestination,
  presentManagedTenant,
  profileDetails,
} from '../contextPresentation';
import { EditorScopeView } from './editorScopeView';
import { promptScopeToken, QuickScopeView } from './quickScopeView';
import type { ScopeRow, ScopeScreen, ScopeView } from './scopeView';

const OPERATING: ScopeTenant = { tenant: { kind: 'operating' } };
const RECENT_FOR_MS = 24 * 60 * 60 * 1000;
type Screen = Omit<ScopeScreen, 'title' | 'total'>;

export class ScopeController {
  private readonly lifetime = new AbortController();
  private readonly view: ScopeView;
  private readonly title: string;
  private readonly total: number;
  private readonly complete: () => void;
  readonly closed: Promise<void>;
  private request?: AbortController;
  private generation = 0;
  private endpoint = '';
  private token = '';
  private tokenOrigin = '';
  private profile?: XCSHContext;
  private active?: XCSHContext | null;
  private connections = new Map<string, ConnectionPresentation>();
  private source?: ScopeSource;
  private tenant?: ScopeTenant;
  private namespace = '';
  private search = '';
  private savedId?: string;
  private returnToProfiles?: () => void;
  private returnToTenant?: () => void;

  constructor(
    private readonly manager: ContextManager,
    private readonly mode: 'create' | 'apply',
    private readonly surface: 'quickInput' | 'editor',
    private readonly direct: boolean,
  ) {
    this.title = mode === 'create' ? vscode.l10n.t('Create Profile') : vscode.l10n.t('Apply Context');
    this.total = mode === 'create' ? 5 : 4;
    let complete = () => {};
    this.closed = new Promise<void>((resolve) => {
      complete = resolve;
    });
    this.complete = complete;
    this.view =
      surface === 'quickInput'
        ? new QuickScopeView(() => this.dispose())
        : new EditorScopeView(this.title, () => this.dispose());
  }

  async run(initial?: string | VerifiedScopeHistoryEntry): Promise<void> {
    try {
      this.generation = await this.manager.beginScopeReview(this.lifetime.signal);
      if (this.mode === 'create') {
        this.editEndpoint();
      } else {
        const { choices } = this.manager.inspectContextChoices();
        this.connections = presentConnections(choices.flatMap(({ context }) => (context ? [context] : [])));
        this.active = await this.manager.getActiveContext();
        if (this.lifetime.signal.aborted) {
          return;
        }
        if (typeof initial === 'string') {
          this.openProfile(initial, () => this.pickProfile());
        } else if (initial) {
          this.openRecent(initial);
        } else {
          this.pickProfile();
        }
      }
      await this.closed;
    } finally {
      this.dispose();
    }
  }

  dispose(): void {
    if (this.lifetime.signal.aborted) {
      return;
    }
    this.lifetime.abort();
    this.request?.abort();
    this.token = '';
    this.source = undefined;
    this.profile = undefined;
    this.view.dispose();
    this.complete();
  }

  private show(screen: Screen): void {
    if (!this.lifetime.signal.aborted) {
      this.view.show({ title: this.title, total: this.total, ...screen });
    }
  }

  private async work<T>(
    screen: Screen,
    operation: (signal: AbortSignal) => Promise<T>,
    use: (value: T) => void,
    fail: (error: unknown) => void,
  ): Promise<void> {
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    this.show({ ...screen, busy: true });
    try {
      const result = await operation(request.signal);
      if (!request.signal.aborted) {
        use(result);
      }
    } catch (error) {
      if (!request.signal.aborted) {
        fail(error);
      }
    }
  }

  private editEndpoint(status?: string): void {
    this.show({
      step: 1,
      prompt: vscode.l10n.t('Operating tenant HTTPS URL'),
      status,
      error: Boolean(status),
      input: {
        value: this.endpoint,
        accept: vscode.l10n.t('Continue'),
        change: (value) => {
          this.endpoint = value;
        },
        submit: () => {
          const url = normalizeXcshCredentialInput(this.endpoint, XCSH_API_URL);
          const origin = url && savedContextOrigin(url);
          if (!origin) {
            this.editEndpoint(vscode.l10n.t('Enter an HTTPS tenant URL.'));
            return;
          }
          if (this.tokenOrigin !== origin) {
            this.token = '';
            this.profile = undefined;
            this.source = undefined;
          }
          this.endpoint = origin;
          this.tokenOrigin = origin;
          this.enterToken();
        },
      },
    });
  }

  private enterToken(status?: string): void {
    const screen: Screen = {
      step: 2,
      prompt: vscode.l10n.t('Enter an API token in the masked prompt.'),
      summary: [this.endpoint],
      status,
      error: Boolean(status),
      back: () => this.editEndpoint(),
    };
    const open = async () => {
      if (this.surface === 'quickInput') {
        this.view.dispose();
      } else {
        this.show({ ...screen, back: undefined, busy: true });
      }
      const result = await promptScopeToken(this.title, this.token, this.total, this.lifetime.signal);
      if (!result) {
        if (this.surface === 'quickInput') {
          this.dispose();
        } else {
          this.enterToken(status);
        }
        return;
      }
      this.token = normalizeXcshCredentialInput(result.value, XCSH_API_TOKEN) ?? '';
      if (result.action === 'back') {
        this.editEndpoint();
      } else if (!this.token) {
        this.enterToken(vscode.l10n.t('Enter an API token.'));
      } else {
        this.verifyConnection();
      }
    };
    if (this.surface === 'quickInput' && !status) {
      void open();
    } else {
      this.show({ ...screen, rows: [{ label: vscode.l10n.t('Enter API Token'), action: () => void open() }] });
    }
  }

  private verifyConnection(): void {
    const apiUrl = this.endpoint;
    const apiToken = this.token;
    void this.work(
      { step: 2, prompt: vscode.l10n.t('Verifying the connection…'), summary: [apiUrl] },
      async (signal) => {
        const { validation } = await verifyDraftCredentials(apiUrl, apiToken, { signal, deferDiscovery: true });
        if (validation.status !== 'connected') {
          throw new ContextError(
            validation.failureReason === 'tenant_mismatch'
              ? vscode.l10n.t('The API returned a different tenant.')
              : credentialValidationFailureMessage(validation.failureReason),
          );
        }
        const duplicates = (await this.manager.getContexts()).filter(
          (profile) => profile.apiUrl === apiUrl && profile.apiToken === apiToken,
        );
        if (duplicates.length) {
          throw new DuplicateContextError(duplicates);
        }
        return { name: '', apiUrl, apiToken, defaultNamespace: 'default', delegatedAccess: true as const };
      },
      (profile) => {
        this.setProfile(profile, { kind: 'draft', context: profile }, () => this.enterToken());
        this.setTenant(OPERATING);
        this.checkNamespace('default');
      },
      (error) => this.creationError(error),
    );
  }

  private creationError(error: unknown): void {
    if (error instanceof DuplicateContextError) {
      this.show({
        step: 2,
        prompt: vscode.l10n.t('These credentials are already saved. Open an existing profile.'),
        summary: [this.endpoint],
        rows: [...presentConnections(error.profiles)].map(([profileId, connection]) => ({
          label: connection.label,
          detail: connection.detail,
          action: () => {
            this.token = '';
            this.openProfile(profileId, () => this.enterToken());
          },
        })),
        back: () => this.enterToken(),
      });
    } else {
      this.enterToken(this.message(error, vscode.l10n.t('Could not verify or save the profile.')));
    }
  }

  private setProfile(profile: XCSHContext, source: ScopeSource, back: () => void): void {
    this.profile = profile;
    this.source = source;
    this.tenant = undefined;
    this.namespace = '';
    this.search = '';
    this.returnToProfiles = back;
    this.returnToTenant = undefined;
  }

  private pickProfile(status?: string): void {
    this.source = undefined;
    this.profile = undefined;
    const { choices, unreadable } = this.manager.inspectContextChoices();
    const profiles = new Map(choices.flatMap(({ context }) => (context ? [[context.name, context] as const] : [])));
    this.connections = presentConnections([...profiles.values()]);
    type SearchRow = ScopeRow & { keywords: string[] };
    const rows = this.manager.getVerifiedScopeHistory().flatMap((entry): SearchRow[] => {
      const profile = profiles.get(entry.selection.profileId);
      if (!profile || profile.apiUrl !== entry.selection.origin) {
        return [];
      }
      const { selection, routeName } = entry;
      const scope = { tenant: selection.tenant, routeName };
      const destination = presentDestination(
        this.connection(profile),
        scope,
        selection.namespace,
        this.manager.getOperatingTenantFullName(profile),
      );
      let raw: string | undefined;
      try {
        raw = this.manager.reviewContext(profile.name).raw;
      } catch {
        return [];
      }
      const fast = this.canApplyRecent(entry, raw);
      return [
        {
          group: vscode.l10n.t('Recent Scopes'),
          label: fast ? vscode.l10n.t('Apply {0}', destination.label) : destination.label,
          description: isActiveScope(entry, this.active) ? vscode.l10n.t('Active') : undefined,
          detail: destination.detail,
          keywords: destination.keywords,
          action: () => this.openRecent(entry, fast ? raw : undefined),
          details: () => this.showDetails(profile, scope, selection.namespace, 1, () => render(query)),
        },
      ];
    });
    rows.push(
      ...[...profiles.values()].map((profile): SearchRow => {
        const connection = this.connection(profile);
        return {
          group: vscode.l10n.t('Saved Connections'),
          ...connection,
          action: () => this.openProfile(profile.name, () => render(query)),
          details: () => this.showDetails(profile, undefined, undefined, 1, () => render(query)),
        };
      }),
    );
    let query = '';
    const render = (value: string) => {
      query = value;
      const matches = rows.filter((row) => matchesContextSearch(row.keywords, value));
      this.show({
        step: 1,
        prompt: rows.length
          ? vscode.l10n.t('Choose a recent scope or saved connection.')
          : vscode.l10n.t('No saved connections are available.'),
        status:
          status ??
          (unreadable ? vscode.l10n.t('The saved profile directory is unavailable.') : undefined) ??
          (!matches.length && rows.length ? vscode.l10n.t('No matching scopes or connections.') : undefined),
        error: Boolean(status || unreadable),
        rows: matches,
        search: rows.length
          ? {
              value,
              change: (next) => {
                if (query !== next) {
                  render(next);
                }
              },
            }
          : undefined,
      });
    };
    render('');
  }

  private restartApply(): void {
    void this.work(
      { step: 1, prompt: vscode.l10n.t('Loading saved profiles…') },
      async (signal) => {
        const generation = await this.manager.beginScopeReview(signal);
        return { generation, active: await this.manager.getActiveContext() };
      },
      ({ generation, active }) => {
        this.generation = generation;
        this.active = active;
        this.pickProfile();
      },
      () => this.pickProfile(vscode.l10n.t('Could not read the workspace selection.')),
    );
  }

  private openProfile(profileId: string, back: () => void): void {
    try {
      const { context, raw } = this.manager.reviewContext(profileId);
      this.setProfile(context, { kind: 'saved', profileId, raw }, back);
      this.pickTenant();
    } catch {
      this.pickProfile(vscode.l10n.t('The saved profile is unavailable. Select another profile.'));
    }
  }

  private canApplyRecent(entry: VerifiedScopeHistoryEntry, raw: string): boolean {
    const age = Date.now() - Date.parse(entry.verifiedAt);
    return (
      this.direct &&
      (entry.selection.tenant.kind === 'operating' || Boolean(entry.routeName)) &&
      age >= 0 &&
      age < RECENT_FOR_MS &&
      this.manager.isCurrentScopeHistory(entry, raw)
    );
  }

  private openRecent(entry: VerifiedScopeHistoryEntry, fastRaw?: string): void {
    const { selection, routeName } = entry;
    try {
      const { context, raw } = this.manager.reviewContext(selection.profileId);
      this.setProfile(context, { kind: 'saved', profileId: selection.profileId, raw }, () => this.pickProfile());
      if (context.apiUrl !== selection.origin || (selection.tenant.kind === 'managed' && !routeName)) {
        this.pickTenant(vscode.l10n.t('Review the destination for this recent scope.'));
        return;
      }
      this.setTenant({ tenant: selection.tenant, routeName });
      if (fastRaw === raw && this.canApplyRecent(entry, raw)) {
        this.apply(selection.namespace);
      } else {
        this.checkNamespace(selection.namespace);
      }
    } catch {
      this.pickProfile(vscode.l10n.t('The recent profile is unavailable. Select another profile.'));
    }
  }

  private pickTenant(status?: string): void {
    if (!this.profile) {
      return;
    }
    this.show({
      step: this.total - 2,
      prompt: vscode.l10n.t('Choose a tenant.'),
      rows: [
        {
          label: this.connection(this.profile).label,
          description: vscode.l10n.t('Operating tenant'),
          detail: this.connection(this.profile).detail,
          action: () => this.chooseTenant(OPERATING),
        },
        { label: vscode.l10n.t('Managed tenant'), action: () => this.searchManaged(this.search) },
      ],
      status,
      error: Boolean(status),
      back: this.returnToProfiles,
    });
  }

  private searchManaged(value: string, cursor?: string, previous: Array<string | undefined> = []): void {
    const { profile, source } = this;
    if (!profile || !source) {
      return;
    }
    this.search = value;
    const back = () => {
      this.request?.abort();
      this.pickTenant();
    };
    const screen: Screen = {
      step: this.total - 2,
      prompt: vscode.l10n.t('Search managed tenants by name or ID.'),
      summary: [vscode.l10n.t('via {0}', this.connection(profile).label)],
      search: {
        value,
        change: (query) => {
          if (this.search !== query) {
            this.searchManaged(query);
          }
        },
      },
      back,
    };
    void this.work(
      screen,
      async (signal) => {
        if (!cursor && !previous.length) {
          await new Promise<void>((resolve) => {
            const timeout = setTimeout(resolve, 180);
            signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timeout);
                resolve();
              },
              { once: true },
            );
          });
        }
        signal.throwIfAborted();
        return this.manager.discoverScopeTenants(source, this.generation, value.trim(), cursor, signal);
      },
      (page) => {
        const rows: ScopeRow[] = [];
        if (page.kind === 'available') {
          rows.push(
            ...page.tenants.map(({ routeName, tenantId }) => {
              const { label, fullName } = presentManagedTenant(routeName, tenantId);
              return {
                label,
                detail: fullName,
                action: () =>
                  this.chooseTenant({ tenant: { kind: 'managed', tenantId }, routeName }, () =>
                    this.searchManaged(value, cursor, previous),
                  ),
              };
            }),
          );
          const next = page.next;
          if (next && next !== cursor && !previous.includes(next)) {
            rows.push({
              label: vscode.l10n.t('Next page'),
              action: () => this.searchManaged(value, next, [...previous, cursor]),
            });
          }
        } else {
          rows.push({ label: vscode.l10n.t('Refresh'), action: () => this.searchManaged(value, cursor, previous) });
        }
        if (previous.length) {
          rows.push({
            label: vscode.l10n.t('Previous page'),
            action: () => this.searchManaged(value, previous.at(-1), previous.slice(0, -1)),
          });
        }
        this.show({
          ...screen,
          rows,
          ...(page.kind !== 'available'
            ? { status: vscode.l10n.t('Managed tenant inventory is unavailable.'), error: true }
            : !page.tenants.length && { status: vscode.l10n.t('No matching managed tenants.') }),
        });
      },
      () => this.show({ ...screen, status: vscode.l10n.t('Managed tenant inventory is unavailable.'), error: true }),
    );
  }

  private setTenant(tenant: ScopeTenant): void {
    this.tenant = tenant;
    this.returnToTenant = () => this.pickTenant();
  }

  private chooseTenant(tenant: ScopeTenant, back?: () => void): void {
    const sameTenant =
      tenant.tenant.kind === 'operating'
        ? this.tenant?.tenant.kind === 'operating'
        : this.tenant?.tenant.kind === 'managed' &&
          tenant.tenant.tenantId === this.tenant.tenant.tenantId &&
          tenant.routeName === this.tenant.routeName;
    this.namespace = sameTenant ? this.namespace : '';
    this.setTenant(tenant);
    this.returnToTenant = back ?? this.returnToTenant;
    const remembered =
      this.namespace || (this.profile && this.manager.getRememberedNamespace(this.profile.name, tenant.tenant));
    this.loadNamespaces(undefined, remembered || 'default');
  }

  private loadNamespaces(status?: string, preferred?: string): void {
    const { profile, source, tenant } = this;
    if (!profile || !source || !tenant) {
      return;
    }
    const summary = this.destination(profile, tenant);
    const step = this.total - 1;
    const back = () => {
      this.request?.abort();
      this.returnToTenant?.();
    };
    const render = (names: string[], unavailable: boolean, hasVerifiedDefault: boolean) => {
      const namesWithDefault = hasVerifiedDefault
        ? ['default', ...names]
        : status && preferred === 'default'
          ? names.filter((name) => name !== 'default')
          : names;
      const choices = [...new Set(namesWithDefault)].sort(
        (a, b) => Number(b === preferred) - Number(a === preferred) || a.localeCompare(b),
      );
      this.show({
        step,
        summary,
        prompt: vscode.l10n.t('Choose a namespace.'),
        status:
          [status, unavailable ? vscode.l10n.t('Namespace inventory is unavailable.') : undefined]
            .filter(Boolean)
            .join(' ') || undefined,
        error: Boolean(unavailable || status),
        rows: [
          ...choices.map((name) => ({
            label: name,
            description: name === preferred ? vscode.l10n.t('Suggested') : undefined,
            action: () => this.checkNamespace(name),
          })),
          { label: vscode.l10n.t('Refresh'), action: () => this.loadNamespaces(undefined, preferred) },
          { label: vscode.l10n.t('Enter exact name'), action: () => this.enterNamespace() },
        ],
        back,
      });
    };
    void this.work(
      { step, summary, prompt: vscode.l10n.t('Loading namespaces…'), back },
      async (signal) => {
        const verifyDefault =
          preferred === 'default'
            ? this.manager.prepareExactScope(source, tenant, 'default', this.generation, signal).catch(() => undefined)
            : undefined;
        const inventory = await this.manager
          .readProspectiveNamespaces(source, tenant, this.generation, signal)
          .catch(() => undefined);
        return { inventory, hasVerifiedDefault: Boolean(await verifyDefault) };
      },
      ({ inventory, hasVerifiedDefault }) => render(inventory?.names ?? [], !inventory, hasVerifiedDefault),
      () => render([], true, false),
    );
  }

  private enterNamespace(status?: string): void {
    if (!this.profile || !this.tenant) {
      return;
    }
    this.show({
      step: this.total - 1,
      prompt: vscode.l10n.t('Enter the exact namespace name'),
      status,
      error: Boolean(status),
      summary: this.destination(this.profile, this.tenant),
      input: {
        value: this.namespace,
        accept: vscode.l10n.t('Verify'),
        change: (value) => {
          this.namespace = value;
        },
        submit: () => this.checkNamespace(this.namespace.trim()),
      },
      back: () => this.loadNamespaces(),
    });
  }

  private checkNamespace(namespace: string): void {
    const { profile, source, tenant } = this;
    if (!profile || !source || !tenant) {
      return;
    }
    if (!isNamespaceName(namespace)) {
      this.enterNamespace(vscode.l10n.t('Enter a valid exact namespace name.'));
      return;
    }
    this.namespace = namespace;
    void this.work(
      {
        step: this.total,
        prompt: vscode.l10n.t('Verifying the exact scope…'),
        summary: this.destination(profile, tenant, namespace),
      },
      (signal) => this.manager.prepareExactScope(source, tenant, namespace, this.generation, signal),
      (prepared) => this.review(prepared),
      (error) => this.scopeError(error),
    );
  }

  private review(prepared: PreparedScope): void {
    const profile = this.profile;
    if (!profile) {
      return;
    }
    const scope = { tenant: prepared.selection.tenant, routeName: prepared.routeName };
    const namespace = prepared.selection.namespace;
    const destination = presentDestination(
      this.connection(profile),
      scope,
      namespace,
      prepared.operatingTenantFullName,
    );
    const action =
      this.source?.kind === 'draft'
        ? vscode.l10n.t('Create and Apply · {0}', destination.label)
        : vscode.l10n.t('Apply · {0}', destination.label);
    this.show({
      step: this.total,
      prompt: vscode.l10n.t('Review the verified workspace destination.'),
      rows: [
        {
          label: action,
          description: destination.fullName ? vscode.l10n.t('Full name: {0}', destination.fullName) : undefined,
          detail: destination.detail,
          action: () => this.apply(namespace, prepared),
        },
        { label: vscode.l10n.t('Change namespace'), action: () => this.loadNamespaces(undefined, this.namespace) },
        { label: vscode.l10n.t('Change tenant'), action: () => this.pickTenant() },
        {
          label: vscode.l10n.t('Details'),
          action: () => this.showDetails(profile, scope, namespace, this.total, () => this.review(prepared)),
        },
      ],
      back: () => this.loadNamespaces(undefined, this.namespace),
    });
  }

  private apply(namespace: string, prepared?: PreparedScope): void {
    const { profile, source, tenant } = this;
    if (!profile || !source || !tenant) {
      return;
    }
    this.namespace = namespace;
    void this.work(
      {
        step: this.total,
        prompt: vscode.l10n.t('Applying the scope…'),
        summary: this.destination(profile, tenant, namespace),
      },
      async (signal) => {
        if (source.kind === 'saved') {
          return prepared
            ? prepared.apply(signal)
            : this.manager.applyExactScope(source, tenant, namespace, this.generation, signal);
        }
        const name = await this.manager.saveScopeDraft(
          { ...profile, defaultNamespace: namespace },
          this.generation,
          signal,
        );
        this.savedId = name;
        this.token = '';
        if (signal.aborted) {
          void vscode.window.showWarningMessage(
            vscode.l10n.t('Profile saved. Apply Context to select its workspace scope.'),
          );
          signal.throwIfAborted();
        }
        const { context, raw } = this.manager.reviewContext(name);
        if (context.apiUrl !== profile.apiUrl || context.apiToken !== profile.apiToken) {
          throw new ContextError(vscode.l10n.t('The saved profile changed. Select it again.'));
        }
        this.profile = context;
        this.source = { kind: 'saved', profileId: name, raw };
        return this.manager.applyExactScope(
          this.source,
          tenant,
          namespace,
          this.generation,
          signal,
          prepared?.operatingTenantFullName,
        );
      },
      (changed) => {
        void vscode.window.showInformationMessage(
          this.savedId === this.profile?.name
            ? vscode.l10n.t('Profile saved and workspace scope applied.')
            : changed
              ? vscode.l10n.t('Workspace scope applied.')
              : vscode.l10n.t('This workspace scope is already active.'),
        );
        this.dispose();
      },
      (error) => {
        if (source.kind === 'draft' && !this.savedId) {
          this.creationError(error);
        } else {
          this.scopeError(error);
        }
      },
    );
  }

  private scopeError(error: unknown): void {
    const status = this.message(error, vscode.l10n.t('Could not verify or apply the selected scope.'));
    if (this.savedId && (this.profile?.name === this.savedId || this.source?.kind === 'draft')) {
      this.show({
        step: this.total,
        prompt: vscode.l10n.t('Profile saved. The workspace scope could not be applied.'),
        status,
        error: true,
        summary: this.profile && this.destination(this.profile, this.tenant, this.namespace),
        rows: [
          {
            label: vscode.l10n.t('Review again'),
            action: () => {
              if (this.source?.kind === 'saved') {
                this.checkNamespace(this.namespace);
              } else if (this.savedId) {
                this.openProfile(this.savedId, () => this.restartApply());
              }
            },
          },
          {
            label: vscode.l10n.t('Choose another scope'),
            action: () => {
              if (this.source?.kind === 'draft' && this.savedId) {
                this.openProfile(this.savedId, () => this.restartApply());
              } else if (error instanceof MissingScopeNamespaceError) {
                this.loadNamespaces(status, 'default');
              } else {
                this.pickTenant();
              }
            },
          },
        ],
        back: () => this.restartApply(),
      });
    } else if (error instanceof MissingScopeNamespaceError) {
      this.loadNamespaces(status, 'default');
    } else {
      this.show({
        step: this.total - 1,
        prompt: vscode.l10n.t('Review the scope and retry.'),
        status,
        error: true,
        summary: this.profile && this.destination(this.profile, this.tenant, this.namespace),
        rows: [
          { label: vscode.l10n.t('Refresh namespaces'), action: () => this.loadNamespaces() },
          { label: vscode.l10n.t('Choose a tenant'), action: () => this.pickTenant() },
          ...(this.source?.kind === 'saved'
            ? [{ label: vscode.l10n.t('Choose a profile again'), action: () => this.restartApply() }]
            : []),
        ],
        back: this.returnToProfiles,
      });
    }
  }

  private destination(profile: XCSHContext, scope?: ScopeTenant, namespace?: string): string[] {
    const connection = this.connection(profile);
    const destination = scope ? presentDestination(connection, scope, namespace) : connection;
    return [joinDetails(destination.label, destination.detail) ?? destination.label];
  }

  private connection(profile: XCSHContext): ConnectionPresentation {
    return this.connections.get(profile.name) ?? presentConnection(profile);
  }

  private showDetails(
    profile: XCSHContext,
    scope: ScopeTenant | undefined,
    namespace: string | undefined,
    step: number,
    back: () => void,
  ): void {
    this.show({
      step,
      prompt: vscode.l10n.t('Details'),
      rows: [
        ...profileDetails(profile, scope, namespace).map((label) => ({ label })),
        ...(profile.name
          ? [
              {
                label: vscode.l10n.t('Copy Selector'),
                action: () => void copyProfileSelector(profile),
              },
            ]
          : []),
      ],
      back,
    });
  }

  private message(error: unknown, fallback: string): string {
    return error instanceof ContextError ? error.message : fallback;
  }
}
