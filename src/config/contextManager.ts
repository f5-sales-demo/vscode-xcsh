// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  ContextError,
  type ContextHandoff,
  DuplicateContextError,
  delegatedApiBase,
  type ExportBundle,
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
type ActiveProfile = VerifiedProfile & { selection: SavedSelection };
export interface VerifiedScopeHistoryEntry {
  selection: SavedSelection;
  routeName?: string;
  verifiedAt: string;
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
  readonly onDidChangeContext = this.changed.event;
  private watcher?: vscode.Disposable;
  private folder?: string;
  private active?: ActiveProfile;
  private inheritedNamespace?: string;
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
    this.inheritedNamespace = undefined;
    this.scopeRevision++;
    const generation = ++this.generation;
    const saved = this.state?.get<unknown>(this.key());
    this.selectionRequired =
      saved !== undefined ||
      fs.existsSync(getActiveContextPath()) ||
      Boolean(folder && fs.existsSync(getLocalActiveContextPath(folder)));
    this.restore = saved === undefined ? Promise.resolve() : this.restoreSelection(saved, generation);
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
      const selection = parseSavedSelection(saved);
      const verified = await verifyProfileSelection(this.store, selection);
      if (generation === this.generation) {
        this.active = {
          ...verified,
          selection: { ...selection, namespace: verified.context.defaultNamespace },
        };
        this.scopeRevision++;
      }
    } catch {
      if (generation === this.generation) {
        void vscode.window.showWarningMessage(
          vscode.l10n.t('The saved XC scope could not be verified. Select a profile again.'),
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

  private inheritedContext(): XCSHContext | null {
    if (this.selectionRequired) {
      return null;
    }
    const url = process.env[XCSH_API_URL];
    const apiUrl = url && savedContextOrigin(url);
    const apiToken = process.env[XCSH_API_TOKEN];
    const namespace = this.inheritedNamespace ?? process.env[XCSH_NAMESPACE];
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
    return this.checkActive()?.context ?? this.inheritedContext();
  }

  async getActiveContextName(): Promise<string | null> {
    return (await this.getActiveContext())?.name ?? null;
  }

  isSessionActivated(): boolean {
    return Boolean(this.checkActive());
  }

  async getHandoff(): Promise<ContextHandoff & { revision: number }> {
    await this.restore;
    return {
      selection: this.checkActive()?.selection ?? null,
      suppressInherited: this.selectionRequired,
      revision: this.scopeRevision,
    };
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
          return typeof verifiedAt === 'string' && (routeName === undefined || typeof routeName === 'string')
            ? [{ selection, routeName, verifiedAt }]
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

  async setActiveContext(
    name: string,
    tenant: TenantSelection = { kind: 'operating' },
    expectedRoute?: string,
    namespace = 'default',
    expectedRevision?: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const generation = ++this.generation;
    const { context, raw } = this.store.reviewTarget({ name });
    if (expectedRevision !== undefined && raw !== expectedRevision) {
      throw new ContextError(vscode.l10n.t('The saved profile changed. Select it again.'));
    }
    const selection = {
      profileId: name,
      origin: context.apiUrl,
      tenant,
      namespace: isNamespaceName(namespace) ? namespace : 'default',
    };
    const verified = await verifyProfileSelection(this.store, selection, { expectedRoute, signal });
    const current = this.checkActive();
    if (
      current &&
      current.selection.profileId === selection.profileId &&
      current.selection.origin === selection.origin &&
      isDeepStrictEqual(current.selection.tenant, selection.tenant) &&
      current.context.delegatedTenant?.routeName === verified.context.delegatedTenant?.routeName
    ) {
      current.assertCurrent();
      return false;
    }
    const next = { ...selection, namespace: verified.context.defaultNamespace };
    await this.commitSelection(next, verified, generation);
    return true;
  }

  private async commitSelection(
    selection: SavedSelection,
    verified: VerifiedProfile,
    generation: number,
  ): Promise<void> {
    const key = this.key();
    const operation = this.writes.then(async () => {
      const assertCurrent = () => {
        if (generation !== this.generation || key !== this.key()) {
          throw new ContextError(vscode.l10n.t('Workspace selection changed. Select the profile again.'));
        }
        verified.assertCurrent();
      };
      assertCurrent();
      const prior = this.state?.get<unknown>(key);
      await this.state?.update(key, selection);
      try {
        assertCurrent();
      } catch (error) {
        await this.state?.update(key, prior);
        throw error;
      }
      this.active = { ...verified, selection };
      this.selectionRequired = true;
      this.scopeRevision++;
      this.changed.fire();
      await this.rememberSelection(selection, verified.context.delegatedTenant?.routeName);
    });
    this.writes = operation.catch(() => {});
    await operation;
  }

  private async rememberSelection(selection: SavedSelection, routeName?: string): Promise<void> {
    const entry: VerifiedScopeHistoryEntry = {
      selection,
      routeName,
      verifiedAt: new Date().toISOString(),
    };
    const scope = (value: VerifiedScopeHistoryEntry) =>
      JSON.stringify([value.selection.profileId, value.selection.tenant]);
    const history = [entry, ...this.getVerifiedScopeHistory().filter((value) => scope(value) !== scope(entry))].slice(
      0,
      HISTORY_LIMIT,
    );
    try {
      await this.state?.update(this.historyKey(), history);
    } catch {
      this.logger.warn('context.read.failed');
    }
  }

  async addContext(context: XCSHContext, signal?: AbortSignal): Promise<string> {
    const { apiUrl, apiToken } = context;
    const duplicates = this.store.checkConnectionCredentials(apiUrl, apiToken);
    if (duplicates.length) {
      throw new DuplicateContextError(duplicates);
    }
    const { validation, delegatedAccess } = await verifyDraftCredentials(apiUrl, apiToken, {
      signal,
    });
    if (validation.status !== 'connected') {
      throw new ContextError(vscode.l10n.t('The API could not verify the supplied credentials.'));
    }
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

  async setContextNamespace(name: string, namespace: string, expected?: XCSHContext): Promise<void> {
    if (!isNamespaceName(namespace)) {
      throw new ContextError(vscode.l10n.t('Enter a valid namespace name.'));
    }
    const activeContext = await this.getActiveContext();
    if (expected) {
      this.assertActiveContext(expected);
    }
    if (name !== activeContext?.name) {
      throw new ContextError(vscode.l10n.t('The active scope changed. Choose the namespace again.'));
    }
    const active = this.active;
    if (!active) {
      this.inheritedNamespace = namespace;
      this.changed.fire();
      return;
    }
    const selection = { ...active.selection, namespace };
    await this.commitSelection(
      selection,
      { ...active, context: { ...active.context, defaultNamespace: namespace } },
      ++this.generation,
    );
  }

  async deleteContext(name: string, reviewedRaw?: string): Promise<void> {
    if (this.checkActive()?.context.name === name) {
      throw new ContextError(vscode.l10n.t('Switch profiles before deleting the active profile.'));
    }
    await this.store.deleteContext(name, reviewedRaw);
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
    const current = this.checkActive()?.context;
    if (current ? current !== expected : !isDeepStrictEqual(this.inheritedContext(), expected)) {
      throw new ContextError(vscode.l10n.t('The active XC scope changed. Refresh and try again.'));
    }
  }

  async getClient(name: string): Promise<XCSHClient> {
    const context = await this.getActiveContext();
    if (!context || (context.name !== name && activeContextLocator(context) !== name)) {
      throw new ContextError(vscode.l10n.t('Select the profile in this window before accessing its resources.'));
    }
    const active = this.active;
    const assertCurrent = () => this.assertActiveContext(context);
    const apiBase = delegatedApiBase(context.apiUrl, context.delegatedTenant);
    return new XCSHClient(apiBase, new TokenAuthProvider({ apiUrl: context.apiUrl, apiToken: context.apiToken }), {
      assertCurrent,
      delegatedTenant: context.delegatedTenant,
      verifyRoute: async () => {
        if (!context.delegatedTenant) {
          return;
        }
        const result = await validateDelegatedNamespaces(context.apiUrl, context.apiToken, context.delegatedTenant, {
          timeoutMs: 5000,
        });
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
