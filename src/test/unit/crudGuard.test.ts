// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { registerCrudCommands } from '../../commands/crud';
import type { ContextManager } from '../../config/contextManager';
import { XCSHApiError } from '../../utils/errors';

test('Apply Resource never creates after a denied named GET', async () => {
  const document = JSON.stringify({
    kind: 'healthcheck',
    metadata: { name: 'sample', namespace: 'default' },
    spec: {},
  });
  const activeEditor = jest.replaceProperty(vscode.window, 'activeTextEditor', {
    document: { fileName: 'sample.healthcheck.xcsh.json', getText: () => document },
  } as unknown as vscode.TextEditor);
  const client = {
    get: jest.fn().mockRejectedValue(new XCSHApiError(403)),
    customRequest: jest.fn().mockRejectedValue(new XCSHApiError(403)),
    readNamespace: jest.fn().mockResolvedValue({ metadata: { name: 'default' }, spec: {}, description: '' }),
    create: jest.fn(),
    replace: jest.fn(),
  };
  const context = { name: 'fixture', apiUrl: 'https://fixture.example.test', defaultNamespace: 'default' };
  const manager = {
    getActiveContext: jest.fn().mockResolvedValue(context),
    getClient: jest.fn().mockResolvedValue(client),
    assertActiveContext: jest.fn(),
  } as unknown as ContextManager;
  jest.mocked(vscode.window.showInformationMessage).mockResolvedValue('Create' as never);
  jest.mocked(vscode.window.showWarningMessage).mockResolvedValue('Continue' as never);
  try {
    registerCrudCommands(
      { subscriptions: [] } as unknown as vscode.ExtensionContext,
      { refresh: jest.fn() } as never,
      manager,
      {} as never,
      {} as never,
      {} as never,
    );
    const apply = jest.mocked(vscode.commands.registerCommand).mock.calls.find(([id]) => id === 'xcsh.apply')?.[1];
    await apply?.();
    expect(client.get.mock.calls.length + client.customRequest.mock.calls.length).toBe(1);
    expect(client.create).not.toHaveBeenCalled();
    expect(client.replace).not.toHaveBeenCalled();
  } finally {
    activeEditor.restore();
  }
});
