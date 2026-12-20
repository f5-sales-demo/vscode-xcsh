// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { type DelegatedTenant, discoverManagedTenants } from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import type { ContextManager } from '../config/contextManager';

export class ContextActivationController {
  constructor(private readonly manager: ContextManager) {}

  async run(name: string, offerNamespace = false): Promise<boolean> {
    const { context, raw } = this.manager.reviewContext(name);
    const pick = await this.chooseTenant(context.apiUrl, context.apiToken);
    if (pick === undefined) {
      return false;
    }
    const managed: DelegatedTenant | undefined = pick ?? undefined;
    const tenant = managed ? { kind: 'managed' as const, tenantId: managed.tenantId } : { kind: 'operating' as const };
    const namespace = this.manager.getRememberedNamespace(name, tenant) ?? 'default';
    const changed = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: vscode.l10n.t('Verifying the selected tenant…'),
        cancellable: true,
      },
      (_progress, cancellation) => {
        const controller = new AbortController();
        cancellation.onCancellationRequested(() => controller.abort());
        return this.manager.setActiveContext(name, tenant, managed?.routeName, namespace, raw, controller.signal);
      },
    );
    if (changed && offerNamespace) {
      await this.offerNamespace();
    }
    return true;
  }

  private async chooseTenant(apiUrl: string, apiToken: string): Promise<DelegatedTenant | null | undefined> {
    const cursors: Array<string | undefined> = [undefined];
    let pageIndex = 0;
    let filter = '';
    while (true) {
      const cursor = cursors[pageIndex];
      const page = await discoverManagedTenants(apiUrl, apiToken, filter, cursor, AbortSignal.timeout(5000));
      if (page.kind === 'unavailable' || (page.kind === 'available' && !filter && !page.tenants.length && !page.next)) {
        return null;
      }
      const choices: Array<
        vscode.QuickPickItem & {
          action: 'operating' | 'search' | 'previous' | 'next' | 'retry' | 'tenant';
          tenant?: DelegatedTenant;
        }
      > = [{ label: vscode.l10n.t('Operating tenant'), action: 'operating' }];
      if (page.kind === 'available') {
        if (pageIndex > 0) {
          choices.push({ label: vscode.l10n.t('Previous page'), action: 'previous' });
        }
        choices.push(
          ...page.tenants.map((tenant) => ({
            label: tenant.routeName,
            description: tenant.tenantId,
            action: 'tenant' as const,
            tenant,
          })),
        );
        if (page.next && page.next !== cursor) {
          choices.push({ label: vscode.l10n.t('Next page'), action: 'next' });
        }
      } else if (page.kind === 'error') {
        choices.push({
          label: vscode.l10n.t('Retry discovery'),
          description: page.message,
          action: 'retry',
        });
      }
      choices.push({ label: vscode.l10n.t('Search managed tenants'), action: 'search' });
      const picked = await vscode.window.showQuickPick(choices, {
        placeHolder: vscode.l10n.t('Select an XC tenant'),
        ignoreFocusOut: true,
      });
      switch (picked?.action) {
        case 'operating':
          return null;
        case 'tenant':
          return picked.tenant;
        case 'previous':
          pageIndex = Math.max(0, pageIndex - 1);
          break;
        case 'next':
          if (page.kind === 'available' && page.next) {
            pageIndex += 1;
            cursors[pageIndex] = page.next;
            cursors.length = pageIndex + 1;
          }
          break;
        case 'search': {
          const query = await vscode.window.showInputBox({
            prompt: vscode.l10n.t('Managed tenant name or ID'),
            value: filter,
          });
          if (query !== undefined) {
            filter = query.trim();
            pageIndex = 0;
            cursors.splice(0, cursors.length, undefined);
          }
          break;
        }
        case 'retry':
          break;
        default:
          return undefined;
      }
    }
  }

  private async offerNamespace(): Promise<void> {
    while (true) {
      const active = await this.manager.getActiveContext();
      if (!active) {
        return;
      }
      try {
        const client = await this.manager.getClient(active.name);
        const namespaces = (await client.listNamespaces()).map((namespace) => namespace.name);
        const choices = [
          ...namespaces.map((name) => ({
            label: name,
            description: name === active.defaultNamespace ? vscode.l10n.t('active') : undefined,
            action: 'select' as const,
          })),
          { label: vscode.l10n.t('$(add) Create namespace'), action: 'create' as const },
        ];
        const picked = await vscode.window.showQuickPick(choices, {
          placeHolder: vscode.l10n.t('Select a namespace for this scope'),
          ignoreFocusOut: true,
        });
        if (!picked) {
          return;
        }
        if (picked.action === 'create') {
          await vscode.commands.executeCommand('xcsh.createNamespace');
        } else if (picked.label !== active.defaultNamespace) {
          await this.manager.setContextNamespace(active.name, picked.label, active);
        }
        return;
      } catch {
        const retry = vscode.l10n.t('Retry namespace inventory');
        const picked = await vscode.window.showWarningMessage(
          vscode.l10n.t('Namespace inventory is unavailable. The current namespace was kept.'),
          retry,
        );
        if (picked !== retry) {
          return;
        }
      }
    }
  }
}
