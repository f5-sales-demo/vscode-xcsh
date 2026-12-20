// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { contextProfileScope, contextSelector, type SavedSelection } from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import type { ContextManager, VerifiedScopeHistoryEntry } from '../config/contextManager';
import type { XCSHContext } from '../config/contextTypes';
import { showInfo, showWarning } from '../utils/errors';
import { ContextActivationController } from './contextActivation';
import { ContextAddController } from './contextAddWizard';
import { ContextEditController } from './contextEdit';

type PickerKind = 'profile' | 'history' | 'unavailable' | 'create' | 'manage';
interface PickerEntry extends vscode.QuickPickItem {
  entryKind: PickerKind;
  profileId?: string;
  history?: VerifiedScopeHistoryEntry;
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
      if (entry.entryKind === 'create') {
        await this.createProfile();
        return;
      }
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
      if (entry.entryKind === 'history' && entry.history) {
        await this.applyHistory(entry.history);
      } else {
        await new ContextActivationController(this.manager).run(entry.profileId, true);
      }
      return;
    }
  }

  private async pickContext(): Promise<PickerResult | undefined> {
    const listing = this.manager.inspectContextChoices();
    const active = await this.manager.getActiveContext();
    const profiles = new Map(
      listing.choices.flatMap((choice) => (choice.context ? [[choice.target.name, choice.context] as const] : [])),
    );
    const history = this.manager.getVerifiedScopeHistory().flatMap((entry): PickerEntry[] => {
      const profile = profiles.get(entry.selection.profileId);
      if (!profile || profile.apiUrl !== entry.selection.origin) {
        return [];
      }
      const tenant =
        entry.selection.tenant.kind === 'managed'
          ? (entry.routeName ?? entry.selection.tenant.tenantId)
          : vscode.l10n.t('Operating tenant');
      return [
        {
          entryKind: 'history',
          profileId: profile.name,
          history: entry,
          label: `$(history) ${contextProfileScope(profile)} → ${tenant}`,
          description: profile.apiUrl,
          detail: vscode.l10n.t('Verified workspace scope · namespace {0}', entry.selection.namespace),
          buttons: [profileActionsButton],
        },
      ];
    });
    const entries: PickerEntry[] = [
      { entryKind: 'create', label: `$(add) ${vscode.l10n.t('Create Profile')}` },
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
      ...history,
      ...listing.choices.map((choice): PickerEntry => {
        if (!choice.context) {
          return {
            entryKind: 'unavailable',
            profileId: choice.target.name,
            label: `$(warning) ${choice.target.name}`,
            description: vscode.l10n.t('Unavailable profile'),
            detail: [choice.error, choice.file].filter(Boolean).join(' · '),
          };
        }
        const profile = choice.context;
        const activeProfile = active?.name === profile.name;
        return {
          entryKind: 'profile',
          profileId: profile.name,
          label: `${activeProfile ? '$(check) ' : ''}${contextSelector(profile)}`,
          description: profile.apiUrl,
          detail: [
            profile.name,
            profile.delegatedTenant?.routeName,
            choice.duplicates?.length
              ? vscode.l10n.t('Duplicate credentials: {0}', choice.duplicates.join(', '))
              : undefined,
          ]
            .filter(Boolean)
            .join(' · '),
          buttons: [profileActionsButton],
        };
      }),
    ];
    const activeEntry = entries.find(
      (entry) =>
        entry.profileId === active?.name &&
        (entry.entryKind === 'profile' ||
          (entry.history && sameTenant(entry.history.selection, active?.delegatedTenant?.tenantId))),
    );
    return pickWithButtons(entries, activeEntry);
  }

  private async createProfile(): Promise<void> {
    const result = await new ContextAddController(this.manager).run();
    if (!result) {
      return;
    }
    if (result.existing) {
      showInfo(vscode.l10n.t('Opened existing profile {0}.', result.name));
    } else if (result.applied) {
      showInfo(vscode.l10n.t('Profile {0} was saved and applied.', result.name));
    } else {
      showInfo(vscode.l10n.t('Profile {0} was saved but not applied.', result.name));
    }
  }

  private async applyHistory(history: VerifiedScopeHistoryEntry): Promise<void> {
    const { context, raw } = this.manager.reviewContext(history.selection.profileId);
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: vscode.l10n.t('Verifying the selected tenant…'),
        cancellable: true,
      },
      (_progress, cancellation) => {
        const controller = new AbortController();
        cancellation.onCancellationRequested(() => controller.abort());
        return this.manager.setActiveContext(
          context.name,
          history.selection.tenant,
          history.routeName,
          history.selection.namespace,
          raw,
          controller.signal,
        );
      },
    );
  }

  private async manageProfiles(): Promise<void> {
    const picked = await vscode.window.showQuickPick(
      [
        { label: vscode.l10n.t('Create Profile'), command: 'xcsh.addContext' },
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
      placeHolder: contextSelector(context),
      ignoreFocusOut: true,
    });
    switch (picked?.action) {
      case 'details':
        await this.showDetails(active?.name === name ? active : context);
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
        await new ContextActivationController(this.manager).run(name, true);
        break;
      default:
        break;
    }
  }

  private async showDetails(profile: XCSHContext): Promise<void> {
    const selector = contextSelector(profile);
    const copy = vscode.l10n.t('Copy Selector');
    const selected = await vscode.window.showInformationMessage(
      selector,
      {
        modal: true,
        detail: [
          `${vscode.l10n.t('Profile ID')}: ${profile.name}`,
          `${vscode.l10n.t('Endpoint')}: ${profile.apiUrl}`,
          `${vscode.l10n.t('Namespace name')}: ${profile.defaultNamespace}`,
          ...(profile.delegatedTenant
            ? [
                `${vscode.l10n.t('Managed tenant')}: ${profile.delegatedTenant.routeName}`,
                `${vscode.l10n.t('Tenant ID')}: ${profile.delegatedTenant.tenantId}`,
              ]
            : []),
          `${vscode.l10n.t('API token')}: ${vscode.l10n.t('Configured')}`,
        ].join('\n'),
      },
      copy,
    );
    if (selected === copy) {
      await vscode.env.clipboard.writeText(selector);
      showInfo(vscode.l10n.t('Copied profile selector.'));
    }
  }
}

function sameTenant(selection: SavedSelection, tenantId?: string): boolean {
  return selection.tenant.kind === 'managed' ? selection.tenant.tenantId === tenantId : tenantId === undefined;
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
    picker.title = vscode.l10n.t('F5 XC Profiles');
    picker.placeholder = vscode.l10n.t('Search tenant, endpoint, selector, or profile UUID');
    picker.matchOnDescription = true;
    picker.matchOnDetail = true;
    picker.items = entries;
    if (active) {
      picker.activeItems = [active];
    }
    subscriptions.push(
      picker.onDidAccept(() =>
        finish(picker.selectedItems[0] ? { entry: picker.selectedItems[0], actions: false } : undefined),
      ),
      picker.onDidTriggerItemButton((event) => finish({ entry: event.item, actions: true })),
      picker.onDidHide(() => finish()),
    );
    picker.show();
  });
}
