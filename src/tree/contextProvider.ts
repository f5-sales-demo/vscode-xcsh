// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { contextSelectionCommands } from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import type { ContextManager } from '../config/contextManager';
import type { TokenHealth, XCSHContext } from '../config/contextTypes';
import type { XCSHTreeItem } from './treeTypes';

export class ContextProvider implements vscode.TreeDataProvider<ContextTreeItem> {
  private scopePrototype = false;
  private readonly changed = new vscode.EventEmitter<ContextTreeItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly manager: ContextManager) {
    manager.onDidChangeContext(() => this.refresh());
  }

  getTreeItem(element: ContextTreeItem): vscode.TreeItem {
    return element.getTreeItem();
  }

  async getChildren(element?: ContextTreeItem): Promise<ContextTreeItem[]> {
    if (element) {
      return [];
    }
    const [profiles, active] = await Promise.all([this.manager.getContexts(), this.manager.getActiveContext()]);
    const selections = contextSelectionCommands({
      choices: profiles.map((context) => ({
        target: { name: context.name },
        context,
      })),
    });
    return selections
      .sort(
        (a, b) =>
          Number(b.target.name === active?.name) - Number(a.target.name === active?.name) ||
          a.value.localeCompare(b.value),
      )
      .map(({ context, scope, idPrefix, needsId }) => {
        const selected = active?.name === context.name;
        return new ContextTreeItem(
          selected ? active : context,
          selected,
          this.manager.getTokenHealth(context),
          needsId ? `${scope} · ${idPrefix}` : scope,
          this.scopePrototype,
        );
      });
  }

  setScopePrototype(enabled: boolean): void {
    this.scopePrototype = enabled;
    this.refresh();
  }

  refresh(): void {
    this.changed.fire(undefined);
  }
}

/**
 * Context tree item
 */
export class ContextTreeItem implements XCSHTreeItem {
  constructor(
    private readonly context: XCSHContext,
    private readonly isActive: boolean,
    private readonly health: TokenHealth,
    private readonly label = context.name,
    private readonly scopePrototype = false,
  ) {}

  getTreeItem(): vscode.TreeItem {
    const label = this.isActive ? `${this.label} ${vscode.l10n.t('(active)')}` : this.label;

    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);

    item.contextValue = 'context';
    item.id = this.context.name;
    item.iconPath = new vscode.ThemeIcon(this.getIcon());
    item.tooltip = this.buildTooltip();
    item.description = this.scopePrototype ? undefined : this.context.delegatedTenant?.routeName;

    if (this.scopePrototype) {
      item.command = {
        command: 'xcsh.applyContextPrototype',
        title: vscode.l10n.t('Apply Context'),
        arguments: [this],
      };
    } else if (!this.isActive) {
      item.command = {
        command: 'xcsh.setActiveContext',
        title: 'Set as Active Context',
        arguments: [this],
      };
    }

    return item;
  }

  getChildren(): Promise<XCSHTreeItem[]> {
    return Promise.resolve([]);
  }

  getContext(): XCSHContext {
    return this.context;
  }

  private getIcon(): string {
    if (this.isActive) {
      // Health-based icons for the active context
      switch (this.health) {
        case 'expired':
          return 'error';
        case 'expiring':
          return 'warning';
        default:
          return 'pass-filled';
      }
    }
    return 'account';
  }

  private buildTooltip(): string {
    const lines = [
      `${vscode.l10n.t('Name')}: ${this.context.name}`,
      `${vscode.l10n.t('URL')}: ${this.context.apiUrl}`,
      `${vscode.l10n.t('Token')}: ${vscode.l10n.t('Configured')}`,
      `${vscode.l10n.t('Namespace name')}: ${this.context.defaultNamespace}`,
      ...(this.scopePrototype && this.context.delegatedTenant
        ? [vscode.l10n.t('Managed tenant {0}', this.context.delegatedTenant.routeName)]
        : []),
    ];

    const env = this.context.env;
    if (env) {
      for (const key of Object.keys(env).sort()) {
        lines.push(`${key}: ${vscode.l10n.t('Configured')}`);
      }
    }

    if (this.context.metadata?.expiresAt) {
      lines.push(`${vscode.l10n.t('Expires')}: ${this.context.metadata.expiresAt}`);
    }

    lines.push(`${vscode.l10n.t('Health')}: ${this.health}`);

    if (this.isActive) {
      lines.push(vscode.l10n.t('Status: Active'));
    }

    return lines.join('\n');
  }
}
