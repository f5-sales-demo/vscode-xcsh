// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import {
  contextSelector,
  DuplicateContextError,
  normalizeXcshApiUrlInput,
  normalizeXcshCredentialInput,
  savedContextOrigin,
  XCSH_API_TOKEN,
} from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import { type ContextManager, MissingScopeNamespaceError } from '../config/contextManager';
import type { XCSHContext } from '../config/contextTypes';
import { ContextActivationController } from './contextActivation';

export interface ContextAddResult {
  name: string;
  applied: boolean;
  existing?: boolean;
}

export interface ProfileDraft {
  apiUrl: string;
  apiToken: string;
}

/** One draft collector shared by Add and Edit. The draft survives every Back and retry path. */
export async function collectProfileDraft(initial?: ProfileDraft): Promise<ProfileDraft | undefined> {
  const draft: ProfileDraft = { apiUrl: initial?.apiUrl ?? '', apiToken: initial?.apiToken ?? '' };
  while (true) {
    const rawUrl = await vscode.window.showInputBox({
      title: initial ? vscode.l10n.t('Edit Profile') : vscode.l10n.t('Create Profile'),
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
      title: initial ? vscode.l10n.t('Edit Profile') : vscode.l10n.t('Create Profile'),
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

export class ContextAddController {
  constructor(private readonly manager: ContextManager) {}

  async run(): Promise<ContextAddResult | undefined> {
    let initial: ProfileDraft | undefined;
    while (true) {
      const draft = await collectProfileDraft(initial);
      if (!draft) {
        return undefined;
      }
      initial = draft;
      try {
        const name = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t('Verifying and saving the connection…'),
            cancellable: true,
          },
          (_progress, cancellation) => {
            const controller = new AbortController();
            cancellation.onCancellationRequested(() => controller.abort());
            const profile: XCSHContext = { name: '', ...draft, defaultNamespace: 'default' };
            return this.manager.addContext(profile, controller.signal);
          },
        );
        return this.applySaved(name);
      } catch (error) {
        if (error instanceof DuplicateContextError) {
          const open = vscode.l10n.t('Open Existing Profile');
          const selected = await vscode.window.showQuickPick(
            [
              ...error.profiles.map((profile) => ({
                label: open,
                description: contextSelector(profile),
                name: profile.name,
              })),
              { label: vscode.l10n.t('Return to Draft'), name: undefined },
            ],
            {
              placeHolder: vscode.l10n.t('These credentials are already saved.'),
              ignoreFocusOut: true,
            },
          );
          if (selected?.label === open && selected.name) {
            return this.applySaved(selected.name, true);
          }
          if (selected) {
            continue;
          }
          return undefined;
        }
        if (!(await retryDraftAfterFailure(error instanceof Error ? error.message : vscode.l10n.t('Save failed.')))) {
          return undefined;
        }
      }
    }
  }

  private async applySaved(name: string, existing = false): Promise<ContextAddResult> {
    try {
      const applied = await new ContextActivationController(this.manager).run(name);
      return { name, applied, ...(existing ? { existing: true } : {}) };
    } catch (error) {
      if (error instanceof MissingScopeNamespaceError) {
        void vscode.window.showWarningMessage(vscode.l10n.t('Select a namespace for the new connection in Resources.'));
        await vscode.commands.executeCommand('xcsh.openResources');
      } else {
        await vscode.window.showWarningMessage(
          vscode.l10n.t('Profile {0} was saved, but the workspace scope was not applied.', name),
        );
      }
      return { name, applied: false, ...(existing ? { existing: true } : {}) };
    }
  }
}

function origin(value: string): string | undefined {
  const url = normalizeXcshApiUrlInput(value);
  return url ? savedContextOrigin(url) : undefined;
}
