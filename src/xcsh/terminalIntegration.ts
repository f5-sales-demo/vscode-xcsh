// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import type { ContextManagerInterface } from '../config/contextTypes';
import { getLogger } from '../utils/logger';
import {
  contextLaunchEnvironment,
  offerContextHandoffUpgrade,
  supportsContextHandoff,
  verifiedLaunchHandoff,
} from './contextHandoff';
import { findXcshBinary } from './processManager';

const BREW_INSTALL_CMD = 'brew install f5-sales-demo/tap/xcsh';

async function showXcshNotFoundPrompt(): Promise<void> {
  const action = await vscode.window.showErrorMessage(
    vscode.l10n.t('xcsh binary not found. Install via Homebrew: `{0}`', BREW_INSTALL_CMD),
    vscode.l10n.t('Copy Install Command'),
    vscode.l10n.t('Open Settings'),
  );

  if (action === vscode.l10n.t('Copy Install Command')) {
    await vscode.env.clipboard.writeText(BREW_INSTALL_CMD);
    void vscode.window.showInformationMessage(
      vscode.l10n.t('Install command copied to clipboard. Paste it in your terminal.'),
    );
  } else if (action === vscode.l10n.t('Open Settings')) {
    void vscode.commands.executeCommand('workbench.action.openSettings', 'xcsh.xcsh.path');
  }
}

export function registerTerminalIntegration(
  extensionContext: vscode.ExtensionContext,
  manager: ContextManagerInterface,
): void {
  const logger = getLogger();
  const resolveOptions = async (): Promise<vscode.TerminalOptions | undefined> => {
    const userPath = vscode.workspace.getConfiguration('xcsh').get<string>('xcsh.path');
    const binary = findXcshBinary(userPath);
    if (!binary) {
      void showXcshNotFoundPrompt();
      return undefined;
    }
    if (!(await supportsContextHandoff(binary))) {
      void offerContextHandoffUpgrade();
      return undefined;
    }
    const launch = await verifiedLaunchHandoff(manager);
    if (!launch) {
      return undefined;
    }
    return {
      name: 'xcsh',
      shellPath: binary,
      env: contextLaunchEnvironment(launch.handoff),
      cwd: vscode.workspace.workspaceFolders?.[0]?.uri,
      iconPath: new vscode.ThemeIcon('terminal'),
    };
  };
  extensionContext.subscriptions.push(
    vscode.window.registerTerminalProfileProvider('xcsh.xcsh.terminal', {
      async provideTerminalProfile() {
        const options = await resolveOptions();
        return options && new vscode.TerminalProfile(options);
      },
    }),
    vscode.commands.registerCommand('xcsh.xcsh.openTerminal', async () => {
      const options = await resolveOptions();
      if (options) {
        vscode.window.createTerminal(options).show();
        logger.info('integration.activation.completed');
      }
    }),
  );
}
