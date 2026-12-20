// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { contextSelector } from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import type { ContextManager } from '../config/contextManager';
import { isReservedEnvKey, isValidEnvKey } from '../config/contextTypes';
import type { ContextTreeItem } from '../tree/contextProvider';
import { buildSelectableNamespaces } from '../tree/xcshExplorer';
import { showInfo, showWarning, withErrorHandling } from '../utils/errors';
import { ContextActivationController } from './contextActivation';
import { ContextAddController } from './contextAddWizard';
import { ContextBundleController } from './contextBundles';
import { ContextEditController, type ContextEditTarget } from './contextEdit';
import { ContextPickerController } from './contextPicker';

/**
 * Resolve the target context name: use the tree node if invoked from the view,
 * otherwise prompt with a quick pick. Returns undefined if the user cancels or
 * no contexts exist.
 */
async function selectContextName(
  contextManager: ContextManager,
  node: ContextTreeItem | string | undefined,
  placeHolder: string,
): Promise<string | undefined> {
  if (typeof node === 'string') {
    return node;
  }
  if (node) {
    return node.getContext().name;
  }
  const contexts = await contextManager.getContexts();
  if (contexts.length === 0) {
    showWarning(vscode.l10n.t('No contexts configured'));
    return undefined;
  }
  const selected = await vscode.window.showQuickPick(
    contexts.map((c) => ({ label: contextSelector(c), name: c.name, description: c.apiUrl })),
    { placeHolder, ignoreFocusOut: true },
  );
  return selected?.name;
}

/**
 * Register context management commands
 */
