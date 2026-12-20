// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import type { ContextManager, VerifiedScopeHistoryEntry } from '../config/contextManager';
import { showInfo, showWarning } from '../utils/errors';
import { ContextEditController } from './contextEdit';
import {
  isActiveScope,
  matchesContextSearch,
  presentConnections,
  presentDestination,
  showProfileDetails,
} from './contextPresentation';
import { ScopeController } from './scope/scopeController';

type PickerKind = 'profile' | 'history' | 'unavailable' | 'manage' | 'separator';
interface PickerEntry extends vscode.QuickPickItem {
  entryKind: PickerKind;
  profileId?: string;
  history?: VerifiedScopeHistoryEntry;
  keywords?: string[];
}
interface PickerResult {
  entry: PickerEntry;
  actions: boolean;
}

const profileActionsButton: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('ellipsis'),
  tooltip: vscode.l10n.t('Profile actions'),
};

export class ContextPickerController {
  constructor(private readonly manager: ContextManager) {}

  async run(): Promise<void> {
    while (true) {
      const selected = await this.pickContext();
      if (!selected) {
        return;
      }
      const { entry } = selected;
      if (entry.entryKind === 'manage') {
        await this.manageProfiles();
        continue;
      }
      if (entry.entryKind === 'unavailable') {
        showWarning(entry.detail ?? vscode.l10n.t('This saved profile is unavailable.'));
        continue;
      }
      if (!entry.profileId) {
        continue;
      }
      if (selected.actions) {
        await this.profileActions(entry.profileId, entry.history);
        continue;
      }
      await new ScopeController(this.manager, 'apply', 'quickInput', false).run(entry.history ?? entry.profileId);
      return;
    }
  }

  private async pickContext(): Promise<PickerResult | undefined> {
    const listing = this.manager.inspectContextChoices();
    const active = await this.manager.getActiveContext();
    const profiles = new Map(
      listing.choices.flatMap((choice) => (choice.context ? [[choice.target.name, choice.context] as const] : [])),
    );
    const connections = presentConnections([...profiles.values()]);
    const history = this.manager.getVerifiedScopeHistory().flatMap((entry): PickerEntry[] => {
      const profile = profiles.get(entry.selection.profileId);
      const connection = connections.get(entry.selection.profileId);
      if (!profile || !connection || profile.apiUrl !== entry.selection.origin) {
        return [];
      }
      const destination = presentDestination(
        connection,
        { tenant: entry.selection.tenant, routeName: entry.routeName },
        entry.selection.namespace,
        this.manager.getOperatingTenantFullName(profile),
      );
      return [
        {
          entryKind: 'history',
          profileId: profile.name,
          history: entry,
          label: destination.label,
          description: isActiveScope(entry, active) ? vscode.l10n.t('Active') : undefined,
          detail: destination.detail,
          keywords: destination.keywords,
          buttons: [profileActionsButton],
        },
      ];
    });
    const entries: PickerEntry[] = [
      { entryKind: 'manage', label: `$(settings-gear) ${vscode.l10n.t('Manage Profiles')}` },
      ...(listing.unreadable
        ? [
            {
              entryKind: 'unavailable' as const,
              label: `$(warning) ${vscode.l10n.t('Saved profile directory unavailable')}`,
              detail: listing.unreadable,
            },
          ]
        : []),
      ...(history.length ? [separator(vscode.l10n.t('Recent Scopes')), ...history] : []),
      ...(listing.choices.length ? [separator(vscode.l10n.t('Saved Connections'))] : []),
      ...listing.choices.map((choice): PickerEntry => {
        if (!choice.context) {
          return {
            entryKind: 'unavailable',
            profileId: choice.target.name,
            label: `$(warning) ${vscode.l10n.t('Unavailable profile')}`,
            keywords: [choice.target.name],
          };
        }
        const profile = choice.context;
        const connection = connections.get(profile.name);
        return {
          entryKind: 'profile',
          profileId: profile.name,
          label: connection?.label ?? vscode.l10n.t('Saved connection'),
          detail: connection?.detail,
          keywords: connection?.keywords,
          buttons: [profileActionsButton],
        };
      }),
    ];
    const activeEntry = history.find((entry) => entry.history && isActiveScope(entry.history, active));
    return pickWithButtons(entries, activeEntry);
  }

