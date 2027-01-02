// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { EditorScopeView } from '../../commands/scope/editorScopeView';
import { QuickScopeView } from '../../commands/scope/quickScopeView';
import { ScopeController } from '../../commands/scope/scopeController';
import {
  type ContextManager,
  MissingScopeNamespaceError,
  type VerifiedScopeHistoryEntry,
} from '../../config/contextManager';

const profile = {
  name: 'profile-id',
  apiUrl: 'https://demo.example.test',
  apiToken: 'fixture-token',
  defaultNamespace: 'default',
};
const operating = { kind: 'operating' as const };
const source = { profileId: profile.name, raw: 'reviewed' };
const recent: VerifiedScopeHistoryEntry = {
  selection: { profileId: profile.name, origin: profile.apiUrl, tenant: operating, namespace: 'gone' },
  verifiedAt: '2026-12-20T00:00:00Z',
};

beforeEach(() => {
  Object.assign(vscode, { ViewColumn: { Active: -1 } });
  Object.assign(vscode.window, {
    createWebviewPanel: () => ({
      onDidDispose: jest.fn(),
      webview: { onDidReceiveMessage: jest.fn() },
      dispose: jest.fn(),
    }),
  });
});

function scenario(surface: 'quickInput' | 'editor' = 'quickInput', behavior: 'always' | 'automatic' = 'always') {
  const manager = {
    beginScopeReview: jest.fn().mockResolvedValue(1),
    getActiveContext: jest.fn().mockResolvedValue(null),
    inspectContextChoices: jest.fn().mockReturnValue({ choices: [{ context: profile }] }),
    getVerifiedScopeHistory: jest.fn().mockReturnValue([]),
    reviewContext: jest.fn().mockReturnValue({ context: profile, raw: source.raw }),
    getRememberedNamespace: jest.fn().mockReturnValue('gone'),
    discoverScopeTenants: jest.fn().mockResolvedValue({ kind: 'available', tenants: [] }),
    isCurrentScopeHistory: jest.fn().mockReturnValue(true),
    prepareExactScope: jest.fn().mockRejectedValueOnce(new MissingScopeNamespaceError('gone')),
    stageNamespaceSelection: jest.fn().mockResolvedValue(undefined),
    applyExactScope: jest.fn(),
  };
  const view = surface === 'editor' ? EditorScopeView.prototype : QuickScopeView.prototype;
  const show = jest.spyOn(view, 'show').mockImplementation(() => {});
  const controller = new ScopeController(manager as unknown as ContextManager, 'apply', surface, behavior);
  const dispose = () => {
    controller.dispose();
    show.mockRestore();
  };
  const rows = () => show.mock.lastCall?.[0].rows ?? [];
  return { manager, controller, show, rows, dispose };
}

test('a plain connection activates without opening a picker from the sidebar', async () => {
  const { manager, controller, show, dispose } = scenario('quickInput', 'automatic');
  manager.applyExactScope.mockResolvedValue(true);
  try {
    const run = controller.run(profile.name, { showProgress: false });
    await new Promise(setImmediate);
    expect(manager.applyExactScope).toHaveBeenCalledWith(
      source,
      { tenant: operating },
      'gone',
      1,
      expect.any(AbortSignal),
    );
    expect(manager.prepareExactScope).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    await run;
  } finally {
    dispose();
  }
});

test('an available managed tenant applies from its chooser without another action', async () => {
  const { manager, controller, rows, dispose } = scenario('quickInput', 'automatic');
  manager.reviewContext.mockReturnValue({ context: { ...profile, delegatedAccess: true }, raw: source.raw });
  manager.discoverScopeTenants.mockResolvedValue({
    kind: 'available',
    tenants: [{ tenantId: 'customer-abcd', routeName: 'customer' }],
  });
  manager.applyExactScope.mockResolvedValue(true);
  const run = controller.run(profile.name, { showProgress: false });
  try {
    await new Promise(setImmediate);
    expect(manager.applyExactScope).not.toHaveBeenCalled();
    rows()
      .find((row) => row.label === 'customer')
      ?.action?.();
    await new Promise(setImmediate);
    expect(manager.applyExactScope).toHaveBeenCalledWith(
      source,
      { tenant: { kind: 'managed', tenantId: 'customer-abcd' }, routeName: 'customer' },
      'gone',
      1,
      expect.any(AbortSignal),
    );
    expect(manager.prepareExactScope).not.toHaveBeenCalled();
    await run;
  } finally {
    dispose();
  }
});

test('automatic apply opens Resources for a missing namespace without applying a fallback', async () => {
  const { manager, controller, dispose } = scenario('quickInput', 'automatic');
  manager.applyExactScope.mockRejectedValue(new MissingScopeNamespaceError('gone'));
  try {
    const run = controller.run(profile.name);
    await new Promise(setImmediate);
    expect(manager.stageNamespaceSelection).toHaveBeenCalledWith(
      source,
      { tenant: operating },
      'gone',
      1,
      expect.any(AbortSignal),
      false,
    );
    await run;
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('xcsh.openResources');
    expect(manager.applyExactScope).toHaveBeenCalledTimes(1);
  } finally {
    dispose();
  }
});

