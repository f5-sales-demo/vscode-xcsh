// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { contextSelector } from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import type { ContextManager } from '../config/contextManager';
import type { ContextTreeItem } from '../tree/contextProvider';
import { showInfo } from '../utils/errors';
import { collectProfileDraft, type ProfileDraft, retryDraftAfterFailure } from './contextAddWizard';

export type ContextEditTarget = ContextTreeItem | string | undefined;

export class ContextEditController {
  constructor(private readonly manager: ContextManager) {}

  async run(target?: ContextEditTarget): Promise<boolean> {
    let name = typeof target === 'string' ? target : target?.getContext().name;
    if (!name) {
      const profiles = await this.manager.getContexts();
      const picked = await vscode.window.showQuickPick(
        profiles.map((profile) => ({
          label: contextSelector(profile),
          name: profile.name,
          description: profile.apiUrl,
        })),
        { placeHolder: vscode.l10n.t('Select the profile to edit'), ignoreFocusOut: true },
      );
      name = picked?.name;
    }
    if (!name) {
      return false;
    }
    const { context, raw } = this.manager.reviewContext(name);
    const profileId = name;
    let initial: ProfileDraft = { apiUrl: context.apiUrl, apiToken: context.apiToken };
    while (true) {
      const draft = await collectProfileDraft(initial);
      if (!draft) {
        return false;
      }
      initial = draft;
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t('Verifying and saving the connection…'),
            cancellable: true,
          },
          (_progress, cancellation) => {
            const controller = new AbortController();
            cancellation.onCancellationRequested(() => controller.abort());
            return this.manager.updateContext(profileId, draft, raw, controller.signal);
          },
        );
        showInfo(vscode.l10n.t('Saved {0}', contextSelector({ name, apiUrl: draft.apiUrl })));
        return true;
      } catch (error) {
        if (!(await retryDraftAfterFailure(error instanceof Error ? error.message : vscode.l10n.t('Save failed.')))) {
          return false;
        }
      }
    }
  }
}
