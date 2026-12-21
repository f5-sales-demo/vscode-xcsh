// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  ContextError,
  type ContextHandoff,
  DuplicateContextError,
  delegatedApiBase,
  discoverManagedTenants,
  type ExportBundle,
  findManagedTenantById,
  type ImportResult,
  isContextId,
  isNamespaceName,
  isSavedContextToken,
  isSensitiveEnvKey,
  newContextId,
  type PreparedProfileImport,
  ProfileStore,
  parseSavedSelection,
  type SavedSelection,
  type ScimManagementResult,
  savedContextOrigin,
  type TenantSelection,
  validateDelegatedNamespaces,
  verifyDraftCredentials,
  verifyProfileSelection,
  XCSH_API_TOKEN,
  XCSH_API_URL,
  XCSH_NAMESPACE,
} from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import { TokenAuthProvider } from '../api/auth/tokenAuth';
import { XCSHClient } from '../api/client';
import { getLogger } from '../utils/logger';
import { getActiveContextPath, getContextPath, getLocalActiveContextPath, getLocalContextsDir } from './contextPaths';
import { isPointerContext } from './contextResolver';
import {
  activeContextLocator,
  type ContextManagerInterface,
  computeTokenHealth,
  isValidContextName,
  type XCSHContext,
} from './contextTypes';
import { LegacyContexts, readLegacyFile } from './legacyContexts';

const BINDING_KEY = 'xcsh.verifiedContext.v1';
const HISTORY_KEY = 'xcsh.verifiedContextHistory.v1';
const HISTORY_LIMIT = 8;
const INHERITED = 'environment';
type WorkspaceState = Pick<vscode.Memento, 'get' | 'update'>;
type VerifiedProfile = Awaited<ReturnType<typeof verifyProfileSelection>>;
type ActiveProfile = VerifiedProfile & { selection: SavedSelection; enableDelegation?: true };
export interface VerifiedScopeHistoryEntry {
  selection: SavedSelection;
  routeName?: string;
  verifiedAt: string;
  profileRevision?: string;
}

