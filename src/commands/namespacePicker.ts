// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { isNamespaceName } from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import type { ContextManager } from '../config/contextManager';
import { activeContextLocator } from '../config/contextTypes';
import { buildSelectableNamespaces } from '../tree/xcshExplorer';
import { showInfo, showWarning } from '../utils/errors';
import { presentConnection } from './contextPresentation';

export async function pickNamespace(manager: ContextManager, pendingLocator?: string): Promise<void> {
  const scope = await manager.getNamespaceSelectionContext(Boolean(pendingLocator));
  if (pendingLocator && (!scope || activeContextLocator(scope) !== pendingLocator)) {
    showWarning(vscode.l10n.t('The requested tenant changed. Open it again from Resources.'));
    return;
  }
  if (!scope) {
    showWarning(vscode.l10n.t('Select an XC tenant first.'));
    return;
  }
  const connection = presentConnection(scope).label;
  const tenant = scope.delegatedTenant
    ? vscode.l10n.t('{0} via {1}', scope.delegatedTenant.routeName, connection)
    : connection;
  while (true) {
    const inventory = await manager.readNamespaceInventory(scope, AbortSignal.timeout(5000)).catch(() => undefined);
    manager.assertNamespaceScope(scope);
    const names = pendingLocator ? (inventory?.names ?? []) : buildSelectableNamespaces(inventory?.names ?? []);
    const choices = [
      ...names.map((name) => ({
        label: name,
        description: !pendingLocator && name === scope.defaultNamespace ? vscode.l10n.t('selected') : undefined,
        action: 'select' as const,
      })),
      { label: vscode.l10n.t('Refresh'), action: 'refresh' as const },
      { label: vscode.l10n.t('Enter exact name'), action: 'exact' as const },
    ];
    const picked = await vscode.window.showQuickPick(choices, {
      title: vscode.l10n.t('Select Namespace · {0}', tenant),
      placeHolder: inventory
        ? vscode.l10n.t('Select a namespace for this scope')
        : vscode.l10n.t('Namespace inventory is unavailable. Refresh or enter an exact name.'),
      ignoreFocusOut: true,
    });
    if (!picked) {
      return;
    }
    manager.assertNamespaceScope(scope);
    if (picked.action === 'refresh') {
      continue;
    }
    const name =
      picked.action === 'exact'
        ? await vscode.window.showInputBox({
            prompt: vscode.l10n.t('Enter the exact namespace name'),
            ignoreFocusOut: true,
            validateInput: (value) =>
              isNamespaceName(value) ? undefined : vscode.l10n.t('Enter a valid exact namespace name.'),
          })
        : picked.label;
    if (!name) {
      return;
    }
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: vscode.l10n.t('Verifying namespace {0}…', name),
        cancellable: true,
      },
      async (_progress, cancellation) => {
        const controller = new AbortController();
        const listener = cancellation.onCancellationRequested(() => controller.abort());
        try {
          if (cancellation.isCancellationRequested) {
            controller.abort();
          }
          await manager.setContextNamespace(scope.name, name, scope, controller.signal);
          showInfo(vscode.l10n.t('Active namespace set to {0}', name));
        } catch (error) {
          if (!controller.signal.aborted) {
            throw error;
          }
        } finally {
          listener.dispose();
        }
      },
    );
    return;
  }
}
