// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import {
  applyNamespaceReview,
  contextProfileScope,
  isNamespaceName,
  type NamespaceWrite,
  prepareNamespaceReview,
} from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import type { ContextManager } from '../config/contextManager';
import { activeContextLocator } from '../config/contextTypes';
import { NamespaceChoiceNode, type NamespaceNode, type XCSHExplorerProvider } from '../tree/xcshExplorer';
import { showInfo, showWarning, withErrorHandling } from '../utils/errors';

export function registerNamespaceCommands(
  extension: vscode.ExtensionContext,
  manager: ContextManager,
  explorer: XCSHExplorerProvider,
): void {
  const run = (verb: NamespaceWrite['verb'], node?: NamespaceNode) =>
    withErrorHandling(async () => {
      const context = await manager.getActiveContext();
      if (!context) {
        showWarning(vscode.l10n.t('Select an XC tenant first.'));
        return;
      }
      const data = node?.getData();
      if (data && data.profileName !== activeContextLocator(context)) {
        throw new Error(vscode.l10n.t('The active scope changed. Refresh Explorer and try again.'));
      }
      const assertCurrent = () => manager.assertActiveContext(context);
      const client = await manager.getClient(context.name, context);
      const signal = AbortSignal.timeout(120000);
      const name =
        verb === 'create'
          ? await vscode.window.showInputBox({
              prompt: vscode.l10n.t('New namespace name'),
              ignoreFocusOut: true,
              validateInput: (value) =>
                isNamespaceName(value) ? undefined : vscode.l10n.t('Enter a valid namespace name.'),
            })
          : (data?.name ?? context.defaultNamespace);
      if (!name) {
        return;
      }

      const current = verb === 'update' ? await client.readNamespace(name, signal) : undefined;
      const description =
        verb === 'delete'
          ? undefined
          : await vscode.window.showInputBox({
              prompt: vscode.l10n.t('Namespace description'),
              value: current?.description ?? '',
              ignoreFocusOut: true,
            });
      if (verb !== 'delete' && description === undefined) {
        return;
      }
      const write: NamespaceWrite = { verb, name, description };
      const review = await prepareNamespaceReview(client, write, assertCurrent, signal);
      const tenant = context.delegatedTenant
        ? `${context.delegatedTenant.routeName} (${context.delegatedTenant.tenantId})`
        : (review.tenantId ?? contextProfileScope(context));
      const detail =
        verb === 'delete'
          ? vscode.l10n.t('Permanently delete the namespace and all of its contents.')
          : vscode.l10n.t(
              'Description changes from {0} to {1}.',
              JSON.stringify(review.current?.description ?? ''),
              JSON.stringify(description ?? ''),
            );
      const approve =
        verb === 'delete'
          ? vscode.l10n.t('Cascade Delete')
          : verb === 'create'
            ? vscode.l10n.t('Create Namespace')
            : vscode.l10n.t('Update Namespace');
      const selected = await vscode.window.showWarningMessage(
        vscode.l10n.t('{0} on tenant {1} ({2})', name, tenant, context.apiUrl),
        { modal: true, detail },
        approve,
      );
      if (selected !== approve) {
        return;
      }
      const result = await applyNamespaceReview(client, write, review.revision, assertCurrent, signal);
      explorer.refresh();
      if (!result.confirmed) {
        showWarning(vscode.l10n.t('The namespace change is unverified. {0}.', result.confirmation));
        return;
      }
      showInfo(vscode.l10n.t('Verified namespace change for {0}.', name));
      if (verb === 'delete' && context.defaultNamespace === name) {
        try {
          await manager.recoverDeletedNamespace(context);
          showInfo(vscode.l10n.t('Active namespace set to default.'));
        } catch {
          void vscode.window.showWarningMessage(vscode.l10n.t('Select a replacement namespace in Resources.'));
          await vscode.commands.executeCommand('xcsh.openResources');
        }
      }
    }, 'Manage namespace');

  extension.subscriptions.push(
    vscode.commands.registerCommand('xcsh.selectActiveNamespace', () =>
      vscode.commands.executeCommand('xcsh.openResources'),
    ),
    vscode.commands.registerCommand('xcsh.useNamespace', (node?: unknown) =>
      withErrorHandling(async () => {
        if (!(node instanceof NamespaceChoiceNode)) {
          return;
        }
        const scope = node.scope;
        manager.assertNamespaceScope(scope);
        const name =
          node.namespace ??
          (await vscode.window.showInputBox({
            prompt: vscode.l10n.t('Enter the exact namespace name'),
            ignoreFocusOut: true,
            validateInput: (value) =>
              isNamespaceName(value) ? undefined : vscode.l10n.t('Enter a valid exact namespace name.'),
          }));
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
            } catch (error) {
              if (!controller.signal.aborted) {
                throw error;
              }
            } finally {
              listener.dispose();
            }
          },
        );
      }, 'Select namespace in Resources'),
    ),
    vscode.commands.registerCommand('xcsh.createNamespace', () => run('create')),
    vscode.commands.registerCommand('xcsh.updateNamespaceDescription', (node?: NamespaceNode) => run('update', node)),
    vscode.commands.registerCommand('xcsh.deleteNamespace', (node?: NamespaceNode) => run('delete', node)),
  );
}
