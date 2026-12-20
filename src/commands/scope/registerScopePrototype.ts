// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import type { ContextManager } from '../../config/contextManager';
import type { ContextProvider, ContextTreeItem } from '../../tree/contextProvider';
import { withErrorHandling } from '../../utils/errors';
import { ScopeController } from './scopeController';

export function registerScopePrototype(
  context: vscode.ExtensionContext,
  manager: ContextManager,
  provider: ContextProvider,
): void {
  let current: ScopeController | undefined;
  const configuration = () => vscode.workspace.getConfiguration('xcsh.contextPrototype');
  const update = () => {
    const surface = configuration().get('surface');
    const enabled = surface === 'quickInput' || surface === 'editor';
    void vscode.commands.executeCommand('setContext', 'xcsh.contextPrototype', enabled);
    provider.setScopePrototype(enabled);
  };
  const run = async (mode: 'create' | 'apply', row?: ContextTreeItem) => {
    const surface = configuration().get('surface');
    if (mode === 'apply' && surface !== 'quickInput' && surface !== 'editor') {
      return;
    }
    current?.dispose();
    const controller = new ScopeController(
      manager,
      mode,
      surface === 'editor' ? 'editor' : 'quickInput',
      configuration().get('review') === 'exactRecent',
    );
    current = controller;
    try {
      await controller.run(row?.getContext().name);
    } finally {
      if (current === controller) {
        current = undefined;
      }
    }
  };
  update();
  context.subscriptions.push(
    { dispose: () => current?.dispose() },
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('xcsh.contextPrototype')) {
        current?.dispose();
        update();
      }
    }),
    vscode.commands.registerCommand('xcsh.createProfilePrototype', () =>
      withErrorHandling(() => run('create'), 'Create Profile'),
    ),
    vscode.commands.registerCommand('xcsh.applyContextPrototype', (row?: ContextTreeItem) =>
      withErrorHandling(() => run('apply', row), 'Apply Context'),
    ),
  );
}
