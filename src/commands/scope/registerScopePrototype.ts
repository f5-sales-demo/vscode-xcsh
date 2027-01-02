// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import type { ContextManager } from '../../config/contextManager';
import { withErrorHandling } from '../../utils/errors';
import { ScopeController } from './scopeController';

export function registerScopePrototype(context: vscode.ExtensionContext, manager: ContextManager): void {
  let current: ScopeController | undefined;
  const configuration = () => vscode.workspace.getConfiguration('xcsh.contextPrototype');
  const update = () => {
    const surface = configuration().get('surface');
    const enabled = surface === 'quickInput' || surface === 'editor';
    void vscode.commands.executeCommand('setContext', 'xcsh.contextPrototype', enabled);
  };
  const run = async (mode: 'create' | 'apply') => {
    const surface = configuration().get('surface');
    if (mode === 'apply' && surface !== 'quickInput' && surface !== 'editor') {
      return;
    }
    current?.dispose();
    const review = configuration().get('review');
    const controller = new ScopeController(
      manager,
      mode,
      surface === 'editor' ? 'editor' : 'quickInput',
      review === 'always' || review === 'exactRecent' ? review : 'automatic',
    );
    current = controller;
    try {
      await controller.run();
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
      withErrorHandling(() => run('create'), 'Create F5 Login Profile'),
    ),
    vscode.commands.registerCommand('xcsh.applyLoginPrototype', () =>
      withErrorHandling(() => run('apply'), 'Apply F5 Login Profile'),
    ),
  );
}