export function registerContextCommands(context: vscode.ExtensionContext, contextManager: ContextManager): void {
  // ADD CONTEXT
  context.subscriptions.push(
    vscode.commands.registerCommand('xcsh.addContext', async () => {
      await withErrorHandling(async () => {
        const result = await new ContextAddController(contextManager).run();
        if (!result) {
          return;
        }
        showInfo(
          result.applied
            ? vscode.l10n.t('Profile "{0}" saved and applied.', result.name)
            : vscode.l10n.t('Profile "{0}" saved but not applied.', result.name),
        );
      }, 'Add context');
    }),
    vscode.commands.registerCommand('xcsh.openContextPicker', () =>
      withErrorHandling(() => new ContextPickerController(contextManager).run(), 'Select profile'),
    ),
    vscode.commands.registerCommand('xcsh.importProfiles', () =>
      withErrorHandling(() => new ContextBundleController(contextManager).importBundle(), 'Import profiles'),
    ),
    vscode.commands.registerCommand('xcsh.exportProfiles', () =>
      withErrorHandling(() => new ContextBundleController(contextManager).exportBundle(), 'Export profiles'),
    ),
  );

  // EDIT CONTEXT
  context.subscriptions.push(
    vscode.commands.registerCommand('xcsh.editContext', async (target?: ContextEditTarget) => {
      await withErrorHandling(() => new ContextEditController(contextManager).run(target), 'Edit context');
    }),
  );

  // MANAGE CONTEXT ENV VARS
  context.subscriptions.push(
    vscode.commands.registerCommand('xcsh.manageContextEnv', async (node?: ContextTreeItem | string) => {
      await withErrorHandling(async () => {
        const contextName = await selectContextName(
          contextManager,
          node,
          vscode.l10n.t('Select context to manage env vars'),
        );
        if (!contextName) {
          return;
        }

        let reviewed: ReturnType<ContextManager['reviewContext']>;
        try {
          reviewed = contextManager.reviewContext(contextName);
        } catch {
          showWarning(vscode.l10n.t('Context "{0}" not found', contextName));
          return;
        }
        const ctx = reviewed.context;

        const envKeys = Object.keys(ctx.env ?? {}).sort();
        const setLabel = vscode.l10n.t('$(add) Add or update a variable');
        const removeLabel = vscode.l10n.t('$(trash) Remove a variable');

        const action = await vscode.window.showQuickPick(
          envKeys.length > 0 ? [{ label: setLabel }, { label: removeLabel }] : [{ label: setLabel }],
          {
            placeHolder:
              envKeys.length > 0
                ? vscode.l10n.t('{0} variable(s) set: {1}', envKeys.length, envKeys.join(', '))
                : vscode.l10n.t('No environment variables set'),
            ignoreFocusOut: true,
          },
        );
        if (!action) {
          return;
        }

        if (action.label === setLabel) {
          const rawKey = await vscode.window.showInputBox({
            prompt: vscode.l10n.t('Environment variable name'),
            ignoreFocusOut: true,
            validateInput: (value) => {
              const v = value.trim();
              if (!v) {
                return vscode.l10n.t('Name is required');
              }
              if (!isValidEnvKey(v)) {
                return vscode.l10n.t('Use letters, digits and underscore; must not start with a digit');
              }
              if (isReservedEnvKey(v)) {
                return vscode.l10n.t('"{0}" is reserved and cannot be set on a context', v);
              }
              return null;
            },
          });
          if (!rawKey) {
            return;
          }
          const key = rawKey.trim();
          const value = await vscode.window.showInputBox({
            prompt: vscode.l10n.t('Value for {0}', key),
            value: ctx.env?.[key] ?? '',
            ignoreFocusOut: true,
          });
          if (value === undefined) {
            return;
          }
          const approve = vscode.l10n.t('Save Environment Change');
          if (
            (await vscode.window.showWarningMessage(
              vscode.l10n.t('Set {0} on {1}?', key, contextSelector(ctx)),
              {
                modal: true,
                detail: vscode.l10n.t('The value will be stored with the selected profile.'),
              },
              approve,
            )) !== approve
          ) {
            return;
          }
          await contextManager.setContextEnv(contextName, key, value, reviewed.raw);
          showInfo(vscode.l10n.t('Set {0} on context "{1}"', key, contextName));
        } else {
          const key = await vscode.window.showQuickPick(envKeys, {
            placeHolder: vscode.l10n.t('Select a variable to remove'),
            ignoreFocusOut: true,
          });
          if (!key) {
            return;
          }
          const approve = vscode.l10n.t('Remove Environment Variable');
          if (
            (await vscode.window.showWarningMessage(
              vscode.l10n.t('Remove {0} from {1}?', key, contextSelector(ctx)),
              { modal: true },
              approve,
            )) !== approve
          ) {
            return;
          }
          await contextManager.unsetContextEnv(contextName, key, reviewed.raw);
          showInfo(vscode.l10n.t('Removed {0} from context "{1}"', key, contextName));
        }
      }, 'Manage context env vars');
    }),
  );

  // SELECT ACTIVE NAMESPACE (Resources view) — pick from a live list of tenant
  // namespaces (default + custom, excluding system/shared) and activate it.
  context.subscriptions.push(
    vscode.commands.registerCommand('xcsh.selectActiveNamespace', async () => {
      await withErrorHandling(async () => {
        const activeContext = await contextManager.getActiveContext();
        if (!activeContext) {
          showWarning(vscode.l10n.t('No active context'));
          return;
        }

        const client = await contextManager.getClient(activeContext.name);
        const namespaces = await client.listNamespaces();
        const selectable = buildSelectableNamespaces(namespaces.map((ns) => ns.name));
        if (selectable.length === 0) {
          showWarning(vscode.l10n.t('No selectable namespaces available'));
          return;
        }

        const current = activeContext.defaultNamespace || 'default';
        const picked = await vscode.window.showQuickPick(
          selectable.map((name) => ({
            label: name,
            description: name === current ? vscode.l10n.t('active') : undefined,
          })),
          { placeHolder: vscode.l10n.t('Select active namespace'), ignoreFocusOut: true },
        );
        if (!picked || picked.label === current) {
          return;
        }

        await contextManager.setContextNamespace(activeContext.name, picked.label, activeContext);
        showInfo(vscode.l10n.t('Active namespace set to {0}', picked.label));
      }, 'Select active namespace');
    }),
  );

  // VALIDATE CONTEXT
  context.subscriptions.push(
    vscode.commands.registerCommand('xcsh.validateContext', async (node?: ContextTreeItem) => {
      await withErrorHandling(async () => {
        const contextName = await selectContextName(contextManager, node, vscode.l10n.t('Select context to validate'));
        if (!contextName) {
          return;
        }

        const valid = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t('Validating "{0}"…', contextName),
          },
          () => contextManager.validateContext(contextName),
        );

        if (valid) {
          showInfo(vscode.l10n.t('Context "{0}" is valid — the API token authenticated', contextName));
        } else {
          showWarning(vscode.l10n.t('Context "{0}" failed validation — the API token was rejected', contextName));
        }
      }, 'Validate context');
    }),
  );

  // DELETE CONTEXT
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'xcsh.deleteContext',
      async (node?: ContextTreeItem | string, reviewedRaw?: string) => {
        await withErrorHandling(async () => {
          let contextName: string | undefined;

          if (typeof node === 'string') {
            contextName = node;
          } else if (node) {
            contextName = node.getContext().name;
          } else {
            // Prompt user to select context
            const contexts = await contextManager.getContexts();
            if (contexts.length === 0) {
              showWarning(vscode.l10n.t('No contexts configured'));
              return;
            }

            const selected = await vscode.window.showQuickPick(
              contexts.map((c) => ({
                label: contextSelector(c),
                name: c.name,
                description: c.apiUrl,
              })),
              { placeHolder: vscode.l10n.t('Select context to delete'), ignoreFocusOut: true },
            );

            if (!selected) {
              return;
            }

            contextName = selected.name;
          }

          // Confirm deletion
          const reviewed = contextManager.reviewContext(contextName);
          if (reviewedRaw !== undefined && reviewed.raw !== reviewedRaw) {
            throw new Error(vscode.l10n.t('The saved profile changed. Review deletion again.'));
          }
          const confirm = await vscode.window.showWarningMessage(
            vscode.l10n.t('Delete context "{0}"? This cannot be undone.', contextName),
            { modal: true },
            vscode.l10n.t('Delete'),
          );

          if (confirm !== vscode.l10n.t('Delete')) {
            return;
          }

          await contextManager.deleteContext(contextName, reviewed.raw);
          showInfo(vscode.l10n.t('Context "{0}" deleted', contextName));
        }, 'Delete context');
      },
    ),
  );

  // SET ACTIVE CONTEXT
  context.subscriptions.push(
    vscode.commands.registerCommand('xcsh.setActiveContext', async (target?: ContextTreeItem | string) => {
      await withErrorHandling(async () => {
        let contextName: string | undefined;

        if (typeof target === 'string') {
          contextName = target;
        } else if (target) {
          contextName = target.getContext().name;
        } else {
          await new ContextPickerController(contextManager).run();
          return;
        }

        if (await new ContextActivationController(contextManager).run(contextName)) {
          showInfo(vscode.l10n.t('Active context set to "{0}"', contextName));
        }
      }, 'Set active context');
    }),
    vscode.commands.registerCommand('xcsh.switchTenant', async () => {
      await withErrorHandling(async () => {
        const active = await contextManager.getActiveContext();
        if (!active?.delegatedAccess && !active?.delegatedTenant) {
          showWarning(vscode.l10n.t('The active profile does not provide delegated tenant access.'));
          return;
        }
        await new ContextActivationController(contextManager).run(active.name, true);
      }, 'Switch tenant');
    }),
  );

  // CLEAR AUTH CACHE
  context.subscriptions.push(
    vscode.commands.registerCommand('xcsh.clearAuthCache', async () => {
      await withErrorHandling(() => {
        contextManager.clearAllCachesPublic();
        showInfo(vscode.l10n.t('Authentication cache cleared. Re-authentication will occur on next request.'));
        return Promise.resolve();
      }, 'Clear auth cache');
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('xcsh.manageScimCredential', async (node?: ContextTreeItem | string) => {
      await withErrorHandling(async () => {
        const name = await selectContextName(contextManager, node, vscode.l10n.t('Select a saved profile for SCIM'));
        if (!name) {
          return;
        }
        const { context: profile, raw } = contextManager.reviewContext(name);
        const selected = await vscode.window.showQuickPick(
          [
            { label: vscode.l10n.t('Set or Replace'), action: 'set' as const },
            { label: vscode.l10n.t('Validate'), action: 'validate' as const },
            { label: vscode.l10n.t('Remove'), action: 'remove' as const },
          ],
          {
            placeHolder: vscode.l10n.t('SCIM credential for {0}', contextSelector(profile)),
            ignoreFocusOut: true,
          },
        );
        if (!selected) {
          return;
        }
        let token: string | undefined;
        if (selected.action === 'set') {
          token = await vscode.window.showInputBox({
            prompt: vscode.l10n.t('SCIM Bearer token'),
            password: true,
            ignoreFocusOut: true,
          });
          if (!token) {
            return;
          }
        }
        if (selected.action === 'remove') {
          const remove = vscode.l10n.t('Remove SCIM Credential');
          if (
            (await vscode.window.showWarningMessage(
              vscode.l10n.t('Remove the SCIM credential for {0}?', contextSelector(profile)),
              { modal: true },
              remove,
            )) !== remove
          ) {
            return;
          }
        }
        const result = await contextManager.manageScim(name, selected.action, raw, token);
        if ('status' in result) {
          if (result.status === 'connected') {
            showInfo(vscode.l10n.t('SCIM credential verified (HTTP {0}).', result.httpStatus));
          } else {
            showWarning(
              result.status === 'offline'
                ? vscode.l10n.t('The SCIM endpoint could not be reached.')
                : vscode.l10n.t('SCIM credential validation failed (HTTP {0}).', result.httpStatus),
            );
          }
        } else {
          showInfo(
            'saved' in result ? vscode.l10n.t('SCIM credential saved.') : vscode.l10n.t('SCIM credential removed.'),
          );
        }
      }, 'Manage SCIM credential');
    }),
    vscode.commands.registerCommand('xcsh.migrateLegacyContext', async () => {
      await withErrorHandling(async () => {
        const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const candidates = contextManager.listLegacyContexts(folder);
        if (!candidates.length) {
          showInfo(vscode.l10n.t('No legacy contexts are available for migration.'));
          return;
        }
        const picked = await vscode.window.showQuickPick(
          candidates.map((candidate) => ({
            ...candidate,
            description: candidate.workspace ? vscode.l10n.t('Workspace') : vscode.l10n.t('Shared configuration'),
          })),
          {
            placeHolder: vscode.l10n.t('Select a legacy context to migrate'),
            ignoreFocusOut: true,
          },
        );
        if (!picked) {
          return;
        }
        const promote = vscode.l10n.t('Move Credentials');
        const profileId = await contextManager.migrateLegacy(
          picked,
          async () =>
            (await vscode.window.showWarningMessage(
              vscode.l10n.t('Move these workspace credentials to the shared xcsh store?'),
              {
                modal: true,
                detail: vscode.l10n.t(
                  'They will be available to xcsh and to other editor workspaces under your account.',
                ),
              },
              promote,
            )) === promote,
        );
        if (profileId) {
          showInfo(vscode.l10n.t('Legacy context migrated and verified.'));
        }
      }, 'Migrate legacy context');
    }),
  );
}
