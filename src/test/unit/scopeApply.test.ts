// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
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

function scenario() {
  const manager = {
    beginScopeReview: jest.fn().mockResolvedValue(1),
    getActiveContext: jest.fn().mockResolvedValue(null),
    inspectContextChoices: jest.fn().mockReturnValue({ choices: [{ context: profile }] }),
    reviewContext: jest.fn().mockReturnValue({ context: profile, raw: source.raw }),
    getRememberedNamespace: jest.fn().mockReturnValue('gone'),
    prepareExactScope: jest.fn().mockRejectedValueOnce(new MissingScopeNamespaceError('gone')),
    stageNamespaceSelection: jest.fn().mockResolvedValue(undefined),
    applyExactScope: jest.fn(),
  };
  const show = jest.spyOn(QuickScopeView.prototype, 'show').mockImplementation(() => {});
  const controller = new ScopeController(manager as unknown as ContextManager, 'apply', 'quickInput', false);
  const dispose = () => {
    controller.dispose();
    show.mockRestore();
  };
  const rows = () => show.mock.lastCall?.[0].rows ?? [];
  return { manager, controller, rows, dispose };
}

test('a saved connection reviews the verified fallback without offering namespace selection', async () => {
  const { manager, controller, rows, dispose } = scenario();
  const apply = jest.fn().mockResolvedValue(true);
  manager.prepareExactScope.mockResolvedValueOnce({
    selection: { ...recent.selection, namespace: 'default' },
    apply,
  });
  const run = controller.run(profile.name);
  try {
    await new Promise(setImmediate);
    rows()
      .find((row) => row.description === 'Operating tenant')
      ?.action?.();
    await new Promise(setImmediate);
    expect(manager.prepareExactScope.mock.calls.map((args) => args[2])).toEqual(['gone', 'default']);
    expect(rows().map((row) => row.label)).toEqual(['Apply · demo', 'Change tenant', 'Details']);
    expect(rows()[0]?.detail).toContain('Namespace default');
    expect(apply).not.toHaveBeenCalled();
    rows()[0]?.action?.();
    await run;
    expect(apply).toHaveBeenCalledTimes(1);
  } finally {
    dispose();
  }
});

test('a missing exact recent scope can open Resources without applying a fallback', async () => {
  const { manager, controller, rows, dispose } = scenario();
  const run = controller.run(recent);
  try {
    await new Promise(setImmediate);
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
    );
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('xcsh.explorer.focus');
    expect(manager.applyExactScope).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});
