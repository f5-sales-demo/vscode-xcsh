// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { setTimeout as delay } from 'node:timers/promises';
import {
  ContextError,
  DuplicateContextError,
  type ManagedTenantPage,
  normalizeXcshCredentialInput,
  savedContextOrigin,
  verifyDraftCredentials,
  XCSH_API_TOKEN,
  XCSH_API_URL,
} from '@f5-sales-demo/xcsh-f5-core/login';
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
import type { ProfileDraft } from '../contextAddWizard';
import { credentialValidationFailureMessage } from '../contextCredentialValidation';
import {
  type ConnectionPresentation,
  copyProfileSelector,
  joinDetails,
  matchesContextSearch,
  presentConnection,
  presentConnections,
  presentDestination,
  presentManagedTenant,
  presentRecentScope,
  profileDetails,
} from '../contextPresentation';
import { EditorScopeView } from './editorScopeView';
import { promptScopeToken, QuickScopeView } from './quickScopeView';
import type { ScopeRow, ScopeScreen, ScopeView } from './scopeView';

const OPERATING: ScopeTenant = { tenant: { kind: 'operating' } };
const RECENT_FOR_MS = 24 * 60 * 60 * 1000;
type Screen = Omit<ScopeScreen, 'title' | 'total'>;
export type ScopeReview = 'automatic' | 'always' | 'exactRecent';

export class ScopeController {
  private static readonly current = new WeakMap<ContextManager, ScopeController>();
  private readonly lifetime = new AbortController();
  private readonly view: ScopeView;
  private title: string;
  private readonly total = 3;
  private readonly complete: () => void;
  readonly closed: Promise<void>;
  private request?: AbortController;
  private showProgress = true;
  private generation = 0;
  private endpoint = '';
  private token = '';
  private tokenOrigin = '';
  private profile?: XCSHContext;
  private active?: XCSHContext | null;
  private connections = new Map<string, ConnectionPresentation>();
  private source?: ScopeSource;
  private search = '';
  private firstTenantPage?: Extract<ManagedTenantPage, { kind: 'available' }>;
  private returnToProfiles?: () => void;

