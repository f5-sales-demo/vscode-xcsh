// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import {
  normalizeXcshApiUrlInput,
  normalizeXcshCredentialInput,
  savedContextOrigin,
  XCSH_API_TOKEN,
} from '@f5-sales-demo/xcsh-f5-core/login';
import * as vscode from 'vscode';

export interface ProfileDraft {
  apiUrl: string;
  apiToken: string;
}

/** Collect an edited connection. The draft survives every Back and retry path. */
export async function collectProfileDraft(initial?: ProfileDraft): Promise<ProfileDraft | undefined> {
  const draft: ProfileDraft = { apiUrl: initial?.apiUrl ?? '', apiToken: initial?.apiToken ?? '' };
  while (true) {
    const rawUrl = await vscode.window.showInputBox({
      title: initial ? vscode.l10n.t('Edit F5 Login Profile') : vscode.l10n.t('Create F5 Login Profile'),
      prompt: vscode.l10n.t('Operating tenant HTTPS URL'),
      value: draft.apiUrl,
      ignoreFocusOut: true,
      validateInput: (value) => (origin(value) ? undefined : vscode.l10n.t('Enter an HTTPS tenant URL.')),
    });
    const apiUrl = rawUrl && origin(rawUrl);
    if (!apiUrl) {
      return undefined;
    }
    draft.apiUrl = apiUrl;

    const sameOrigin = initial?.apiUrl === apiUrl;
    const rawToken = await vscode.window.showInputBox({
      title: initial ? vscode.l10n.t('Edit F5 Login Profile') : vscode.l10n.t('Create F5 Login Profile'),
      prompt:
        initial && sameOrigin
          ? vscode.l10n.t('API token. Leave empty to keep the current token.')
          : vscode.l10n.t('API token'),
      password: true,
      value: initial && sameOrigin ? '' : draft.apiToken,
      ignoreFocusOut: true,
      validateInput: (value) =>
        (initial && sameOrigin && !value) || normalizeXcshCredentialInput(value, XCSH_API_TOKEN)
          ? undefined
          : vscode.l10n.t('Enter an API token.'),
    });
    if (rawToken === undefined) {
      const back = vscode.l10n.t('Back');
      if (
        (
          await vscode.window.showQuickPick([{ label: back }, { label: vscode.l10n.t('Cancel') }], {
            placeHolder: vscode.l10n.t('Keep this draft?'),
          })
        )?.label === back
      ) {
        continue;
      }
      return undefined;
    }
    const apiToken = rawToken
      ? normalizeXcshCredentialInput(rawToken, XCSH_API_TOKEN)
      : sameOrigin
        ? initial?.apiToken
        : undefined;
    if (!apiToken) {
      continue;
    }
    draft.apiToken = apiToken;

    const save = vscode.l10n.t('Verify and Save');
    const back = vscode.l10n.t('Back');
    const review = await vscode.window.showQuickPick(
      [
        { label: save, description: draft.apiUrl, detail: vscode.l10n.t('API token: Configured') },
        { label: back },
        { label: vscode.l10n.t('Cancel') },
      ],
      { placeHolder: vscode.l10n.t('Review the profile draft'), ignoreFocusOut: true },
    );
    if (review?.label === back) {
      continue;
    }
    return review?.label === save ? draft : undefined;
  }
}

export async function retryDraftAfterFailure(message: string): Promise<boolean> {
  const retry = vscode.l10n.t('Return to Draft');
  return (await vscode.window.showErrorMessage(message, retry, vscode.l10n.t('Cancel'))) === retry;
}

function origin(value: string): string | undefined {
  const url = normalizeXcshApiUrlInput(value);
  return url ? savedContextOrigin(url) : undefined;
}