test('a saved connection reviews the verified fallback without offering namespace selection', async () => {
  const { manager, controller, rows, show, dispose } = scenario();
  const apply = jest.fn().mockResolvedValue(true);
  manager.prepareExactScope.mockResolvedValueOnce({
    selection: { ...recent.selection, namespace: 'default' },
    apply,
  });
  const run = controller.run(profile.name);
  try {
    await new Promise(setImmediate);
    expect(manager.discoverScopeTenants).toHaveBeenCalledTimes(1);
    expect(manager.prepareExactScope.mock.calls.map((args) => args[2])).toEqual(['gone', 'default']);
    expect(show.mock.lastCall?.[0].title).toBe('Apply F5 Login Profile');
    expect(rows().map((row) => row.label)).toEqual(['Apply · demo', 'Details']);
    expect(rows()[0]?.detail).toContain('Namespace default');
    expect(apply).not.toHaveBeenCalled();
    rows()[0]?.action?.();
    await run;
    expect(apply).toHaveBeenCalledTimes(1);
  } finally {
    dispose();
  }
});

test.each(['quickInput', 'editor'] as const)(
  '%s reuses the discovery page and loads its continuation',
  async (surface) => {
    const { manager, controller, rows, dispose } = scenario(surface);
    manager.discoverScopeTenants
      .mockResolvedValueOnce({ kind: 'available', tenants: [], next: 'second' })
      .mockResolvedValueOnce({
        kind: 'available',
        tenants: [{ tenantId: 'customer-abcd', routeName: 'customer' }],
      });
    const run = controller.run(profile.name);
    try {
      await new Promise(setImmediate);
      expect(rows().map(({ label }) => label)).toEqual(['demo', 'Next page']);
      rows()
        .find(({ label }) => label === 'Next page')
        ?.action?.();
      await new Promise(setImmediate);
      expect(manager.discoverScopeTenants.mock.calls.map((args) => args.slice(2, 4))).toEqual([
        ['', undefined],
        ['', 'second'],
      ]);
      expect(rows().map(({ label }) => label)).toContain('customer');
      rows()
        .find(({ label }) => label === 'Previous page')
        ?.action?.();
      expect(rows().map(({ label }) => label)).toEqual(['demo', 'Next page']);
      expect(manager.discoverScopeTenants).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      await run;
    }
  },
);

test.each([
  ['discovery error', profile, { kind: 'error', message: 'Discovery failed' }],
  ['revoked access', { ...profile, delegatedAccess: true }, { kind: 'unavailable' }],
])('%s requires retry or an explicit operating selection', async (_case, context, page) => {
  const { manager, controller, rows, dispose } = scenario();
  manager.reviewContext.mockReturnValue({ context, raw: source.raw });
  manager.discoverScopeTenants.mockResolvedValue(page);
  manager.prepareExactScope.mockResolvedValue({ selection: recent.selection });
  const run = controller.run(profile.name);
  try {
    await new Promise(setImmediate);
    expect(manager.prepareExactScope).not.toHaveBeenCalled();
    expect(rows().map(({ label }) => label)).toEqual(['Retry discovery', 'demo']);
    rows()
      .find(({ label }) => label === 'Retry discovery')
      ?.action?.();
    await new Promise(setImmediate);
    expect(manager.discoverScopeTenants).toHaveBeenCalledTimes(2);
    rows()
      .find(({ label }) => label === 'demo')
      ?.action?.();
    await new Promise(setImmediate);
    expect(rows().map(({ label }) => label)).toEqual(['Apply · demo', 'Details']);
  } finally {
    dispose();
    await run;
  }
});

test('closing a superseded discovery ignores its late result', async () => {
  const { manager, controller, dispose } = scenario();
  let finish = (_page: unknown) => {};
  manager.discoverScopeTenants.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const run = controller.run(profile.name);
  const next = new ScopeController(manager as unknown as ContextManager, 'apply', 'quickInput', 'always');
  try {
    await new Promise(setImmediate);
    const signal = manager.discoverScopeTenants.mock.lastCall?.[4];
    const replacement = next.run(profile.name);
    await run;
    expect(signal.aborted).toBe(true);
    finish({ kind: 'available', tenants: [] });
    next.dispose();
    await replacement;
    expect(manager.prepareExactScope).not.toHaveBeenCalled();
  } finally {
    next.dispose();
    dispose();
  }
});

test('a missing exact recent scope can open Resources without applying a fallback', async () => {
  const { manager, controller, rows, dispose } = scenario();
  const run = controller.run(recent);
  try {
    await new Promise(setImmediate);
    expect(manager.discoverScopeTenants).not.toHaveBeenCalled();
    expect(manager.prepareExactScope).toHaveBeenCalledTimes(1);
    expect(manager.applyExactScope).not.toHaveBeenCalled();
    expect(manager.stageNamespaceSelection).not.toHaveBeenCalled();
    rows()
      .find((row) => row.label === 'Open Resources')
      ?.action?.();
    await run;
    expect(manager.stageNamespaceSelection).toHaveBeenCalledWith(
      source,
      { tenant: operating, routeName: undefined },
      'gone',
      1,
      expect.any(AbortSignal),
      false,
    );
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('xcsh.openResources');
    expect(manager.applyExactScope).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});