  constructor(
    private readonly manager: ContextManager,
    private readonly mode: 'create' | 'apply',
    private readonly surface: 'quickInput' | 'editor',
    private readonly reviewMode: ScopeReview,
  ) {
    this.title = mode === 'create' ? vscode.l10n.t('Create F5 Login Profile') : vscode.l10n.t('Apply F5 Login Profile');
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

  async run(initial?: string | VerifiedScopeHistoryEntry, { showProgress = true } = {}): Promise<void> {
    this.showProgress = showProgress;
    ScopeController.current.get(this.manager)?.dispose();
    ScopeController.current.set(this.manager, this);
    try {
      this.generation = await this.manager.beginScopeReview(this.lifetime.signal);
      this.active = await this.manager.getActiveContext();
      if (this.lifetime.signal.aborted) {
        return;
      }
      if (this.mode === 'create') {
        this.editEndpoint();
      } else {
        const { choices } = this.manager.inspectContextChoices();
        this.connections = presentConnections(choices.flatMap(({ context }) => (context ? [context] : [])));
        if (typeof initial === 'string') {
          this.openProfile(initial, () => this.pickProfile());
        } else if (initial) {
          this.openRecent(initial);
        } else {
          this.pickProfile();
        }
      }
      await this.closed;
    } catch (error) {
      if (!this.lifetime.signal.aborted) {
        throw error;
      }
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
    if (ScopeController.current.get(this.manager) === this) {
      ScopeController.current.delete(this.manager);
    }
    this.view.dispose();
    this.complete();
  }

  private show(screen: Screen): void {
    if (!this.lifetime.signal.aborted) {
      this.showProgress = true;
      const { back } = screen;
      this.view.show({
        title: this.title,
        total: this.total,
        ...screen,
        back:
          back &&
          (() => {
            this.request?.abort();
            back();
          }),
      });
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
    if (this.showProgress) {
      this.show({ ...screen, busy: true });
    }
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
        return { apiUrl, apiToken };
      },
      (draft) => this.reviewConnection(draft),
      (error) => this.creationError(error),
    );
  }

  private reviewConnection(draft: ProfileDraft): void {
    const { label, detail } = presentConnection({ name: '', apiUrl: draft.apiUrl });
    this.show({
      step: this.total,
      prompt: vscode.l10n.t('Review the verified connection.'),
      rows: [
        {
          label: vscode.l10n.t('Save connection · {0}', label),
          primary: true,
          detail,
          action: () => this.createConnection(draft),
        },
      ],
      back: () => this.enterToken(),
    });
  }

  private createConnection(draft: ProfileDraft): void {
    void this.work(
      { step: this.total, prompt: vscode.l10n.t('Saving the profile…') },
      async (signal) => {
        const name = await this.manager.saveScopeDraft(draft, this.generation, signal);
        this.token = '';
        return name;
      },
      (name) => {
        this.startApplyFlow();
        this.openProfile(name, () => this.pickProfile(), draft);
      },
      (error) => this.creationError(error),
    );
  }

  private startApplyFlow(): void {
    this.title = vscode.l10n.t('Apply F5 Login Profile');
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
            this.startApplyFlow();
            this.openProfile(profileId, () => {
              this.title = vscode.l10n.t('Create F5 Login Profile');
              this.enterToken();
            });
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
    this.search = '';
    this.firstTenantPage = undefined;
    this.returnToProfiles = back;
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
      const recent = presentRecentScope(
        this.connection(profile),
        entry,
        this.active,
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
          ...recent,
          label: fast ? vscode.l10n.t('Apply {0}', recent.label) : recent.label,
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

  private restartApply(profileId?: string): void {
    void this.work(
      { step: 1, prompt: vscode.l10n.t('Loading saved profiles…') },
      async (signal) => {
        const generation = await this.manager.beginScopeReview(signal);
        return { generation, active: await this.manager.getActiveContext() };
      },
      ({ generation, active }) => {
        this.generation = generation;
        this.active = active;
        if (profileId) {
          this.openProfile(profileId, () => this.pickProfile());
        } else {
          this.pickProfile();
        }
      },
      () => this.pickProfile(vscode.l10n.t('Could not read the workspace selection.')),
    );
  }

  private openProfile(profileId: string, back: () => void, draft?: ProfileDraft): void {
    try {
      const { context, raw } = this.manager.reviewContext(profileId);
      if (draft && (context.apiUrl !== draft.apiUrl || context.apiToken !== draft.apiToken)) {
        throw new ContextError(vscode.l10n.t('The saved profile changed. Select it again.'));
      }
      this.setProfile(context, { profileId, raw }, back);
      this.loadTenants();
    } catch {
      this.pickProfile(vscode.l10n.t('The saved profile is unavailable. Select another profile.'));
    }
  }

  private canApplyRecent(entry: VerifiedScopeHistoryEntry, raw: string): boolean {
    const age = Date.now() - Date.parse(entry.verifiedAt);
    return (
      (entry.selection.tenant.kind === 'operating' || Boolean(entry.routeName)) &&
      this.manager.isCurrentScopeHistory(entry, raw) &&
      (this.reviewMode === 'automatic' || (this.reviewMode === 'exactRecent' && age >= 0 && age < RECENT_FOR_MS))
    );
  }

  private openRecent(entry: VerifiedScopeHistoryEntry, fastRaw?: string): void {
    const { selection, routeName } = entry;
    try {
      const { context, raw } = this.manager.reviewContext(selection.profileId);
      this.setProfile(context, { profileId: selection.profileId, raw }, () => this.pickProfile());
      if (
        context.apiUrl !== selection.origin ||
        !this.manager.isCurrentScopeHistory(entry, raw) ||
        (selection.tenant.kind === 'managed' && !routeName)
      ) {
        this.pickProfile(vscode.l10n.t('The recent scope changed. Select the saved connection again.'));
        return;
      }
      const target = { tenant: selection.tenant, routeName };
      const back = () => this.pickProfile();
      if (this.reviewMode === 'automatic' || (fastRaw === raw && this.canApplyRecent(entry, raw))) {
        this.apply(target, selection.namespace);
      } else {
        this.prepareScope(target, selection.namespace, back);
      }
    } catch {
      this.pickProfile(vscode.l10n.t('The recent profile is unavailable. Select another profile.'));
    }
  }

  private loadTenants(value = '', cursor?: string, previous: Array<string | undefined> = [], debounce = false): void {
    const { profile, source } = this;
    if (!profile || !source) {
      return;
    }
    const initial = !value.trim() && !cursor;
    this.search = value;
    const back = this.returnToProfiles;
    const screen = this.tenantScreen(value);
    void this.work(
      this.firstTenantPage && debounce
        ? screen
        : { step: this.total - 1, prompt: vscode.l10n.t('Checking for managed tenants…'), back },
      async (signal) => {
        if (debounce) {
          await delay(180, undefined, { signal });
        }
        return this.manager.discoverScopeTenants(source, this.generation, value.trim(), cursor, signal);
      },
      (page) => {
        if (initial && !this.firstTenantPage) {
          if (
            (page.kind === 'unavailable' && !profile.delegatedAccess) ||
            (page.kind === 'available' && !page.tenants.length && !page.next)
          ) {
            this.chooseTenant(OPERATING, back);
            return;
          }
          if (page.kind === 'available') {
            this.firstTenantPage = page;
          }
        }
        this.showTenantPage(page, value, cursor, previous);
      },
      (error) => {
        this.showTenantPage(
          { kind: 'error', message: this.message(error, vscode.l10n.t('Managed tenant inventory is unavailable.')) },
          value,
          cursor,
          previous,
        );
      },
    );
  }

  private tenantScreen(value: string): Screen {
    return {
      step: this.total - 1,
      prompt: vscode.l10n.t('Choose a tenant or search by name or ID.'),
      search: {
        value,
        change: (query) => {
          if (this.search !== query) {
            this.loadTenants(query, undefined, [], true);
          }
        },
      },
      back: this.returnToProfiles,
    };
  }

  private showTenantPage(
    page: ManagedTenantPage,
    value = '',
    cursor?: string,
    previous: Array<string | undefined> = [],
  ): void {
    const profile = this.profile;
    if (!profile) {
      return;
    }
    this.search = value;
    const connection = this.connection(profile);
    const returnToPage = () => this.showTenantPage(page, value, cursor, previous);
    const operatingRow: ScopeRow = {
      label: connection.label,
      description: vscode.l10n.t('Operating tenant'),
      detail: connection.detail,
      action: () => this.chooseTenant(OPERATING, returnToPage),
    };

    if (page.kind !== 'available') {
      this.show({
        ...(this.firstTenantPage ? this.tenantScreen(value) : { step: this.total - 1, back: this.returnToProfiles }),
        prompt: vscode.l10n.t('Retry discovery or choose the operating tenant.'),
        status: page.kind === 'error' ? page.message : vscode.l10n.t('Managed tenant inventory is unavailable.'),
        error: true,
        rows: [
          { label: vscode.l10n.t('Retry discovery'), action: () => this.loadTenants(value, cursor, previous) },
          operatingRow,
        ],
      });
      return;
    }

    const managedRows: ScopeRow[] = page.tenants.map(({ routeName, tenantId }) => {
      const { label, fullName } = presentManagedTenant(routeName, tenantId);
      return {
        label,
        detail: fullName,
        action: () => this.chooseTenant({ tenant: { kind: 'managed', tenantId }, routeName }, returnToPage),
      };
    });
    const rows = value.trim() ? [...managedRows, operatingRow] : [operatingRow, ...managedRows];
    const next = page.next;
    if (next && next !== cursor && !previous.includes(next)) {
      rows.push({
        label: vscode.l10n.t('Next page'),
        action: () => this.loadTenants(value, next, [...previous, cursor]),
      });
    }
    if (previous.length) {
      const prior = previous.at(-1);
      rows.push({
        label: vscode.l10n.t('Previous page'),
        action: () => {
          if (!prior && !value.trim() && this.firstTenantPage) {
            this.showTenantPage(this.firstTenantPage);
          } else {
            this.loadTenants(value, prior, previous.slice(0, -1));
          }
        },
      });
    }
    this.show({
      ...this.tenantScreen(value),
      rows,
      status: !page.tenants.length && !next ? vscode.l10n.t('No matching managed tenants.') : undefined,
    });
  }

  private chooseTenant(target: ScopeTenant, back = () => this.pickProfile()): void {
    if (!this.profile) {
      return;
    }
    const namespace = this.manager.getRememberedNamespace(this.profile.name, target.tenant) ?? 'default';
    const enableDelegation = Boolean(
      this.firstTenantPage && target.tenant.kind === 'managed' && !this.profile.delegatedAccess,
    );
    if (this.reviewMode === 'automatic' && !enableDelegation) {
      this.apply(target, namespace);
      return;
    }
    this.prepareScope(target, namespace, back, true, enableDelegation);
  }

  private prepareScope(
    target: ScopeTenant,
    namespace: string,
    back: () => void,
    allowDefault = false,
    enableDelegation = false,
  ): void {
    const { profile, source } = this;
    if (!profile || !source) {
      return;
    }
    let verify = namespace;
    void this.work(
      {
        step: this.total,
        prompt: vscode.l10n.t('Verifying the workspace destination…'),
        summary: this.destination(profile, target, namespace),
      },
      async (signal) => {
        try {
          return await this.manager.prepareExactScope(
            source,
            target,
            verify,
            this.generation,
            signal,
            enableDelegation,
          );
        } catch (error) {
          if (!allowDefault || verify === 'default' || !(error instanceof MissingScopeNamespaceError)) {
            throw error;
          }
          verify = 'default';
          return this.manager.prepareExactScope(source, target, verify, this.generation, signal, enableDelegation);
        }
      },
      (prepared) => this.review(prepared, back, enableDelegation),
      (error) => this.scopeError(error, target, verify, enableDelegation),
    );
  }

  private review(prepared: PreparedScope, back: () => void, enableDelegation: boolean): void {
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
    const firstPage = this.firstTenantPage;
    this.show({
      step: this.total,
      prompt: vscode.l10n.t('Review the verified workspace destination.'),
      summary: enableDelegation ? this.delegationNotice() : undefined,
      rows: [
        {
          label: vscode.l10n.t('Apply · {0}', destination.label),
          primary: true,
          detail: destination.detail,
          action: () => this.apply(scope, namespace, prepared, enableDelegation),
        },
        ...(destination.fullName ? [{ label: vscode.l10n.t('Full name: {0}', destination.fullName) }] : []),
        ...(firstPage ? [{ label: vscode.l10n.t('Change tenant'), action: () => this.showTenantPage(firstPage) }] : []),
        {
          label: vscode.l10n.t('Details'),
          action: () =>
            this.showDetails(profile, scope, namespace, this.total, () =>
              this.review(prepared, back, enableDelegation),
            ),
        },
      ],
      back,
    });
  }

  private apply(target: ScopeTenant, namespace: string, prepared?: PreparedScope, enableDelegation = false): void {
    const { profile, source } = this;
    if (!profile || !source) {
      return;
    }
    void this.work(
      {
        step: this.total,
        prompt: vscode.l10n.t('Applying the scope…'),
        summary: this.destination(profile, target, namespace),
      },
      (signal) =>
        prepared
          ? prepared.apply(signal)
          : this.manager.applyExactScope(source, target, namespace, this.generation, signal),
      (changed) => {
        if (this.reviewMode !== 'automatic') {
          void vscode.window.showInformationMessage(
            changed
              ? vscode.l10n.t('Workspace scope applied.')
              : vscode.l10n.t('This workspace scope is already active.'),
          );
        }
        this.dispose();
      },
      (error) => {
        if (this.reviewMode === 'automatic' && !enableDelegation && error instanceof MissingScopeNamespaceError) {
          this.openResources(source, target, namespace, false);
        } else {
          this.scopeError(error, target, namespace, enableDelegation);
        }
      },
    );
  }

  private scopeError(error: unknown, target: ScopeTenant, namespace: string, enableDelegation = false): void {
    const { profile, source } = this;
    const missing = error instanceof MissingScopeNamespaceError;
    this.show({
      step: this.total,
      prompt: missing
        ? vscode.l10n.t('Choose a namespace from Resources.')
        : vscode.l10n.t('Review the destination and retry.'),
      status: this.message(error, vscode.l10n.t('Could not verify or apply the selected scope.')),
      error: true,
      summary: profile && [
        ...this.destination(profile, target, namespace),
        ...(missing && enableDelegation ? this.delegationNotice() : []),
      ],
      rows: [
        ...(missing && source
          ? [
              {
                label: vscode.l10n.t('Open Resources'),
                action: () => this.openResources(source, target, namespace, enableDelegation),
              },
            ]
          : []),
        { label: vscode.l10n.t('Choose a tenant'), action: () => this.restartApply(source?.profileId) },
        { label: vscode.l10n.t('Choose a saved connection'), action: () => this.restartApply() },
      ],
      back: this.returnToProfiles,
    });
  }

  private openResources(source: ScopeSource, target: ScopeTenant, namespace: string, enableDelegation: boolean): void {
    void this.work(
      { step: this.total, prompt: vscode.l10n.t('Opening Resources…') },
      (signal) =>
        this.manager.stageNamespaceSelection(source, target, namespace, this.generation, signal, enableDelegation),
      () => {
        this.dispose();
        void vscode.commands.executeCommand('xcsh.openResources');
      },
      (error) => this.scopeError(error, target, namespace, enableDelegation),
    );
  }

  private delegationNotice(): string[] {
    return [
      vscode.l10n.t('This profile will gain Delegated Access.'),
      vscode.l10n.t('Any saved SCIM credential will be removed.'),
    ];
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