  private async manageProfiles(): Promise<void> {
    const picked = await vscode.window.showQuickPick(
      [
        { label: vscode.l10n.t('Import Profile Bundle'), command: 'xcsh.importProfiles' },
        { label: vscode.l10n.t('Export Masked Profile Bundle'), command: 'xcsh.exportProfiles' },
        { label: vscode.l10n.t('Migrate Legacy Profile'), command: 'xcsh.migrateLegacyContext' },
      ],
      { placeHolder: vscode.l10n.t('Manage Profiles'), ignoreFocusOut: true },
    );
    if (picked) {
      await vscode.commands.executeCommand(picked.command);
    }
  }

  private async profileActions(name: string, history?: VerifiedScopeHistoryEntry): Promise<void> {
    const { context, raw } = this.manager.reviewContext(name);
    const active = await this.manager.getActiveContext();
    const choices = [
      { label: vscode.l10n.t('Details'), action: 'details' },
      { label: vscode.l10n.t('Validate'), action: 'validate' },
      { label: vscode.l10n.t('Edit'), action: 'edit' },
      { label: vscode.l10n.t('Delete'), action: 'delete' },
      { label: vscode.l10n.t('Environment'), action: 'environment' },
      { label: vscode.l10n.t('SCIM'), action: 'scim' },
      ...(active?.name === name && (context.delegatedAccess || active.delegatedTenant)
        ? [{ label: vscode.l10n.t('Switch Tenant'), action: 'tenant' }]
        : []),
    ];
    const picked = await vscode.window.showQuickPick(choices, {
      placeHolder: vscode.l10n.t('Profile actions'),
      ignoreFocusOut: true,
    });
    switch (picked?.action) {
      case 'details':
        await showProfileDetails(
          active?.name === name ? active : context,
          history && { tenant: history.selection.tenant, routeName: history.routeName },
          history?.selection.namespace,
        );
        break;
      case 'validate': {
        const valid = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t('Validating profile…'),
          },
          () =>
            history
              ? this.manager.validateSelection(history.selection, history.routeName)
              : this.manager.validateContext(name),
        );
        (valid ? showInfo : showWarning)(
          valid ? vscode.l10n.t('Profile validation succeeded.') : vscode.l10n.t('Profile validation failed.'),
        );
        break;
      }
      case 'edit':
        await new ContextEditController(this.manager).run(name);
        break;
      case 'delete':
        if (active?.name === name) {
          showWarning(vscode.l10n.t('Switch profiles before deleting the active profile.'));
        } else {
          await vscode.commands.executeCommand('xcsh.deleteContext', name, raw);
        }
        break;
      case 'environment':
        await vscode.commands.executeCommand('xcsh.manageContextEnv', name);
        break;
      case 'scim':
        await vscode.commands.executeCommand('xcsh.manageScimCredential', name);
        break;
      case 'tenant':
        await new ScopeController(this.manager, 'apply', 'quickInput', false).run(name);
        break;
      default:
        break;
    }
  }
}

function separator(label: string): PickerEntry {
  return { entryKind: 'separator', label, kind: vscode.QuickPickItemKind.Separator };
}

function pickWithButtons(entries: PickerEntry[], active?: PickerEntry): Promise<PickerResult | undefined> {
  return new Promise((resolve) => {
    const picker = vscode.window.createQuickPick<PickerEntry>();
    let settled = false;
    const subscriptions: vscode.Disposable[] = [];
    const finish = (result?: PickerResult) => {
      if (settled) {
        return;
      }
      settled = true;
      for (const subscription of subscriptions) {
        subscription.dispose();
      }
      picker.dispose();
      resolve(result);
    };
    picker.title = vscode.l10n.t('Apply Context');
    picker.placeholder = vscode.l10n.t('Search tenant, namespace, or saved connection');
    picker.matchOnDescription = true;
    picker.matchOnDetail = true;
    picker.items = entries;
    if (active) {
      picker.activeItems = [active];
    }
    subscriptions.push(
      picker.onDidChangeValue((value) => {
        picker.items = value.trim()
          ? entries
              .filter(
                (entry) =>
                  entry.entryKind === 'separator' ||
                  matchesContextSearch([entry.label, ...(entry.keywords ?? [])], value),
              )
              .map((entry) => ({ ...entry, alwaysShow: true }))
          : entries;
      }),
      picker.onDidAccept(() =>
        finish(picker.selectedItems[0] ? { entry: picker.selectedItems[0], actions: false } : undefined),
      ),
      picker.onDidTriggerItemButton((event) => finish({ entry: event.item, actions: true })),
      picker.onDidHide(() => finish()),
    );
    picker.show();
  });
}
