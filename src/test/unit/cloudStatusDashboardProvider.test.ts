// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { CloudStatusClient, type SummaryResponse } from '../../api/cloudStatus';
import type { ContextManager } from '../../config/contextManager';
import type { XCSHContext } from '../../config/contextTypes';
import { CloudStatusDashboardProvider } from '../../providers/cloudStatusDashboardProvider';
import { XCSHApiError } from '../../utils/errors';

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
const inventory = {
  items: [
    { name: 'dc12-res', get_spec: { site_type: 'REGIONAL_EDGE' } },
    {
      name: 'ce-test',
      get_spec: { site_type: 'CUSTOMER_EDGE', site_state: 'ONLINE', connected_re: [{ name: 'dc12-res' }] },
    },
  ],
};

function makePanel() {
  const webview = {
    html: '',
    cspSource: 'https://example.test',
    onDidReceiveMessage: jest.fn(),
    postMessage: jest.fn(),
  };
  const onDidDispose = jest.fn();
  return {
    webview,
    reveal: jest.fn(),
    onDidDispose,
    dispose: jest.fn(() => onDidDispose.mock.calls[0]?.[0]()),
  };
}

function fixture() {
  let active: XCSHContext | null = scope;
  const customRequest = jest.fn((path: string, _options?: { signal: AbortSignal }): Promise<unknown> => {
    if (path.endsWith('/sites')) {
      return Promise.resolve(inventory);
    }
    if (path.endsWith('/all_ns_alerts')) {
      return Promise.resolve({
        data: '[{"status":"firing","labels":{"alertname":"<private>","severity":"warning"},"annotations":{"secret":"omit-me"}}]',
      });
    }
    return Promise.resolve({ nodes: [], edges: [] });
  });
  const manager = {
    getActiveContext: jest.fn(() => Promise.resolve(active)),
    getClient: jest.fn().mockResolvedValue({ customRequest }),
    assertActiveContext: jest.fn((expected: XCSHContext) => {
      if (expected !== active) {
        throw new Error('Scope changed');
      }
    }),
    isSessionActivated: jest.fn(() => active?.name === scope.name || active?.name === 'other'),
    onDidChangeContext: jest.fn().mockReturnValue({ dispose: jest.fn() }),
  };
  const panel = makePanel();
  const detail = makePanel();
  const createPanel = jest.fn().mockReturnValueOnce(panel).mockReturnValue(detail);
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
  const section = (name: string) =>
    panel.webview.postMessage.mock.calls
      .map(([message]) => message)
      .filter(({ section }) => section === name)
      .at(-1);
  const message = async (kind: string, id: string) => {
    await panel.webview.onDidReceiveMessage.mock.calls[0]?.[0]({ command: 'details', kind, id });
  };
  return {
    manager,
    panel,
    detail,
    createPanel,
    getSummary,
    provider,
    select,
    dispose,
    customRequest,
    section,
    message,
  };
}

test('Platform Health requires a verified context and loads each source under that selection', async () => {
  const { manager, panel, createPanel, getSummary, provider, select, dispose, section } = fixture();
  try {
    await select(null);
    await provider.showDashboard();
    await select({ ...scope, name: 'environment' });
    await provider.showDashboard();
    expect(createPanel).not.toHaveBeenCalled();
    expect(getSummary).not.toHaveBeenCalled();
    expect(manager.getClient).not.toHaveBeenCalled();

    await select(scope);
    await provider.showDashboard(scope);
    expect(createPanel).toHaveBeenCalledWith('cloudStatusDashboard', 'Platform Health', 1, expect.any(Object));
    expect(panel.webview.html).toContain('Tenant health');
    expect(section('publicStatus').banner).toContain('All systems operational');
    expect(section('inventory').html).toContain('Inventory connection references');
    expect(section('alerts').html).toContain('&lt;private&gt;');
    expect(section('alerts').html).not.toContain('omit-me');
    expect(manager.getClient).toHaveBeenCalledWith(scope.name, scope);
    await select({ ...scope, defaultNamespace: 'apps' });
    expect(panel.dispose).not.toHaveBeenCalled();
    await select({ ...scope, name: 'other' });
    expect(panel.dispose).toHaveBeenCalledTimes(1);
  } finally {
    dispose();
  }
});

