// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import type { ContextManager } from '../../config/contextManager';
import type { XCSHContext } from '../../config/contextTypes';
import { SubscriptionDashboardProvider } from '../../providers/subscriptionDashboardProvider';

const scope: XCSHContext = {
  name: 'connection',
  apiUrl: 'https://example.test',
  apiToken: 'fixture-token',
  defaultNamespace: 'default',
  delegatedTenant: { tenantId: 'tenant-1', routeName: 'tenant-one' },
};
const other = { ...scope, delegatedTenant: { tenantId: 'tenant-2', routeName: 'tenant-two' } };

function fixture() {
  let active: XCSHContext | null = scope;
  const customRequest = jest
    .fn()
    .mockImplementation((path: string) =>
      Promise.resolve(path.endsWith('/quota/usage') ? { objects: {} } : { plans: [{ title: 'Fixture Plan' }] }),
    );
  const manager = {
    getClient: jest.fn().mockResolvedValue({ customRequest }),
    getActiveContext: jest.fn(() => Promise.resolve(active)),
    assertActiveContext: jest.fn((expected: XCSHContext) => {
      if (active !== expected) {
        throw new Error('Scope changed');
      }
    }),
    onDidChangeContext: jest.fn().mockReturnValue({ dispose: jest.fn() }),
  };
  const createPanel = jest.fn(() => {
    const webview = { html: '', cspSource: 'https://example.test', onDidReceiveMessage: jest.fn() };
    const onDidDispose = jest.fn();
    return {
      webview,
      reveal: jest.fn(),
      onDidDispose,
      dispose: jest.fn(() => onDidDispose.mock.calls[0]?.[0]()),
    };
  });
  Object.assign(vscode, { ViewColumn: { Beside: -2 } });
  Object.assign(vscode.window, { createWebviewPanel: createPanel });
  const provider = new SubscriptionDashboardProvider(manager as unknown as ContextManager);
  const select = async (next: XCSHContext | null) => {
    active = next;
    manager.onDidChangeContext.mock.calls[0]?.[0]();
    await new Promise(setImmediate);
  };
  return { provider, customRequest, manager, createPanel, select };
}

test('reports use the selected delegate and survive namespace changes on the same tenant', async () => {
  const { provider, manager, createPanel, select } = fixture();
  try {
    await provider.showPlan(scope);
    await provider.showQuotas(scope);
    expect(manager.getClient.mock.calls).toEqual([
      [scope.name, scope],
      [scope.name, scope],
    ]);
    const plan = createPanel.mock.results[0]?.value;
    const quotas = createPanel.mock.results[1]?.value;
    const sameTenant = { ...scope, defaultNamespace: 'apps' };
    await select(sameTenant);
    expect(plan?.dispose).not.toHaveBeenCalled();
    expect(quotas?.dispose).not.toHaveBeenCalled();
    await plan?.webview.onDidReceiveMessage.mock.calls[0]?.[0]({ command: 'refresh' });
    expect(manager.getClient).toHaveBeenLastCalledWith(scope.name, sameTenant);
    await select(other);
    expect(plan?.dispose).toHaveBeenCalledTimes(1);
    expect(quotas?.dispose).toHaveBeenCalledTimes(1);
  } finally {
    provider.dispose();
  }
});

test('a report completed after selection clears cannot open a dashboard', async () => {
  const { provider, customRequest, createPanel, select } = fixture();
  let finish = (_data: unknown) => {};
  customRequest.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  try {
    const pending = provider.showQuotas(scope);
    await new Promise(setImmediate);
    await select(null);
    finish({ objects: {} });
    await pending;
    expect(createPanel).not.toHaveBeenCalled();
  } finally {
    provider.dispose();
  }
});
