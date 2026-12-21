// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import type { ContextManager } from '../../config/contextManager';
import { ContextSelectorProvider } from '../../providers/contextSelectorProvider';

const a = {
  name: '3904b6df-3afb-4f21-838b-e4a51eb87c57',
  apiUrl: 'https://test.example.test',
  apiToken: 'fixture-first-token',
  defaultNamespace: 'default',
};
const b = { ...a, name: '915a27ad-ad62-4dd2-9a67-2f31cc14f258', apiToken: 'fixture-other-token' };
const managed = {
  ...b,
  delegatedTenant: { tenantId: 'managed-1', routeName: 'managed-demo' },
};

async function scenario() {
  const manager = {
    getActiveContext: jest.fn().mockResolvedValue(managed),
    getContexts: jest.fn().mockResolvedValue([a, b]),
    onDidChangeContext: jest.fn().mockReturnValue({ dispose: jest.fn() }),
  };
  const webview = {
    onDidReceiveMessage: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    postMessage: jest.fn().mockResolvedValue(true),
  };
  const view = { webview, onDidDispose: jest.fn() };
  new ContextSelectorProvider(manager as unknown as ContextManager).resolveWebviewView(
    view as unknown as vscode.WebviewView,
  );
  const receive = (type: string, profileId?: string) =>
    webview.onDidReceiveMessage.mock.calls[0]?.[0]({ type, profileId });
  receive('ready');
  await new Promise(setImmediate);
  return { manager, receive, state: () => webview.postMessage.mock.lastCall?.[0] };
}

test('the dropdown labels the delegated connection and distinguishes profiles that share an origin', async () => {
  const { state } = await scenario();
  expect(state()).toMatchObject({
    activeId: b.name,
    options: [
      { id: b.name, label: 'managed-demo · via test · ID ending 14f258 · test.example.test' },
      { id: a.name, label: 'test · ID ending b87c57 · test.example.test' },
    ],
  });
  expect(JSON.stringify(state())).not.toContain('fixture-first-token');
  expect(JSON.stringify(state())).not.toContain('fixture-other-token');
});

test('only an available connection invokes activation and cancellation restores the active option', async () => {
  jest.mocked(vscode.commands.executeCommand).mockClear();
  const { receive, state } = await scenario();
  receive('select', 'removed');
  receive('select', b.name);
  expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  receive('select', a.name);
  await new Promise(setImmediate);
  expect(vscode.commands.executeCommand).toHaveBeenCalledTimes(1);
  expect(vscode.commands.executeCommand).toHaveBeenCalledWith('xcsh.setActiveContext', a.name);
  expect(state()).toMatchObject({ activeId: b.name, pending: false });
});