test('public results render while tenant APIs are pending and retain distinct failure states', async () => {
  const { customRequest, provider, section, dispose } = fixture();
  let rejectInventory = (_error: Error) => {};
  customRequest.mockImplementation((path) => {
    if (path.endsWith('/sites')) {
      return new Promise((_resolve, reject) => {
        rejectInventory = reject;
      });
    }
    return Promise.resolve({ data: [] });
  });
  try {
    const pending = provider.showDashboard(scope);
    await new Promise(setImmediate);
    expect(section('publicStatus').banner).toContain('All systems operational');
    expect(section('inventory').html).toContain('Loading');
    expect(section('alerts').html).toContain('invalid response');
    rejectInventory(new XCSHApiError(403));
    await pending;
    expect(section('inventory').html).toContain('Access denied');
    expect(section('publicStatus').banner).toContain('All systems operational');

    customRequest.mockImplementation((path) =>
      path.endsWith('/sites') ? Promise.reject(new Error('Request timeout')) : Promise.resolve({ data: '[]' }),
    );
    await provider.refresh();
    expect(section('inventory').html).toContain('timed out');
    expect(section('alerts').html).toContain('No firing alerts');
  } finally {
    dispose();
  }
});

test('tenant inventory remains usable when the public report fails', async () => {
  const { getSummary, customRequest, provider, section, message, detail, dispose } = fixture();
  getSummary.mockRejectedValueOnce(new Error('Unavailable'));
  try {
    await provider.showDashboard(scope);
    expect(section('publicStatus').banner).toContain('Unable to load data');
    expect(section('inventory').html).toContain('ce-test');
    expect(customRequest).toHaveBeenCalledTimes(2);
    await message('tunnels', 'arbitrary-name');
    expect(customRequest).toHaveBeenCalledTimes(2);
    await message('tunnels', 'ce-test');
    expect(customRequest).toHaveBeenCalledTimes(3);
    expect(detail.webview.html).toContain('No live Regional Edge tunnels reported');
  } finally {
    dispose();
  }
});

test('a malformed public summary cannot interfere with the tenant report', async () => {
  const { getSummary, provider, section, dispose } = fixture();
  getSummary.mockResolvedValueOnce({} as SummaryResponse);
  try {
    await provider.showDashboard(scope);
    expect(section('publicStatus').banner).toContain('invalid response');
    expect(section('inventory').html).toContain('ce-test');
    expect(section('alerts').html).toContain('warning');
  } finally {
    dispose();
  }
});

test('late results cannot post after a selection change and in-flight tunnel details close', async () => {
  const { panel, detail, customRequest, getSummary, provider, message, select, dispose } = fixture();
  let finishTunnel = (_value: unknown) => {};
  let finishSummary = (_value: SummaryResponse) => {};
  let finishInventory = (_value: unknown) => {};
  try {
    await provider.showDashboard(scope);
    customRequest.mockReturnValueOnce(
      new Promise((resolve) => {
        finishTunnel = resolve;
      }),
    );
    const tunnel = message('tunnels', 'ce-test');
    await new Promise(setImmediate);
    expect(detail.webview.html).toContain('Loading');
    getSummary.mockReturnValueOnce(
      new Promise((resolve) => {
        finishSummary = resolve;
      }),
    );
    customRequest.mockReturnValueOnce(
      new Promise((resolve) => {
        finishInventory = resolve;
      }),
    );
    const refresh = provider.refresh();
    await new Promise(setImmediate);
    const before = panel.webview.postMessage.mock.calls.length;
    await select({ ...scope, name: 'other' });
    finishTunnel({ nodes: [], edges: [] });
    finishSummary(summary);
    finishInventory(inventory);
    await Promise.all([refresh, tunnel]);
    expect(panel.dispose).toHaveBeenCalledTimes(1);
    expect(detail.dispose).toHaveBeenCalledTimes(1);
    expect(detail.webview.html).toContain('Loading');
    expect(panel.webview.postMessage).toHaveBeenCalledTimes(before);
    expect(customRequest.mock.calls[2]?.[1]?.signal.aborted).toBe(true);
    expect(customRequest.mock.calls[3]?.[1]?.signal.aborted).toBe(true);
  } finally {
    dispose();
  }
});
