// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import {
  normalizeXcshApiUrlInput,
  normalizeXcshCredentialInput,
  savedContextOrigin,
  XCSH_API_TOKEN,
} from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import type { ContextManager } from '../config/contextManager';
import { ContextActivationController } from './contextActivation';

export class ContextAddController {
  constructor(private readonly manager: ContextManager) {}

  async run(): Promise<string | undefined> {
    const rawUrl = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('Operating tenant HTTPS URL'),
      ignoreFocusOut: true,
      validateInput: (value) => (origin(value) ? undefined : vscode.l10n.t('Enter an HTTPS tenant URL.')),
    });
    const apiUrl = rawUrl && origin(rawUrl);
    if (!apiUrl) {
      return undefined;
    }
    const rawToken = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('API token'),
      password: true,
      ignoreFocusOut: true,
    });
    const apiToken = rawToken && normalizeXcshCredentialInput(rawToken, XCSH_API_TOKEN);
    if (!apiToken) {
      return undefined;
    }
    const name = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Verifying the connection…') },
      () => this.manager.addContext({ name: '', apiUrl, apiToken, defaultNamespace: 'default' }),
    );
    await new ContextActivationController(this.manager).run(name);
    return name;
  }
}

function origin(value: string): string | undefined {
  const url = normalizeXcshApiUrlInput(value);
  return url ? savedContextOrigin(url) : undefined;
}
