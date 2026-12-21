// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { CloudStatusClient, type SummaryResponse } from '../../api/cloudStatus';
import type { ContextManager } from '../../config/contextManager';
import type { XCSHContext } from '../../config/contextTypes';
import { CloudStatusDashboardProvider } from '../../providers/cloudStatusDashboardProvider';

const scope: XCSHContext = {
  name: 'fixture',
  apiUrl: 'https://example.test',
  apiToken: 'fixture-token',
  defaultNamespace: 'default',
};
const summary: SummaryResponse = {
  page: {
    id: 'page',
    name: 'Public status',
    time_zone: 'UTC',
    updated_at: '2026-12-21T00:00:00Z',
    url: 'https://example.test',
  },
  status: { indicator: 'none', description: 'All systems operational' },
  components: [],
  incidents: [],
  scheduled_maintenances: [],
};

function fixture() {
  let active: XCSHContext | null = scope;
  const manager = {
    getActiveContext: jest.fn(() => Promise.resolve(active)),
    getClient: jest.fn(),
    isSessionActivated: jest.fn(() => active?.name === scope.name || active?.name === 'other'),
    onDidChangeContext: jest.fn().mockReturnValue({ dispose: jest.fn() }),
  };
  const webview = { html: '', cspSource: 'https://example.test', onDidReceiveMessage: jest.fn() };
  const onDidDispose = jest.fn();
  const panel = {
    webview,
    reveal: jest.fn(),
    onDidDispose,
    dispose: jest.fn(() => onDidDispose.mock.calls[0]?.[0]()),
  };
  const createPanel = jest.fn().mockReturnValue(panel);
  Object.assign(vscode, { ViewColumn: { One: 1 } });
  Object.assign(vscode.window, { createWebviewPanel: createPanel });
  const getSummary = jest.spyOn(CloudStatusClient.prototype, 'getSummary').mockResolvedValue(summary);
  const provider = new CloudStatusDashboardProvider(manager as unknown as ContextManager);
  const select = async (next: XCSHContext | null) => {
    active = next;
    manager.onDidChangeContext.mock.calls[0]?.[0]();
    await new Promise(setImmediate);
  };
  const dispose = () => {
    provider.dispose();
    getSummary.mockRestore();
  };
  return { manager, panel, createPanel, getSummary, provider, select, dispose };
}

test('Platform Health requires a selected context and loads the public summary', async () => {
  const { manager, panel, createPanel, getSummary, provider, select, dispose } = fixture();
  try {
    await select(null);
    await provider.showDashboard();
    await select({ ...scope, name: 'environment' });
    await provider.showDashboard();
    expect(createPanel).not.toHaveBeenCalled();
    expect(getSummary).not.toHaveBeenCalled();

    await select(scope);
    await provider.showDashboard(scope);
    expect(createPanel).toHaveBeenCalledWith('cloudStatusDashboard', 'Platform Health', 1, expect.any(Object));
    expect(panel.webview.html).toContain('All systems operational');
    expect(manager.getClient).not.toHaveBeenCalled();
    await select({ ...scope, defaultNamespace: 'apps' });
    expect(panel.dispose).not.toHaveBeenCalled();
    await select({ ...scope, name: 'other' });
    expect(panel.dispose).toHaveBeenCalledTimes(1);
  } finally {
    dispose();
  }
});

test('a late public status response cannot render after clearing the context', async () => {
  const { panel, getSummary, provider, select, dispose } = fixture();
  let finish = (_value: SummaryResponse) => {};
  getSummary.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  try {
    const pending = provider.showDashboard(scope);
    await new Promise(setImmediate);
    await select(null);
    finish(summary);
    await pending;
    expect(panel.dispose).toHaveBeenCalledTimes(1);
    expect(panel.webview.html).toBe('');
  } finally {
    dispose();
  }
});
