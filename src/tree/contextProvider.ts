// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import {
  type ConnectionPresentation,
  joinDetails,
  presentConnection,
  presentConnections,
  presentDestination,
} from '../commands/contextPresentation';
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
    const connections = presentConnections(profiles);
    return profiles
      .sort(
        (a, b) =>
          Number(b.name === active?.name) - Number(a.name === active?.name) ||
          (connections.get(a.name)?.label ?? '').localeCompare(connections.get(b.name)?.label ?? ''),
      )
      .map((context) => {
        const selected = active?.name === context.name;
        return new ContextTreeItem(
          selected ? active : context,
          selected,
          this.manager.getTokenHealth(context),
          connections.get(context.name),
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
    private readonly connection: ConnectionPresentation = presentConnection(context),
    private readonly scopePrototype = false,
  ) {}

  getTreeItem(): vscode.TreeItem {
    const delegated = this.context.delegatedTenant;
    const destination = this.isActive
      ? presentDestination(
          this.connection,
          delegated
            ? { tenant: { kind: 'managed', tenantId: delegated.tenantId }, routeName: delegated.routeName }
            : { tenant: { kind: 'operating' } },
          this.context.defaultNamespace,
        )
      : undefined;
    const display = destination ?? this.connection;

    const item = new vscode.TreeItem(display.label, vscode.TreeItemCollapsibleState.None);

    item.contextValue = 'context';
    item.id = this.context.name;
    item.iconPath = new vscode.ThemeIcon(this.getIcon());
    item.tooltip = this.buildTooltip(display);
    item.description = destination
      ? joinDetails(destination.via, this.context.defaultNamespace, this.connection.detail)
      : this.connection.detail;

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

  private buildTooltip(display: ConnectionPresentation): string {
    const lines = [
      display.label,
      ...(display.detail ? [display.detail] : []),
      `${vscode.l10n.t('Token')}: ${vscode.l10n.t('Configured')}`,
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
