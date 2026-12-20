// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import {
  contextSelector,
  normalizeXcshApiUrlInput,
  normalizeXcshCredentialInput,
  savedContextOrigin,
  XCSH_API_TOKEN,
} from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import type { ContextManager } from '../config/contextManager';
import type { ContextTreeItem } from '../tree/contextProvider';
import { showInfo } from '../utils/errors';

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
    const url = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('Operating tenant HTTPS URL'),
      value: context.apiUrl,
      ignoreFocusOut: true,
      validateInput: (value) => {
        const normalized = normalizeXcshApiUrlInput(value);
        return normalized && savedContextOrigin(normalized) ? undefined : vscode.l10n.t('Enter an HTTPS tenant URL.');
      },
    });
    const normalized = url && normalizeXcshApiUrlInput(url);
    const apiUrl = normalized && savedContextOrigin(normalized);
    if (!apiUrl) {
      return false;
    }
    const rawToken = await vscode.window.showInputBox({
      prompt:
        apiUrl === context.apiUrl
          ? vscode.l10n.t('API token. Leave empty to keep the current token.')
          : vscode.l10n.t('New API token for the new tenant URL'),
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) =>
        (!value && apiUrl === context.apiUrl) || normalizeXcshCredentialInput(value, XCSH_API_TOKEN)
          ? undefined
          : vscode.l10n.t('Enter an API token.'),
    });
    if (rawToken === undefined) {
      return false;
    }
    const apiToken = rawToken ? normalizeXcshCredentialInput(rawToken, XCSH_API_TOKEN) : context.apiToken;
    if (!apiToken) {
      return false;
    }
    const profileId = name;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Saving the connection…') },
      () => this.manager.updateContext(profileId, { apiUrl, apiToken }, raw),
    );
    showInfo(vscode.l10n.t('Saved {0}', contextSelector({ name, apiUrl })));
    return true;
  }
}
