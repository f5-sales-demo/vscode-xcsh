// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { type DelegatedTenant, discoverManagedTenants } from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import type { ContextManager } from '../config/contextManager';

export class ContextActivationController {
  constructor(private readonly manager: ContextManager) {}

  async run(name: string): Promise<boolean> {
    const { context, raw } = this.manager.reviewContext(name);
    let managed: DelegatedTenant | undefined;
    if (context.delegatedAccess) {
      const pick = await this.chooseTenant(context.apiUrl, context.apiToken);
      if (pick === undefined) {
        return false;
      }
      managed = pick ?? undefined;
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Verifying the selected tenant…') },
      () =>
        this.manager.setActiveContext(
          name,
          managed ? { kind: 'managed', tenantId: managed.tenantId } : { kind: 'operating' },
          managed?.routeName,
          'default',
          raw,
        ),
    );
    return true;
  }

  private async chooseTenant(apiUrl: string, apiToken: string): Promise<DelegatedTenant | null | undefined> {
    let cursor: string | undefined;
    let filter = '';
    while (true) {
      const page = await discoverManagedTenants(apiUrl, apiToken, filter, cursor, AbortSignal.timeout(5000));
      const choices: Array<
        vscode.QuickPickItem & {
          action: 'operating' | 'search' | 'next' | 'retry' | 'tenant';
          tenant?: DelegatedTenant;
        }
      > = [{ label: vscode.l10n.t('Operating tenant'), action: 'operating' }];
      if (page.kind === 'available') {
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
        choices.push({ label: vscode.l10n.t('Retry discovery'), description: page.message, action: 'retry' });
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
        case 'next':
          cursor = page.kind === 'available' ? page.next : undefined;
          break;
        case 'search': {
          const query = await vscode.window.showInputBox({
            prompt: vscode.l10n.t('Managed tenant name or ID'),
            value: filter,
          });
          if (query !== undefined) {
            filter = query.trim();
            cursor = undefined;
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
}
