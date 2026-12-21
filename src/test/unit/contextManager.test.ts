// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ProfileStore, SCIM_VALIDATION_PATH } from '@f5-sales-demo/xcsh-f5-core/contexts';
import { XCSHClient } from '../../api/client';
import { ContextManager } from '../../config/contextManager';
import { getLocalContextsDir } from '../../config/contextPaths';
import { activeContextLocator } from '../../config/contextTypes';
import { XCSHApiError } from '../../utils/errors';

const origin = 'https://synthetic.example.test';
const profile = {
  name: 'fixture',
  apiUrl: origin,
  apiToken: 'fixture-token',
  defaultNamespace: 'default',
};

function memoryState() {
  const values = new Map<string, unknown>();
  return {
    get: <T>(key: string) => values.get(key) as T | undefined,
    update: jest.fn((key: string, value: unknown) => {
      values.set(key, value);
      return Promise.resolve();
    }),
  };
}

function secretStorage() {
  const values = new Map<string, string>();
  return {
    get: (key: string) => Promise.resolve(values.get(key)),
    store: (key: string, value: string) => {
      values.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string) => {
      values.delete(key);
      return Promise.resolve();
    },
  };
}

describe('verified editor contexts', () => {
  const originalEnv = process.env;
  let root: string;
  let store: ProfileStore;
  let state: ReturnType<typeof memoryState>;
  let secrets: ReturnType<typeof secretStorage>;
  let managers: ContextManager[];
  let fetchMock: jest.SpiedFunction<typeof fetch>;
  let namespaceRead: jest.SpiedFunction<XCSHClient['readNamespace']>;

  const manager = (workspace = root, workspaceState = state) => {
    const value = new ContextManager(secrets, workspaceState);
    managers.push(value);
    value.initFileWatcher(workspace);
    return value;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'xcsh-editor-contexts-'));
    process.env = { ...originalEnv, XDG_CONFIG_HOME: root };
    store = new ProfileStore();
    state = memoryState();
    secrets = secretStorage();
    managers = [];
    namespaceRead = jest
      .spyOn(XCSHClient.prototype, 'readNamespace')
      .mockImplementation((name) => Promise.resolve({ metadata: { name }, spec: {}, description: '' }));
    fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.endsWith('/managed_tenants_by_user')) {
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      return Promise.resolve(Response.json({ items: [{ name: 'default' }, { name: 'app' }] }));
    });
  });

  afterEach(() => {
    for (const value of managers) {
      value.dispose();
    }
    fetchMock.mockRestore();
    namespaceRead.mockRestore();
    process.env = originalEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('shares UUID files with other hosts and restores a verified workspace namespace', async () => {
    const a = manager();
    const id = await a.addContext(profile);
    const raw = store.reviewTarget({ name: id }).raw;
    expect(JSON.parse(raw)).toMatchObject({ id, version: 4, kind: 'connection' });
    expect(JSON.parse(raw)).not.toHaveProperty('defaultNamespace');
    await a.setActiveContext(id);
    await a.setContextNamespace(id, 'app');
    const before = await a.getHandoff();
    expect(a.getVerifiedScopeHistory()).toHaveLength(1);
    expect(a.getRememberedNamespace(id, { kind: 'operating' })).toBe('app');
    expect(await a.setActiveContext(id, { kind: 'operating' }, undefined, 'default', raw)).toBe(false);
    expect(await a.getHandoff()).toMatchObject({ revision: before.revision });
    expect((await a.getActiveContext())?.defaultNamespace).toBe('app');
    await expect(a.deleteContext(id, raw)).rejects.toThrow('Switch profiles');
    expect(store.reviewTarget({ name: id }).raw).toBe(raw);
    const other = await store.createContext({ ...profile, apiToken: 'other-token' });
    await a.setActiveContext(other.name);
    await a.setActiveContext(
      id,
      { kind: 'operating' },
      undefined,
      a.getRememberedNamespace(id, { kind: 'operating' }),
      raw,
    );
    expect(await a.getActiveContext()).toMatchObject({ name: id, defaultNamespace: 'app' });
    const reload = manager();
    expect(await reload.getActiveContext()).toMatchObject({ name: id, defaultNamespace: 'app' });
    expect(await manager(path.join(root, 'other')).getActiveContext()).toBeNull();
    const differentWindow = manager(root, memoryState());
    expect(await differentWindow.getActiveContext()).toBeNull();
  });

  it.each([200, 401])(
    'uses the latest scope when a namespace change supersedes a launch check (HTTP %s)',
    async (status) => {
      const value = manager();
      const saved = await store.createContext(profile);
      await value.setActiveContext(saved.name);
      let finishRead = (_value: Response) => {};
      let beginRead = () => {};
      let requestSignal: AbortSignal | null | undefined;
      const started = new Promise<void>((resolve) => {
        beginRead = resolve;
      });
      fetchMock.mockImplementationOnce((_url, options) => {
        requestSignal = options?.signal;
        beginRead();
        return new Promise<Response>((resolve) => {
          finishRead = resolve;
        });
      });
      const launch = value.getLaunchHandoff();
      await started;
      await value.setContextNamespace(saved.name, 'app');
      expect(requestSignal?.aborted).toBe(true);
      finishRead(status === 200 ? Response.json({ items: [{ name: 'default' }] }) : new Response(null, { status }));
      await expect(launch).resolves.toEqual(await value.getHandoff());
      expect((await launch).selection?.namespace).toBe('app');
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
      await expect(value.getLaunchHandoff()).rejects.toThrow('Unable to verify the selected tenant');
    },
  );

  it('previews and applies the exact namespace once while preserving a same-scope handoff', async () => {
    const value = manager();
    const profileId = (await store.createContext(profile)).name;
    const { raw } = value.reviewContext(profileId);
    const source = { profileId, raw };
    const target = { tenant: { kind: 'operating' as const } };
    const signal = new AbortController().signal;
    const generation = await value.beginScopeReview(signal);
    const prepared = await value.prepareExactScope(source, target, 'app', generation, signal);
    expect(await value.getActiveContext()).toBeNull();
    expect(state.update).not.toHaveBeenCalled();

    expect(await prepared.apply(signal)).toBe(true);
    const handoff = await value.getHandoff();
    const [history] = value.getVerifiedScopeHistory();
    expect(handoff.selection).toMatchObject({ profileId, namespace: 'app' });
    expect(history && value.isCurrentScopeHistory(history, raw)).toBe(true);
    expect(history && value.isCurrentScopeHistory(history, 'different revision')).toBe(false);
    expect(state.update.mock.calls.filter(([key]) => key.startsWith('xcsh.verifiedContext.v1'))).toHaveLength(1);
    const active = await value.getActiveContext();
    const nextGeneration = await value.beginScopeReview(signal);
    expect(await value.applyExactScope(source, target, 'app', nextGeneration, signal)).toBe(false);
    expect(await value.getHandoff()).toEqual(handoff);
    expect(await value.getActiveContext()).toBe(active);
    expect(state.update).toHaveBeenCalledTimes(2);
  });

  it('requires a new approval when the reviewed namespace disappears or workspace changes', async () => {
    const value = manager();
    const profileId = (await store.createContext(profile)).name;
    const source = { profileId, raw: value.reviewContext(profileId).raw };
    const signal = new AbortController().signal;
    const generation = await value.beginScopeReview(signal);
    const prepared = await value.prepareExactScope(
      source,
      { tenant: { kind: 'operating' } },
      'app',
      generation,
      signal,
    );

    namespaceRead.mockResolvedValueOnce(undefined);
    await expect(prepared.apply(signal)).rejects.toThrow('Namespace app was not found');
    expect(namespaceRead.mock.calls.map(([name]) => name)).toEqual(['app', 'app']);
    await expect(prepared.apply(AbortSignal.abort())).rejects.toThrow();
    value.initFileWatcher(path.join(root, 'other'));
    await expect(prepared.apply(signal)).rejects.toThrow('Workspace selection changed');
    expect(state.update).not.toHaveBeenCalled();
  });

  it('keeps the active scope and handoff while Resources recovers another tenant', async () => {
    const value = manager();
    const activeId = (await store.createContext(profile)).name;
    const targetId = (await store.createContext({ ...profile, apiUrl: 'https://other.example.test' })).name;
    await value.setActiveContext(activeId);
    const active = await value.getActiveContext();
    const handoff = await value.getHandoff();
    state.update.mockClear();

    const source = { profileId: targetId, raw: value.reviewContext(targetId).raw };
    const target = { tenant: { kind: 'operating' as const } };
    const signal = new AbortController().signal;
    const generation = await value.beginScopeReview(signal);
    namespaceRead.mockResolvedValueOnce(undefined);
    await value.stageNamespaceSelection(source, target, 'gone', generation, signal);
    const pending = await value.getNamespaceSelectionContext(true);
    expect(pending?.name).toBe(targetId);
    expect(await value.getNamespaceSelectionContext()).toBe(active);
    expect(await value.getHandoff()).toEqual(handoff);
    expect(state.update).not.toHaveBeenCalled();
    if (!pending) {
      throw new Error('Missing pending tenant');
    }
    await expect(value.setContextNamespace(targetId, 'app', pending, AbortSignal.abort())).rejects.toThrow();
    expect(await value.getHandoff()).toEqual(handoff);
    await value.setContextNamespace(targetId, 'app', pending, signal);
    expect((await value.getHandoff()).selection).toMatchObject({ profileId: targetId, namespace: 'app' });
    expect(await value.getNamespaceSelectionContext(true)).toBeNull();
    expect(state.update).toHaveBeenCalledTimes(2);
  });

  it('keeps the old scope when applying a new connection whose default namespace is missing', async () => {
    const value = manager();
    const activeId = (await store.createContext(profile)).name;
    const targetId = (await store.createContext({ ...profile, apiUrl: 'https://other.example.test' })).name;
    await value.setActiveContext(activeId);
    namespaceRead.mockResolvedValueOnce(undefined);

    await expect(value.setActiveContext(targetId)).rejects.toThrow('Namespace default was not found');
    expect(await value.getActiveContextName()).toBe(activeId);
    const pending = await value.getNamespaceSelectionContext(true);
    expect(pending?.name).toBe(targetId);
    await value.setContextNamespace(targetId, 'apps', pending ?? undefined);
    expect((await value.getHandoff()).selection).toMatchObject({ profileId: targetId, namespace: 'apps' });
  });

  it('rejects a Resources selection after the staged connection changes', async () => {
    const value = manager();
    const targetId = (await store.createContext(profile)).name;
    const source = { profileId: targetId, raw: value.reviewContext(targetId).raw };
    const signal = new AbortController().signal;
    const generation = await value.beginScopeReview(signal);
    await value.stageNamespaceSelection(source, { tenant: { kind: 'operating' } }, 'app', generation, signal);
    const pending = await value.getNamespaceSelectionContext(true);
    if (!pending) {
      throw new Error('Missing pending tenant');
    }
    await value.updateContext(targetId, { env: { FIXTURE: 'changed' } });
    expect(await value.getNamespaceSelectionContext(true)).toBeNull();
    await expect(value.setContextNamespace(targetId, 'app', pending, signal)).rejects.toThrow('scope changed');
    expect(state.update).not.toHaveBeenCalled();
  });

  it('binds display names to verified operating namespace reads and profile revisions', async () => {
    const value = manager();
    const saved = await store.createContext(profile);
    const raw = value.reviewContext(saved.name).raw;
    const source = { profileId: saved.name, raw };
    const target = { tenant: { kind: 'operating' as const } };
    const signal = new AbortController().signal;
    const generation = await value.beginScopeReview(signal);
    const namespace = { metadata: { name: 'app' }, spec: {}, description: '' };
    namespaceRead.mockResolvedValueOnce({ ...namespace, tenantFullName: 'synthetic-123' });
    const prepared = await value.prepareExactScope(source, target, 'app', generation, signal);
    expect(prepared.operatingTenantFullName).toBe('synthetic-123');
    expect(value.getOperatingTenantFullName(saved)).toBe('synthetic-123');
    expect(value.getOperatingTenantFullName({ ...saved, apiUrl: 'https://different.example.test' })).toBeUndefined();

    namespaceRead.mockResolvedValueOnce({ ...namespace, tenantFullName: 'reassigned-456' });
    await expect(prepared.apply(signal)).rejects.toThrow('The operating tenant identity changed or is unavailable');
    expect(state.update).not.toHaveBeenCalled();
    await value.updateContext(saved.name, { env: { FIXTURE: 'changed' } });
    expect(value.getOperatingTenantFullName(saved)).toBeUndefined();
  });

  it('rejects an exact approval after route reassignment or profile revision change', async () => {
    const value = manager();
    const profileId = (await store.createContext({ ...profile, delegatedAccess: true })).name;
    const source = { profileId, raw: value.reviewContext(profileId).raw };
    const signal = new AbortController().signal;
    const generation = await value.beginScopeReview(signal);
    let route = 'managed-example';
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        Response.json({
          access_config: [{ name: 'tenant-1', link: { name: route } }],
        }),
      ),
    );
    const prepared = await value.prepareExactScope(
      source,
      { tenant: { kind: 'managed', tenantId: 'tenant-1' }, routeName: route },
      'app',
      generation,
      signal,
    );
    route = 'different-example';
    await expect(prepared.apply(signal)).rejects.toThrow('The managed tenant route changed');
    route = 'managed-example';
    await value.updateContext(profileId, { env: { FIXTURE: 'changed' } });
    await expect(prepared.apply(signal)).rejects.toThrow('The saved profile changed');
    expect(state.update).not.toHaveBeenCalled();
  });

  it('rejects a namespace deleted after it was shown in the picker', async () => {
    const value = manager();
    const saved = await store.createContext(profile);
    await value.setActiveContext(saved.name);
    const active = await value.getActiveContext();
    const handoff = await value.getHandoff();
    const history = value.getVerifiedScopeHistory();
    namespaceRead.mockResolvedValueOnce(undefined);
    await expect(value.setContextNamespace(saved.name, 'app', active ?? undefined)).rejects.toThrow('not found');
    expect(await value.getHandoff()).toEqual(handoff);
    expect(value.getVerifiedScopeHistory()).toEqual(history);
  });

  it('keeps the saved scope for retry after an unavailable restore', async () => {
    const first = manager();
    const saved = await store.createContext(profile);
    await first.setActiveContext(saved.name);
    await first.setContextNamespace(saved.name, 'app');
    namespaceRead.mockRejectedValueOnce(new XCSHApiError(403));
    const reload = manager();
    expect(await reload.getActiveContext()).toBeNull();
    expect(await reload.getHandoff()).toMatchObject({ selection: null, suppressInherited: true });
    expect(await reload.getNamespaceSelectionContext()).toMatchObject({ defaultNamespace: 'app' });
    expect(await manager().getActiveContext()).toMatchObject({ defaultNamespace: 'app' });
  });

  it('keeps a missing restored namespace pending until a replacement is chosen', async () => {
    const first = manager();
    const saved = await store.createContext(profile);
    await first.setActiveContext(saved.name);
    await first.setContextNamespace(saved.name, 'app');
    namespaceRead.mockClear().mockResolvedValueOnce(undefined);
    const blocked = manager();
    expect(await blocked.getActiveContext()).toBeNull();
    expect(namespaceRead.mock.calls.map(([name]) => name)).toEqual(['app']);
    await blocked.setContextNamespace(saved.name, 'replacement');
    expect(await blocked.getActiveContext()).toMatchObject({ defaultNamespace: 'replacement' });
    namespaceRead.mockResolvedValueOnce(undefined);
    const missingAgain = manager();
    expect(await missingAgain.getActiveContext()).toBeNull();
    expect(await missingAgain.getNamespaceSelectionContext()).toMatchObject({ defaultNamespace: 'replacement' });
  });

  it('rejects late selection and rolls back a failed history write', async () => {
    const first = manager();
    const saved = await store.createContext(profile);
    await first.setActiveContext(saved.name);
    const before = await first.getHandoff();
    const history = first.getVerifiedScopeHistory();
    const update = state.update.getMockImplementation();
    if (!update) {
      throw new Error('Missing workspace state implementation');
    }
    state.update.mockImplementationOnce(update);
    state.update.mockRejectedValueOnce(new Error('history failed'));
    await expect(first.setContextNamespace(saved.name, 'app')).rejects.toThrow('history failed');
    expect(await first.getHandoff()).toEqual(before);
    expect(first.getVerifiedScopeHistory()).toEqual(history);
    expect(await manager().getActiveContext()).toMatchObject({ defaultNamespace: 'default' });

    type Namespace = Awaited<ReturnType<XCSHClient['readNamespace']>>;
    let finishRead: (value: Namespace) => void = () => {};
    let beginRead: () => void = () => {};
    const read = new Promise<Namespace>((resolve) => {
      finishRead = resolve;
    });
    const started = new Promise<void>((resolve) => {
      beginRead = resolve;
    });
    namespaceRead.mockImplementationOnce(() => {
      beginRead();
      return read;
    });
    const pending = first.setContextNamespace(saved.name, 'app');
    await started;
    first.initFileWatcher(path.join(root, 'other'));
    finishRead({ metadata: { name: 'app' }, spec: {}, description: '' });
    await expect(pending).rejects.toThrow('Workspace selection changed');
    expect(await first.getActiveContext()).toBeNull();
    expect(await manager().getHandoff()).toMatchObject({ selection: before.selection });
  });

  it('blocks inherited configuration when restoration fails and keeps existing activation on failed switch', async () => {
    process.env.XCSH_API_URL = 'https://inherited.example.test';
    process.env.XCSH_API_TOKEN = 'inherited-token';
    const a = manager();
    expect(await a.getActiveContext()).toMatchObject({ apiUrl: process.env.XCSH_API_URL });
    const selected = await store.createContext(profile);
    const other = await store.createContext({ ...profile, apiToken: 'different-token' });
    await a.setActiveContext(selected.name);
    namespaceRead.mockRejectedValueOnce(new XCSHApiError(401));
    await expect(a.setActiveContext(other.name)).rejects.toThrow('Could not verify');
    expect(await a.getActiveContext()).toMatchObject({
      name: selected.name,
      apiToken: profile.apiToken,
    });
    await store.deleteContext(selected.name);
    const restored = manager();
    expect(await restored.getActiveContext()).toBeNull();
    expect(await restored.getHandoff()).toMatchObject({ selection: null, suppressInherited: true });
  });

  it('binds managed scope to the immutable ID and rejects a reassigned route and stale handles', async () => {
    const saved = await store.createContext({ ...profile, delegatedAccess: true });
    const a = manager();
    let discovered = 'customer-123';
    let routed = 'customer-123';
    fetchMock.mockImplementation((input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/managed_tenants_by_user')) {
        return Promise.resolve(Response.json({ access_config: [{ name: discovered, link: { name: 'delegate' } }] }));
      }
      return Promise.resolve(Response.json({ items: [{ name: 'default', tenant: routed }] }));
    });
    await a.setActiveContext(saved.name, { kind: 'managed', tenantId: 'customer-123' }, 'delegate');
    const context = await a.getActiveContext();
    expect(context?.delegatedTenant).toEqual({ tenantId: 'customer-123', routeName: 'delegate' });
    if (!context) {
      throw new Error('Expected managed context');
    }
    const client = await a.getClient(activeContextLocator(context));
    routed = 'demo';
    await expect(client.listNamespaces()).rejects.toThrow('managed tenant route');
    expect(await a.getActiveContext()).toBeNull();
    discovered = 'demo';
    expect(await manager().getActiveContext()).toBeNull();
  });

  it('requires fresh workspace selection when the stored route or profile revision changes', async () => {
    const saved = await store.createContext({ ...profile, delegatedAccess: true });
    const value = manager();
    let route = 'delegate';
    const tenantId = 'customer-123';
    fetchMock.mockImplementation(() =>
      Promise.resolve(Response.json({ access_config: [{ name: tenantId, link: { name: route } }] })),
    );
    await value.setActiveContext(saved.name, { kind: 'managed', tenantId }, route);
    route = 'renamed';
    expect(await manager().getActiveContext()).toBeNull();
    route = 'delegate';
    expect(await manager().getActiveContext()).toMatchObject({ delegatedTenant: { tenantId, routeName: route } });
    await value.updateContext(saved.name, { env: { FIXTURE: 'changed' } });
    expect(await manager().getActiveContext()).toBeNull();
  });

  function newDelegation() {
    const tenantId = 'customer-123';
    const routeName = 'delegate';
    fetchMock.mockImplementation(() =>
      Promise.resolve(Response.json({ access_config: [{ name: tenantId, link: { name: routeName } }] })),
    );
    return { tenant: { kind: 'managed' as const, tenantId }, routeName };
  }

  it('reviews newly granted delegation and retires SCIM only after an exact approval', async () => {
    const saved = await store.createContext(profile);
    const value = manager();
    await value.setActiveContext(saved.name);
    const { raw } = value.reviewContext(saved.name);
    await value.manageScim(saved.name, 'set', raw, 'fixture-scim-key');
    const source = { profileId: saved.name, raw };
    const target = newDelegation();
    const signal = new AbortController().signal;
    const generation = await value.beginScopeReview(signal);
    const prepared = await value.prepareExactScope(source, target, 'app', generation, signal, true);
    expect(value.reviewContext(saved.name).raw).toBe(raw);
    expect((await value.getActiveContext())?.delegatedTenant).toBeUndefined();
    await expect(prepared.apply(AbortSignal.abort())).rejects.toThrow();
    expect(value.reviewContext(saved.name).raw).toBe(raw);
    await expect(prepared.apply(signal)).resolves.toBe(true);
    const reviewed = value.reviewContext(saved.name);
    expect(reviewed.context.delegatedAccess).toBe(true);
    expect(reviewed.raw).not.toBe(raw);
    expect(await manager().getActiveContext()).toMatchObject({
      delegatedTenant: { routeName: target.routeName, tenantId: target.tenant.tenantId },
      defaultNamespace: 'app',
    });
    await expect(value.manageScim(saved.name, 'validate', reviewed.raw)).rejects.toThrow('No SCIM credential');
  });

  it('keeps the prior operating scope when delegation fails verification after the approved profile update', async () => {
    const saved = await store.createContext(profile);
    const value = manager();
    await value.setActiveContext(saved.name);
    const { raw } = value.reviewContext(saved.name);
    const target = newDelegation();
    const signal = new AbortController().signal;
    const generation = await value.beginScopeReview(signal);
    const prepared = await value.prepareExactScope(
      { profileId: saved.name, raw },
      target,
      'app',
      generation,
      signal,
      true,
    );
    namespaceRead.mockResolvedValueOnce({ metadata: { name: 'app' }, spec: {}, description: '' });
    namespaceRead.mockRejectedValueOnce(new XCSHApiError(403));
    await expect(prepared.apply(signal)).rejects.toThrow('Could not verify namespace');
    expect(await value.getActiveContext()).toMatchObject({ name: saved.name, defaultNamespace: 'default' });
    expect(await manager().getActiveContext()).toMatchObject({ name: saved.name, defaultNamespace: 'default' });
    expect((await value.getActiveContext())?.delegatedTenant).toBeUndefined();
  });

  it('can stage a newly delegated destination without writing until a namespace is selected', async () => {
    const saved = await store.createContext(profile);
    const value = manager();
    await value.setActiveContext(saved.name);
    const { raw } = value.reviewContext(saved.name);
    const target = newDelegation();
    const signal = new AbortController().signal;
    const generation = await value.beginScopeReview(signal);
    namespaceRead.mockResolvedValueOnce(undefined);
    await value.stageNamespaceSelection({ profileId: saved.name, raw }, target, 'gone', generation, signal, true);
    expect(value.reviewContext(saved.name).raw).toBe(raw);
    const pending = await value.getNamespaceSelectionContext(true);
    expect(pending?.delegatedTenant?.tenantId).toBe(target.tenant.tenantId);
    await value.setContextNamespace(saved.name, 'app', pending ?? undefined, signal);
    expect(value.reviewContext(saved.name).context.delegatedAccess).toBe(true);
    expect((await value.getActiveContext())?.defaultNamespace).toBe('app');
  });

  it('rejects stale edits and rotates SCIM ownership with a profile revision', async () => {
    const a = manager();
    const id = await a.addContext(profile);
    const raw = a.reviewContext(id).raw;
    await a.setActiveContext(id);
    await a.manageScim(id, 'set', raw, 'fixture-scim-key');
    fetchMock.mockResolvedValueOnce(Response.json({ Resources: [{ id: 'ignored' }] }));
    expect(await a.manageScim(id, 'validate', raw)).toEqual({
      status: 'connected',
      httpStatus: 200,
    });
    const call = fetchMock.mock.calls.at(-1);
    expect(call?.[0]).toBe(origin + SCIM_VALIDATION_PATH);
    expect(call?.[1]?.headers).toMatchObject({ Authorization: 'Bearer fixture-scim-key' });
    await expect(a.updateContext(id, { apiUrl: 'https://changed.example.test' }, raw)).rejects.toThrow('new API token');
    await a.updateContext(id, { apiToken: 'fixture-rotated-key' }, raw);
    expect(await a.getActiveContext()).toBeNull();
    await expect(a.updateContext(id, { apiToken: 'other-key' }, raw)).rejects.toThrow('profile changed');
    await expect(a.manageScim(id, 'validate', a.reviewContext(id).raw)).rejects.toThrow('No SCIM credential');
  });

  it('verifies and retires SecretStorage placeholders and rolls back a failed migration', async () => {
    const a = manager();
    const name = 'legacy';
    const credentialId = randomUUID();
    const secretKey = `xcsh.context.credentials.${credentialId}`;
    await secrets.store(secretKey, JSON.stringify({ apiToken: profile.apiToken, env: {} }));
    fs.mkdirSync(store.contextsDir, { recursive: true });
    const file = path.join(store.contextsDir, `${name}.json`);
    const raw = JSON.stringify({
      ...profile,
      name,
      apiToken: '<SECRET_STORAGE>',
      credentialId,
      version: 1,
    });
    fs.writeFileSync(file, raw);
    const choice = { label: name, file };
    state.update.mockRejectedValueOnce(new Error('write failed'));
    await expect(a.migrateLegacy(choice, () => Promise.resolve(true))).rejects.toThrow('write failed');
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    expect(await secrets.get(secretKey)).toBeDefined();
    expect(await store.listContexts()).toEqual([]);
    const id = await a.migrateLegacy(choice, () => Promise.resolve(true));
    expect(await a.getActiveContext()).toMatchObject({ name: id });
    expect(await secrets.get(secretKey)).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('requires approval for inline workspace credentials and migrates links by UUID', async () => {
    const a = manager();
    const directory = getLocalContextsDir(root);
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'fixture.json');
    fs.writeFileSync(file, JSON.stringify(profile));
    expect(
      await a.migrateLegacy({ label: 'fixture', file, workspace: root }, () => Promise.resolve(false)),
    ).toBeUndefined();
    expect(await store.listContexts()).toEqual([]);
    expect(fs.existsSync(file)).toBe(true);

    const legacyFile = path.join(store.contextsDir, 'fixture.json');
    fs.mkdirSync(store.contextsDir, { recursive: true });
    fs.writeFileSync(legacyFile, JSON.stringify(profile));
    fs.writeFileSync(file, JSON.stringify({ context: 'fixture', overrides: { defaultNamespace: 'app' } }));
    const approve = jest.fn(() => Promise.resolve(true));
    const id = await a.migrateLegacy({ label: 'fixture', file, workspace: root }, approve);
    expect(approve).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      context: id,
      overrides: { defaultNamespace: 'app' },
    });
    expect(await a.getActiveContext()).toMatchObject({ name: id, defaultNamespace: 'app' });
  });
});
