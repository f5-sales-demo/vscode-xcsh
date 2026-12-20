// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import type { ContextManager } from '../config/contextManager';
import { showInfo } from '../utils/errors';

const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;

export class ContextBundleController {
  constructor(private readonly manager: ContextManager) {}

  async importBundle(): Promise<void> {
    const selected = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { JSON: ['json'] },
      openLabel: vscode.l10n.t('Review Profile Bundle'),
    });
    const uri = selected?.[0];
    if (!uri) {
      return;
    }
    const bytes = await vscode.workspace.fs.readFile(uri);
    if (bytes.byteLength > MAX_BUNDLE_BYTES) {
      throw new Error(vscode.l10n.t('The profile bundle is too large to review safely.'));
    }
    let bundle: unknown;
    try {
      bundle = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Error(vscode.l10n.t('The selected file is not a valid profile bundle.'));
    }
    const prepared = this.manager.prepareProfileImport(bundle);
    const preview = prepared.preview;
    const rows = [
      ...preview.additions.map((entry) => `+ ${entry.selector} · ${entry.apiUrl}`),
      ...preview.replacements.map((entry) => `~ ${entry.selector} · ${entry.apiUrl}`),
      ...preview.skips.map((entry) => `= ${entry.selector} · ${entry.apiUrl}`),
    ];
    const approve = vscode.l10n.t('Import Profiles');
    const selectedAction = await vscode.window.showWarningMessage(
      vscode.l10n.t(
        'Review profile import: {0} addition(s), {1} replacement(s), {2} unchanged.',
        preview.additions.length,
        preview.replacements.length,
        preview.skips.length,
      ),
      { modal: true, detail: rows.join('\n') || vscode.l10n.t('The bundle contains no profiles.') },
      approve,
    );
    if (selectedAction !== approve) {
      return;
    }
    const result = await this.manager.commitProfileImport(prepared);
    showInfo(
      vscode.l10n.t(
        'Imported {0}, replaced {1}, skipped {2} profile(s).',
        result.imported.length,
        result.overwritten.length,
        result.skipped.length,
      ),
    );
  }

  async exportBundle(): Promise<void> {
    const bundle = await this.manager.exportMaskedProfiles();
    const uri = await vscode.window.showSaveDialog({
      filters: { JSON: ['json'] },
      saveLabel: vscode.l10n.t('Export Masked Bundle'),
      defaultUri: vscode.Uri.file('xcsh-profiles-masked.json'),
    });
    if (!uri) {
      return;
    }
    if (!bundle.tokensMasked) {
      throw new Error(vscode.l10n.t('Refusing to export an unmasked profile bundle.'));
    }
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(`${JSON.stringify(bundle, null, 2)}\n`));
    showInfo(vscode.l10n.t('Exported {0} masked profile(s).', bundle.contexts.length));
  }
}