function profileRevision(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function workspaceBinding(selection: SavedSelection, profile: VerifiedProfile) {
  const routeName = profile.context.delegatedTenant?.routeName;
  return {
    ...selection,
    profileRevision: profileRevision(profile.raw),
    ...(routeName && { routeName }),
  };
}

export interface ScopeSource {
  readonly profileId: string;
  readonly raw: string;
}

export interface ScopeTenant {
  readonly tenant: TenantSelection;
  readonly routeName?: string;
}

export interface PreparedScope {
  readonly selection: SavedSelection;
  readonly routeName?: string;
  readonly operatingTenantFullName?: string;
  readonly apply: (signal: AbortSignal) => Promise<boolean>;
}

export class MissingScopeNamespaceError extends ContextError {
  constructor(readonly namespace: string) {
    super(vscode.l10n.t('Namespace {0} was not found.', namespace));
  }
}
export interface LegacyContextChoice {
  readonly label: string;
  readonly file: string;
  readonly workspace?: string;
}

export class ContextManager implements ContextManagerInterface, vscode.Disposable {
  private readonly logger = getLogger();
  private readonly store = new ProfileStore(undefined, undefined, () => this.logger.warn('context.read.failed'));
  private readonly legacy: LegacyContexts;
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly operatingTenantNames = new Map<string, { origin: string; revision: string; fullName: string }>();
  readonly onDidChangeContext = this.changed.event;
  private watcher?: vscode.Disposable;
  private folder?: string;
  private active?: ActiveProfile;
  private inherited?: XCSHContext;
  private pendingNamespace?: { context: XCSHContext; profile?: ActiveProfile };
  private selectionRequired = false;
  private generation = 0;
  private scopeRevision = 0;
  private restore: Promise<void> = Promise.resolve();
  private writes: Promise<void> = Promise.resolve();

  constructor(
    secrets: Pick<vscode.SecretStorage, 'get' | 'delete' | 'store'>,
    private readonly state?: WorkspaceState,
    private readonly globalState?: WorkspaceState,
  ) {
    this.legacy = new LegacyContexts(secrets);
  }

  private key(): string {
    return `${BINDING_KEY}:${this.folder ?? ''}`;
  }

  private historyKey(): string {
    return `${HISTORY_KEY}:${this.folder ?? ''}`;
  }

  initFileWatcher(folder?: string): void {
    if (this.watcher && this.folder === folder) {
      return;
    }
    this.watcher?.dispose();
    this.folder = folder;
    this.active = undefined;
    this.inherited = undefined;
    this.pendingNamespace = undefined;
    this.scopeRevision++;
    const generation = ++this.generation;
    const key = this.key();
    const saved = this.state?.get<unknown>(key);
    this.selectionRequired =
      saved !== undefined ||
      fs.existsSync(getActiveContextPath()) ||
      Boolean(folder && fs.existsSync(getLocalActiveContextPath(folder)));
    this.restore = this.writes.then(() => {
      if (generation !== this.generation) {
        return;
      }
      return this.restoreSelection(this.state?.get<unknown>(key), generation);
    });
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(path.dirname(this.store.contextsDir)), 'contexts/*.json'),
    );
    const update = () => {
      this.checkActive();
      this.changed.fire();
    };
    this.watcher = vscode.Disposable.from(
      watcher,
      watcher.onDidCreate(update),
      watcher.onDidChange(update),
      watcher.onDidDelete(update),
    );
    this.changed.fire();
  }

  private async restoreSelection(saved: unknown, generation: number): Promise<void> {
    try {
      if (saved === undefined) {
        const context = this.inheritedCandidate();
        if (!context) {
          return;
        }
        this.pendingNamespace = { context };
        const assertCurrent = () => this.assertGeneration(generation);
        const { name: namespace } = await this.verifyNamespace(
          context,
          context.defaultNamespace,
          assertCurrent,
          undefined,
          true,
        );
        assertCurrent();
        this.inherited = { ...context, defaultNamespace: namespace };
        this.pendingNamespace = undefined;
      } else {
        const selection = parseSavedSelection(saved);
        const binding = saved as Partial<VerifiedScopeHistoryEntry>;
        const prior = this.getVerifiedScopeHistory().find((entry) => isDeepStrictEqual(entry.selection, selection));
        const routeName = binding.routeName ?? prior?.routeName;
        const revision = binding.profileRevision ?? prior?.profileRevision;
        const { raw } = this.reviewContext(selection.profileId);
        if (
          (revision !== undefined && revision !== profileRevision(raw)) ||
          (selection.tenant.kind === 'managed' && !routeName)
        ) {
          throw new ContextError(
            vscode.l10n.t('The saved workspace scope changed. Select the saved connection again.'),
          );
        }
        const profile = await this.bindProfile(selection, generation, routeName, raw);
        this.pendingNamespace = { context: profile.context, profile };
        const assertCurrent = () => this.assertProfile(profile, generation);
        const { tenantFullName } = await this.verifyNamespace(profile.context, selection.namespace, assertCurrent);
        assertCurrent();
        this.rememberOperatingTenantName(profile, tenantFullName);
        this.active = profile;
        this.pendingNamespace = undefined;
      }
      this.scopeRevision++;
    } catch {
      if (generation === this.generation) {
        void vscode.window.showWarningMessage(
          vscode.l10n.t('The XC scope could not be verified. Select a namespace or profile to retry.'),
        );
      }
    } finally {
      if (generation === this.generation) {
        this.changed.fire();
      }
    }
  }

  private checkActive(): ActiveProfile | undefined {
    try {
      this.active?.assertCurrent();
      return this.active;
    } catch {
      this.active = undefined;
      this.selectionRequired = true;
      this.scopeRevision++;
      queueMicrotask(() => this.changed.fire());
      return undefined;
    }
  }

  private inheritedCandidate(): XCSHContext | null {
    if (this.selectionRequired) {
      return null;
    }
    const url = process.env[XCSH_API_URL];
    const apiUrl = url && savedContextOrigin(url);
    const apiToken = process.env[XCSH_API_TOKEN];
    const namespace = process.env[XCSH_NAMESPACE];
    if (!apiUrl || !apiToken || !isSavedContextToken(apiToken)) {
      return null;
    }
    return {
      name: INHERITED,
      apiUrl,
      apiToken,
      defaultNamespace: isNamespaceName(namespace) ? namespace : 'default',
    };
  }

  async getActiveContext(): Promise<XCSHContext | null> {
    await this.restore;
    return this.checkActive()?.context ?? this.inherited ?? null;
  }

  async getNamespaceSelectionContext(pendingOnly = false): Promise<XCSHContext | null> {
    const active = await this.getActiveContext();
    if (!pendingOnly && active) {
      return active;
    }
    const pending = this.pendingNamespace;
    try {
      pending?.profile?.assertCurrent();
      return pending?.context ?? null;
    } catch {
      return null;
    }
  }

  async getActiveContextName(): Promise<string | null> {
    return (await this.getActiveContext())?.name ?? null;
  }

  isSessionActivated(): boolean {
    return Boolean(this.checkActive());
  }

  async getHandoff(): Promise<ContextHandoff & { revision: number; inheritedNamespace?: string }> {
    await this.restore;
    return {
      selection: this.checkActive()?.selection ?? null,
      suppressInherited: this.selectionRequired || Boolean(this.pendingNamespace && !this.inherited),
      revision: this.scopeRevision,
      ...(this.inherited && { inheritedNamespace: this.inherited.defaultNamespace }),
    };
  }

  async getLaunchHandoff(): ReturnType<ContextManager['getHandoff']> {
    while (true) {
      const handoff = await this.getHandoff();
      const active = this.checkActive();
      if (handoff.revision !== this.scopeRevision) {
        continue;
      }
      if (!handoff.selection || !active) {
        return handoff;
      }

      const isCurrent = () => handoff.revision === this.scopeRevision && this.checkActive() === active;
      const controller = new AbortController();
      const subscription = this.onDidChangeContext(() => {
        if (!isCurrent()) {
          controller.abort();
        }
      });
      try {
        const verified = await verifyProfileSelection(this.store, handoff.selection, {
          expectedRoute: active.context.delegatedTenant?.routeName,
          signal: controller.signal,
        });
        if (verified.raw !== active.raw || verified.context.defaultNamespace !== handoff.selection.namespace) {
          throw new ContextError(vscode.l10n.t('xcsh could not verify the editor namespace for this launch.'));
        }
      } catch (error) {
        if (isCurrent()) {
          throw error;
        }
      } finally {
        subscription.dispose();
      }
      if (isCurrent()) {
        return handoff;
      }
    }
  }

  async getContexts(): Promise<XCSHContext[]> {
    return this.store.listContexts();
  }

  inspectContextChoices() {
    return this.store.inspectChoices();
  }

  getVerifiedScopeHistory(): VerifiedScopeHistoryEntry[] {
    const value = this.state?.get<unknown>(this.historyKey());
    if (!Array.isArray(value)) {
      return [];
    }
    return value
      .flatMap((entry) => {
        try {
          if (!entry || typeof entry !== 'object') {
            return [];
          }
          const candidate = entry as Record<string, unknown>;
          const selection = parseSavedSelection(candidate.selection);
          const verifiedAt = candidate.verifiedAt;
          const routeName = candidate.routeName;
          const revision = candidate.profileRevision;
          return typeof verifiedAt === 'string' && (routeName === undefined || typeof routeName === 'string')
            ? [
                {
                  selection,
                  routeName,
                  verifiedAt,
                  ...(typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision) && { profileRevision: revision }),
                },
              ]
            : [];
        } catch {
          return [];
        }
      })
      .slice(0, HISTORY_LIMIT);
  }

  getRememberedNamespace(profileId: string, tenant: TenantSelection): string | undefined {
    return this.getVerifiedScopeHistory().find(
      (entry) => entry.selection.profileId === profileId && isDeepStrictEqual(entry.selection.tenant, tenant),
    )?.selection.namespace;
  }

  async getContext(name: string): Promise<XCSHContext | null> {
    const active = await this.getActiveContext();
    if (active && (active.name === name || activeContextLocator(active) === name)) {
      return active;
    }
    try {
      return this.store.selectProfile(name);
    } catch {
      return null;
    }
  }

  prepareProfileImport(bundle: unknown): PreparedProfileImport {
    return this.store.prepareImport(bundle, { overwrite: true });
  }

  exportMaskedProfiles(names?: string[]): Promise<ExportBundle> {
    return this.store.exportContexts({ names, includeToken: false });
  }

  async commitProfileImport(prepared: PreparedProfileImport): Promise<ImportResult> {
    const result = await prepared.commit();
    this.checkActive();
    this.changed.fire();
    return result;
  }

  reviewContext(name: string) {
    return this.store.reviewTarget({ name });
  }

  getOperatingTenantFullName(profile: Pick<XCSHContext, 'name' | 'apiUrl'>): string | undefined {
    const cached = this.operatingTenantNames.get(profile.name);
    if (cached?.origin === profile.apiUrl) {
      try {
        const { context, raw } = this.reviewContext(profile.name);
        if (context.apiUrl === cached.origin && profileRevision(raw) === cached.revision) {
          return cached.fullName;
        }
      } catch {
        // The profile may have been removed since the list was read.
      }
    }
    return undefined;
  }

  private rememberOperatingTenantName(profile: ActiveProfile, fullName?: string): void {
    const { profileId, origin, tenant } = profile.selection;
    if (!profileId || tenant.kind !== 'operating') {
      return;
    }
    this.operatingTenantNames.delete(profileId);
    if (fullName) {
      this.operatingTenantNames.set(profileId, { origin, revision: profileRevision(profile.raw), fullName });
      if (this.operatingTenantNames.size > 64) {
        const oldest = this.operatingTenantNames.keys().next();
        if (!oldest.done) {
          this.operatingTenantNames.delete(oldest.value);
        }
      }
    }
  }

  async beginScopeReview(signal: AbortSignal): Promise<number> {
    await this.restore;
    signal.throwIfAborted();
    return this.generation;
  }

  isCurrentScopeHistory(entry: VerifiedScopeHistoryEntry, raw: string): boolean {
    return entry.profileRevision === profileRevision(raw);
  }

  private reviewScopeSource(source: ScopeSource, generation: number, signal: AbortSignal) {
    this.assertGeneration(generation, signal);
    const reviewed = this.reviewContext(source.profileId);
    if (reviewed.raw !== source.raw) {
      throw new ContextError(vscode.l10n.t('The saved profile changed. Select it again.'));
    }
    return reviewed;
  }

  private bindScopeSource(
    source: ScopeSource,
    target: ScopeTenant,
    namespace: string,
    generation: number,
    signal: AbortSignal,
    enableDelegation = false,
  ): Promise<ActiveProfile> {
    const { context, raw } = this.reviewScopeSource(source, generation, signal);
    const selection: SavedSelection = {
      profileId: context.name,
      origin: context.apiUrl,
      tenant: target.tenant,
      namespace,
    };
    return this.bindScope(
      context,
      raw,
      selection,
      generation,
      target.routeName,
      signal,
      () => this.assertReviewedProfile(source.profileId, raw),
      enableDelegation,
    );
  }

  private assertReviewedProfile(profileId: string, raw: string): void {
    if (this.reviewContext(profileId).raw !== raw) {
      throw new ContextError(vscode.l10n.t('The saved profile changed. Select it again.'));
    }
  }

  async discoverScopeTenants(
    source: ScopeSource,
    generation: number,
    query: string,
    cursor: string | undefined,
    signal: AbortSignal,
  ) {
    const { context } = this.reviewScopeSource(source, generation, signal);
    const page = await discoverManagedTenants(context.apiUrl, context.apiToken, query, cursor, signal);
    this.reviewScopeSource(source, generation, signal);
    return page;
  }

  async stageNamespaceSelection(
    source: ScopeSource,
    target: ScopeTenant,
    namespace: string,
    generation: number,
    signal: AbortSignal,
    enableDelegation = false,
  ): Promise<void> {
    await this.writes;
    const profile = await this.bindScopeSource(source, target, namespace, generation, signal, enableDelegation);
    const assertCurrent = () => this.assertProfile(profile, generation, signal);
    try {
      await this.verifyNamespace(profile.context, namespace, assertCurrent, signal);
    } catch (error) {
      if (!(error instanceof MissingScopeNamespaceError)) {
        throw error;
      }
    }
    assertCurrent();
    this.generation++;
    this.pendingNamespace = { context: profile.context, profile };
    this.changed.fire();
  }

  async prepareExactScope(
    source: ScopeSource,
    target: ScopeTenant,
    namespace: string,
    generation: number,
    signal: AbortSignal,
    enableDelegation = false,
  ): Promise<PreparedScope> {
    const { profile, operatingTenantFullName } = await this.verifyExactScope(
      source,
      target,
      namespace,
      generation,
      signal,
      enableDelegation,
    );
    const routeName = profile.context.delegatedTenant?.routeName;
    return {
      selection: profile.selection,
      routeName,
      operatingTenantFullName,
      apply: (applySignal) =>
        this.applyExactScope(
          source,
          { tenant: profile.selection.tenant, routeName },
          namespace,
          generation,
          applySignal,
          operatingTenantFullName,
          enableDelegation,
        ),
    };
  }

  private async verifyExactScope(
    source: ScopeSource,
    target: ScopeTenant,
    namespace: string,
    generation: number,
    signal: AbortSignal,
    enableDelegation = false,
  ) {
    const profile = await this.bindScopeSource(source, target, namespace, generation, signal, enableDelegation);
    const assertCurrent = () => this.assertProfile(profile, generation, signal);
    const { tenantFullName } = await this.verifyNamespace(profile.context, namespace, assertCurrent, signal);
    assertCurrent();
    this.rememberOperatingTenantName(profile, tenantFullName);
    return { profile, operatingTenantFullName: target.tenant.kind === 'operating' ? tenantFullName : undefined };
  }

  /** Use after approving an exact destination already displayed in the picker. */
  async applyExactScope(
    source: ScopeSource,
    target: ScopeTenant,
    namespace: string,
    generation: number,
    signal: AbortSignal,
    expectedOperatingTenantFullName?: string,
    enableDelegation = false,
  ): Promise<boolean> {
    if (target.tenant.kind === 'managed' && !target.routeName) {
      throw new ContextError(vscode.l10n.t('Select the managed tenant route again.'));
    }
    const { profile: exact, operatingTenantFullName } = await this.verifyExactScope(
      source,
      target,
      namespace,
      generation,
      signal,
      enableDelegation,
    );
    if (expectedOperatingTenantFullName && operatingTenantFullName !== expectedOperatingTenantFullName) {
      throw new ContextError(
        vscode.l10n.t('The operating tenant identity changed or is unavailable. Review the destination again.'),
      );
    }
    this.assertProfile(exact, generation, signal);
    const active = this.checkActive();
    if (
      active?.raw === exact.raw &&
      active.context.delegatedTenant?.routeName === exact.context.delegatedTenant?.routeName &&
      isDeepStrictEqual(active.selection, exact.selection)
    ) {
      return false;
    }
    await this.commitSelection(exact.selection, exact, generation, signal, true);
    return true;
  }

  async setActiveContext(
    name: string,
    tenant: TenantSelection = { kind: 'operating' },
    expectedRoute?: string,
    namespace = 'default',
    expectedRevision?: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    await this.restore;
    const generation = ++this.generation;
    const { context, raw } = this.store.reviewTarget({ name });
    if (expectedRevision !== undefined && raw !== expectedRevision) {
      throw new ContextError(vscode.l10n.t('The saved profile changed. Select it again.'));
    }
    const selection: SavedSelection = {
      profileId: name,
      origin: context.apiUrl,
      tenant,
      namespace: isNamespaceName(namespace) ? namespace : 'default',
    };
    const profile = await this.bindProfile(selection, generation, expectedRoute, raw, signal);
    const current = this.checkActive();
    const sameTenant =
      current !== undefined &&
      current.selection.profileId === selection.profileId &&
      current.selection.origin === selection.origin &&
      isDeepStrictEqual(current.selection.tenant, selection.tenant) &&
      current.context.delegatedTenant?.routeName === profile.context.delegatedTenant?.routeName;
    const requested = sameTenant ? current.selection.namespace : selection.namespace;
    const assertCurrent = () => this.assertProfile(profile, generation, signal);
    const { name: verified, tenantFullName } = await this.verifyNamespace(
      profile.context,
      requested,
      assertCurrent,
      signal,
      true,
      () => {
        if (sameTenant || (!this.active && !this.inherited)) {
          this.blockNamespace(profile.context, profile);
        }
      },
    ).catch((error: unknown) => {
      if (error instanceof MissingScopeNamespaceError && this.pendingNamespace?.context !== profile.context) {
        assertCurrent();
        this.pendingNamespace = { context: profile.context, profile };
        this.changed.fire();
      }
      throw error;
    });
    this.rememberOperatingTenantName(profile, tenantFullName);
    if (sameTenant && this.active === current && verified === requested) {
      return false;
    }
    await this.commitSelection({ ...selection, namespace: verified }, profile, generation, signal);
    return true;
  }

  private async bindProfile(
    selection: SavedSelection,
    generation: number,
    expectedRoute?: string,
    expectedRevision?: string,
    signal?: AbortSignal,
  ): Promise<ActiveProfile> {
    const target = { name: selection.profileId };
    const { context, raw } = this.store.reviewTarget(target);
    if (context.apiUrl !== selection.origin || (expectedRevision !== undefined && raw !== expectedRevision)) {
      throw new ContextError(vscode.l10n.t('The saved profile changed. Select it again.'));
    }
    return this.bindScope(context, raw, selection, generation, expectedRoute, signal, () => {
      if (this.store.reviewTarget(target).raw !== raw) {
        throw new ContextError(vscode.l10n.t('The saved profile changed. Select it again.'));
      }
    });
  }

  private async bindScope(
    context: XCSHContext,
    raw: string,
    selection: SavedSelection,
    generation: number,
    expectedRoute: string | undefined,
    signal: AbortSignal | undefined,
    assertCurrent: () => void,
    enableDelegation = false,
  ): Promise<ActiveProfile> {
    const delegatedTenant =
      selection.tenant.kind === 'managed' && (context.delegatedAccess || enableDelegation)
        ? await findManagedTenantById(context.apiUrl, context.apiToken, selection.tenant.tenantId, signal)
        : undefined;
    if (
      selection.tenant.kind === 'managed' &&
      (!delegatedTenant || (expectedRoute && delegatedTenant.routeName !== expectedRoute))
    ) {
      throw new ContextError(
        vscode.l10n.t('The managed tenant route changed or is unavailable. Select the tenant again.'),
      );
    }
    const profile: ActiveProfile = {
      context: { ...context, delegatedTenant, defaultNamespace: selection.namespace },
      raw,
      selection,
      assertCurrent,
      ...(delegatedTenant && enableDelegation && !context.delegatedAccess && { enableDelegation: true }),
    };
    this.assertProfile(profile, generation, signal);
    return profile;
  }

  private assertGeneration(generation: number, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (generation !== this.generation) {
      throw new ContextError(vscode.l10n.t('Workspace selection changed. Select the scope again.'));
    }
  }

  private assertProfile(profile: VerifiedProfile, generation: number, signal?: AbortSignal): void {
    this.assertGeneration(generation, signal);
    profile.assertCurrent();
  }

  private blockNamespace(context: XCSHContext, profile?: ActiveProfile): void {
    this.active = undefined;
    this.inherited = undefined;
    this.pendingNamespace = { context, profile };
    this.scopeRevision++;
    this.changed.fire();
  }

  private async verifyNamespace(
    context: XCSHContext,
    namespace: string,
    assertCurrent: () => void,
    signal?: AbortSignal,
    fallback = false,
    onMissing?: () => void,
  ): Promise<{ name: string; tenantFullName?: string }> {
    const deadline = AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
    const client = this.namespaceClient(context, assertCurrent);
    const read = async (name: string) => {
      assertCurrent();
      try {
        const actual = await client.readNamespace(name, deadline);
        await this.verifyManagedRoute(context, deadline);
        deadline.throwIfAborted();
        return actual && { name, tenantFullName: actual.tenantFullName };
      } catch {
        assertCurrent();
        throw new ContextError(
          vscode.l10n.t('Could not verify namespace {0}. Check access or refresh and retry.', name),
        );
      } finally {
        assertCurrent();
      }
    };
    if (!isNamespaceName(namespace)) {
      throw new ContextError(vscode.l10n.t('Enter a valid exact namespace name.'));
    }
    const present = await read(namespace);
    assertCurrent();
    if (present) {
      return present;
    }
    onMissing?.();
    if (fallback && namespace !== 'default') {
      const verifiedDefault = await read('default');
      assertCurrent();
      if (verifiedDefault) {
        return verifiedDefault;
      }
    }
    throw new MissingScopeNamespaceError(namespace);
  }

  private async commitSelection(
    selection: SavedSelection,
    verified: ActiveProfile,
    generation: number,
    signal?: AbortSignal,
    advanceGeneration = false,
  ): Promise<void> {
    const key = this.key();
    const historyKey = this.historyKey();
    const operation = this.writes.then(async () => {
      this.assertProfile(verified, generation, signal);
      const exact = verified.enableDelegation
        ? await this.approveDelegation(selection, verified, key, generation, signal ?? new AbortController().signal)
        : verified;
      const assertCurrent = () => {
        this.assertProfile(exact, generation, signal);
      };
      assertCurrent();
      const prior = this.state?.get<unknown>(key);
      const priorHistory = this.state?.get<unknown>(historyKey);
      const binding = workspaceBinding(selection, exact);
      const history = this.nextHistory(selection, exact.raw, binding.routeName);
      try {
        await this.state?.update(key, binding);
        assertCurrent();
        await this.state?.update(historyKey, history);
        assertCurrent();
      } catch (error) {
        if (this.state) {
          if (isDeepStrictEqual(this.state.get(key), binding)) {
            await this.state.update(key, prior);
          }
          if (isDeepStrictEqual(this.state.get(historyKey), history)) {
            await this.state.update(historyKey, priorHistory);
          }
        }
        throw error;
      }
      this.active = { ...exact, context: { ...exact.context, defaultNamespace: selection.namespace }, selection };
      this.inherited = undefined;
      this.pendingNamespace = undefined;
      this.selectionRequired = true;
      if (advanceGeneration) {
        this.generation++;
      }
      this.scopeRevision++;
      this.changed.fire();
    });
    this.writes = operation.catch(() => {});
    await operation;
  }

  private async approveDelegation(
    selection: SavedSelection,
    verified: ActiveProfile,
    key: string,
    generation: number,
    signal: AbortSignal,
  ): Promise<ActiveProfile> {
    const { profileId } = selection;
    const { context } = this.reviewScopeSource({ profileId, raw: verified.raw }, generation, signal);
    const next = { ...context, delegatedAccess: true as const };
    const previous = this.checkActive();
    await this.store.saveTarget({ name: profileId }, next, verified.raw);
    const { context: saved, raw } = this.reviewContext(profileId);
    if (!isDeepStrictEqual(saved, next)) {
      throw new ContextError(vscode.l10n.t('The saved profile changed. Select it again.'));
    }
    // A capability-only update retains the operating scope if the new destination fails.
    if (previous && previous === this.active && previous.selection.profileId === profileId) {
      const rebound = { ...previous, raw, assertCurrent: () => this.assertReviewedProfile(profileId, raw) };
      this.active = rebound;
      await this.state?.update(key, workspaceBinding(rebound.selection, rebound));
    }
    this.changed.fire();
    const { profile } = await this.verifyExactScope(
      { profileId, raw },
      { tenant: selection.tenant, routeName: verified.context.delegatedTenant?.routeName },
      selection.namespace,
      generation,
      signal,
    );
    return profile;
  }

  private nextHistory(selection: SavedSelection, raw: string, routeName?: string): VerifiedScopeHistoryEntry[] {
    const entry: VerifiedScopeHistoryEntry = {
      selection,
      routeName,
      verifiedAt: new Date().toISOString(),
      profileRevision: profileRevision(raw),
    };
    const scope = (value: VerifiedScopeHistoryEntry) =>
      JSON.stringify([value.selection.profileId, value.selection.tenant]);
    return [entry, ...this.getVerifiedScopeHistory().filter((value) => scope(value) !== scope(entry))].slice(
      0,
      HISTORY_LIMIT,
    );
  }

  addContext(context: XCSHContext, signal?: AbortSignal): Promise<string> {
    return this.saveNewProfile(context, () => signal?.throwIfAborted(), signal);
  }

  saveScopeDraft(
    draft: Pick<XCSHContext, 'apiUrl' | 'apiToken'>,
    generation: number,
    signal: AbortSignal,
  ): Promise<string> {
    return this.saveNewProfile(
      { ...draft, name: '', defaultNamespace: 'default' },
      () => this.assertGeneration(generation, signal),
      signal,
      true,
    );
  }

  private async saveNewProfile(
    context: XCSHContext,
    assertCurrent: () => void,
    signal?: AbortSignal,
    deferDiscovery = false,
  ): Promise<string> {
    assertCurrent();
    const { apiUrl, apiToken } = context;
    const duplicates = this.store.checkConnectionCredentials(apiUrl, apiToken);
    if (duplicates.length) {
      throw new DuplicateContextError(duplicates);
    }
    const { validation, delegatedAccess } = await verifyDraftCredentials(apiUrl, apiToken, {
      signal,
      deferDiscovery,
    });
    if (validation.status !== 'connected') {
      throw new ContextError(vscode.l10n.t('The API could not verify the supplied credentials.'));
    }
    assertCurrent();
    const name = newContextId();
    await this.store.saveTarget(
      { name },
      { ...context, name, delegatedAccess, metadata: { createdAt: new Date().toISOString() } },
      null,
    );
    this.changed.fire();
    return name;
  }

  async updateContext(
    name: string,
    updates: Partial<XCSHContext>,
    reviewedRaw?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const { context, raw } = this.reviewContext(name);
    if (reviewedRaw !== undefined && reviewedRaw !== raw) {
      throw new ContextError(vscode.l10n.t('The saved profile changed. Reopen the editor to review it again.'));
    }
    const next = { ...context, ...updates, name };
    if (next.apiUrl !== context.apiUrl || next.apiToken !== context.apiToken) {
      const origin = savedContextOrigin(next.apiUrl);
      if (!origin || (origin !== context.apiUrl && next.apiToken === context.apiToken)) {
        throw new ContextError(vscode.l10n.t('Provide a new API token when changing the tenant endpoint.'));
      }
      const { validation, delegatedAccess } = await verifyDraftCredentials(origin, next.apiToken, {
        signal,
      });
      if (validation.status !== 'connected') {
        throw new ContextError(vscode.l10n.t('The API could not verify the supplied credentials.'));
      }
      next.delegatedAccess = delegatedAccess;
      next.metadata = { ...next.metadata, lastRotatedAt: new Date().toISOString() };
    }
    await this.store.saveTarget({ name }, next, raw);
    this.checkActive();
    this.changed.fire();
  }

  async setContextEnv(name: string, key: string, value: string, reviewedRaw?: string): Promise<void> {
    const { context, raw } = this.reviewContext(name);
    const sensitiveKeys = new Set(context.sensitiveKeys);
    if (isSensitiveEnvKey(key)) {
      sensitiveKeys.add(key);
    }
    await this.updateContext(
      name,
      { env: { ...context.env, [key]: value }, sensitiveKeys: [...sensitiveKeys] },
      reviewedRaw ?? raw,
    );
  }

  async unsetContextEnv(name: string, key: string, reviewedRaw?: string): Promise<void> {
    const { context, raw } = this.reviewContext(name);
    const env = { ...context.env };
    delete env[key];
    await this.updateContext(
      name,
      { env, sensitiveKeys: context.sensitiveKeys?.filter((entry) => entry !== key) },
      reviewedRaw ?? raw,
    );
  }

  async setContextNamespace(
    name: string,
    namespace: string,
    expected?: XCSHContext,
    signal?: AbortSignal,
  ): Promise<void> {
    const pending = expected !== undefined && this.pendingNamespace?.context === expected;
    const context = await this.getNamespaceSelectionContext(pending);
    if (!context || name !== context.name || (expected && expected !== context)) {
      throw new ContextError(vscode.l10n.t('The active scope changed. Choose the namespace again.'));
    }
    const generation = ++this.generation;
    const profile = this.pendingNamespace?.context === context ? this.pendingNamespace.profile : this.active;
    const assertCurrent = () => {
      this.assertGeneration(generation, signal);
      profile?.assertCurrent();
      this.assertNamespaceScope(context);
    };
    const { tenantFullName } = await this.verifyNamespace(context, namespace, assertCurrent, signal);
    assertCurrent();
    if (profile) {
      this.rememberOperatingTenantName(profile, tenantFullName);
    }
    if (namespace === context.defaultNamespace && this.pendingNamespace?.context !== context) {
      return;
    }
    if (profile) {
      await this.commitSelection({ ...profile.selection, namespace }, profile, generation, signal);
    } else {
      this.inherited = { ...context, defaultNamespace: namespace };
      this.pendingNamespace = undefined;
      this.scopeRevision++;
      this.changed.fire();
    }
  }

  async recoverDeletedNamespace(context: XCSHContext): Promise<void> {
    this.assertActiveContext(context);
    this.blockNamespace(context, this.active);
    await this.setContextNamespace(context.name, 'default', context);
  }

  readNamespaceInventory(context: XCSHContext, signal?: AbortSignal) {
    return this.namespaceClient(context, () => this.assertNamespaceScope(context)).readNamespaceInventory(signal);
  }

  assertNamespaceScope(context: XCSHContext): void {
    const active = this.checkActive()?.context ?? this.inherited;
    if (active === context) {
      return;
    }
    if (this.pendingNamespace?.context === context) {
      this.pendingNamespace.profile?.assertCurrent();
      return;
    }
    throw new ContextError(vscode.l10n.t('The active scope changed. Choose the namespace again.'));
  }

  private namespaceClient(context: XCSHContext, assertCurrent: () => void): XCSHClient {
    const { apiUrl, apiToken, delegatedTenant } = context;
    return new XCSHClient(delegatedApiBase(apiUrl, delegatedTenant), new TokenAuthProvider({ apiUrl, apiToken }), {
      assertCurrent,
      delegatedTenant,
      verifyRoute: (signal) => this.verifyManagedRoute(context, signal),
    });
  }

  private async verifyManagedRoute(context: XCSHContext, signal?: AbortSignal): Promise<void> {
    const { apiUrl, apiToken, delegatedTenant } = context;
    if (delegatedTenant) {
      const route = await findManagedTenantById(apiUrl, apiToken, delegatedTenant.tenantId, signal);
      if (route?.routeName !== delegatedTenant.routeName) {
        throw new ContextError(vscode.l10n.t('The managed tenant route could not be verified.'));
      }
    }
  }

  async deleteContext(name: string, reviewedRaw?: string): Promise<void> {
    if (this.checkActive()?.context.name === name) {
      throw new ContextError(vscode.l10n.t('Switch profiles before deleting the active profile.'));
    }
    await this.store.deleteContext(name, reviewedRaw);
    this.operatingTenantNames.delete(name);
    this.checkActive();
    this.changed.fire();
  }

  manageScim(
    name: string,
    action: 'set' | 'validate' | 'remove',
    reviewedRaw: string,
    token?: string,
  ): Promise<ScimManagementResult> {
    return this.store.manageScim({ name }, action, token, reviewedRaw);
  }

  async validateContext(name: string): Promise<boolean> {
    const active = this.checkActive();
    if (active?.context.name === name) {
      try {
        await verifyProfileSelection(this.store, active.selection, {
          expectedRoute: active.context.delegatedTenant?.routeName,
        });
        return true;
      } catch {
        return false;
      }
    }
    const { context } = this.reviewContext(name);
    return (
      (await verifyDraftCredentials(context.apiUrl, context.apiToken, { deferDiscovery: true })).validation.status ===
      'connected'
    );
  }

  async validateSelection(selection: SavedSelection, expectedRoute?: string): Promise<boolean> {
    try {
      await verifyProfileSelection(this.store, selection, { expectedRoute });
      return true;
    } catch {
      return false;
    }
  }

  getTokenHealth(context: XCSHContext) {
    return computeTokenHealth(context.metadata?.expiresAt);
  }

  clearAllCachesPublic(): void {
    this.changed.fire();
  }

  assertActiveContext(expected: XCSHContext): void {
    const current = this.checkActive()?.context ?? this.inherited;
    if (current !== expected) {
      throw new ContextError(vscode.l10n.t('The active XC scope changed. Refresh and try again.'));
    }
  }

  async getClient(name: string, expected?: XCSHContext): Promise<XCSHClient> {
    const context = await this.getActiveContext();
    if (!context || (context.name !== name && activeContextLocator(context) !== name)) {
      throw new ContextError(vscode.l10n.t('Select the profile in this window before accessing its resources.'));
    }
    if (expected) {
      this.assertActiveContext(expected);
    }
    const active = this.active;
    const assertCurrent = () => this.assertActiveContext(context);
    const apiBase = delegatedApiBase(context.apiUrl, context.delegatedTenant);
    return new XCSHClient(apiBase, new TokenAuthProvider({ apiUrl: context.apiUrl, apiToken: context.apiToken }), {
      assertCurrent,
      delegatedTenant: context.delegatedTenant,
      verifyRoute: async (signal) => {
        if (!context.delegatedTenant) {
          return;
        }
        const result = await validateDelegatedNamespaces(context.apiUrl, context.apiToken, context.delegatedTenant, {
          timeoutMs: 5000,
          signal,
        });
        signal?.throwIfAborted();
        if (result.status !== 'connected') {
          if (this.active === active) {
            this.active = undefined;
            this.selectionRequired = true;
            this.scopeRevision++;
            this.changed.fire();
          }
          throw new ContextError(
            vscode.l10n.t('The managed tenant route could not be verified. Select the tenant again.'),
          );
        }
      },
    });
  }

  listLegacyContexts(workspace?: string): LegacyContextChoice[] {
    const list = (directory: string, workspace?: string) => {
      try {
        if (workspace && fs.realpathSync(directory) !== path.join(fs.realpathSync(workspace), '.xcsh', 'contexts')) {
          return [];
        }
        return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
          if (!entry.isFile() || !entry.name.endsWith('.json')) {
            return [];
          }
          const label = entry.name.slice(0, -5);
          return isValidContextName(label) && (workspace || !isContextId(label))
            ? [{ label, file: path.join(directory, entry.name), workspace }]
            : [];
        });
      } catch {
        return [];
      }
    };
    return [
      ...list(this.store.contextsDir),
      ...(workspace && vscode.workspace.isTrusted ? list(getLocalContextsDir(workspace), workspace) : []),
    ];
  }

  async migrateLegacy(choice: LegacyContextChoice, promoteInline: () => Promise<boolean>): Promise<string | undefined> {
    if (!this.listLegacyContexts(this.folder).some((entry) => entry.file === choice.file)) {
      throw new ContextError(vscode.l10n.t('The legacy context is outside the trusted profile locations.'));
    }
    const generation = this.generation;
    const raw = readLegacyFile(choice.file);
    const value: unknown = JSON.parse(raw);
    const pointer = choice.workspace ? (isPointerContext(value) ? value : undefined) : undefined;
    if (pointer && !isValidContextName(pointer.context)) {
      throw new ContextError(vscode.l10n.t('The legacy workspace link has an invalid target.'));
    }
    const name = pointer?.context ?? choice.label;
    const sourcePath = pointer ? getContextPath(name) : choice.file;
    const aliasKey = `xcsh.migratedProfile.${name}`;
    const alias =
      pointer && !fs.existsSync(sourcePath)
        ? this.globalState?.get<{ profileId: string; origin: string }>(aliasKey)
        : undefined;
    const source = alias ? this.store.targetPath({ name: alias.profileId }) : sourcePath;
    const sourceRaw = source === choice.file ? raw : readLegacyFile(source);
    const stored =
      alias || (pointer && isContextId(name))
        ? {
            context: this.store.resolveTarget({ name: alias?.profileId ?? name }),
            secret: undefined,
          }
        : await this.legacy.read(sourceRaw, name);
    if (alias && stored.context?.apiUrl !== alias.origin) {
      throw new ContextError(vscode.l10n.t('The migrated connection endpoint changed. Review the workspace link.'));
    }
    if (!stored.context) {
      throw new ContextError(
        vscode.l10n.t('The legacy connection could not be read. Review the file and credential storage.'),
      );
    }
    if (choice.workspace && !pointer && !(await promoteInline())) {
      return undefined;
    }

    const { context } = stored;
    const matches = this.store.checkConnectionCredentials(context.apiUrl, context.apiToken);
    const options = (profile: XCSHContext) => ({
      env: profile.env ?? {},
      sensitiveKeys: profile.sensitiveKeys ?? [],
      knowledgeSources: profile.knowledgeSources ?? [],
      includeSkills: profile.includeSkills ?? [],
      excludeSkills: profile.excludeSkills ?? [],
    });
    const existing = matches[0];
    if (matches.length > 1 || (existing && !isDeepStrictEqual(options(existing), options(context)))) {
      throw new ContextError(
        vscode.l10n.t('An existing connection has conflicting settings. Review the profiles before migrating.'),
      );
    }
    if (generation !== this.generation) {
      throw new ContextError(vscode.l10n.t('Workspace selection changed. Start migration again.'));
    }
    const profileId = existing?.name ?? (await this.addContext(context));
    const revision = this.reviewContext(profileId).raw;
    try {
      if (
        generation !== this.generation ||
        readLegacyFile(source) !== sourceRaw ||
        readLegacyFile(choice.file) !== raw
      ) {
        throw new ContextError(vscode.l10n.t('The legacy context or workspace selection changed. Review it again.'));
      }
      await this.setActiveContext(
        profileId,
        { kind: 'operating' },
        undefined,
        pointer?.overrides?.defaultNamespace ?? context.defaultNamespace,
        revision,
      );
    } catch (error) {
      if (!existing) {
        try {
          await this.store.deleteContext(profileId, revision);
        } catch {
          this.logger.warn('context.read.failed');
        }
      }
      this.changed.fire();
      throw error;
    }
    if (readLegacyFile(choice.file) === raw && this.reviewContext(profileId).raw === revision) {
      if (pointer) {
        const staging = fs.mkdtempSync(path.join(path.dirname(choice.file), '.migration-'));
        try {
          const file = path.join(staging, 'link.json');
          fs.writeFileSync(file, JSON.stringify({ context: profileId, overrides: pointer.overrides }, undefined, 2), {
            mode: 0o600,
          });
          if (readLegacyFile(choice.file) === raw) {
            fs.renameSync(file, choice.file);
          }
        } finally {
          fs.rmSync(staging, { recursive: true, force: true });
        }
      } else {
        if (!choice.workspace) {
          await this.globalState?.update(aliasKey, { profileId, origin: context.apiUrl });
        }
        if (readLegacyFile(choice.file) === raw) {
          fs.unlinkSync(choice.file);
          if (stored.secret) {
            await this.legacy.retireSecret(stored.secret);
          }
        }
      }
    }
    return profileId;
  }

  dispose(): void {
    ++this.generation;
    this.watcher?.dispose();
    this.changed.dispose();
  }
}
