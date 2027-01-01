// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  isF5ContextEnvKey,
  LOGIN_HANDOFF_ENV,
  LOGIN_HANDOFF_VERSION,
  type LoginHandoff,
  serializeLoginHandoff,
  XCSH_NAMESPACE,
} from '@f5-sales-demo/xcsh-f5-core/login';
import * as vscode from 'vscode';
import type { ContextManagerInterface } from '../config/contextTypes';

const run = promisify(execFile);
export const UPGRADE_XCSH = 'brew upgrade f5-sales-demo/tap/xcsh';

export async function supportsLoginHandoff(binary: string): Promise<boolean> {
  try {
    const { stdout } = await run(binary, ['f5-core', 'capabilities', '--json'], {
      timeout: 5000,
      maxBuffer: 4096,
      windowsHide: true,
    });
    const reply = JSON.parse(stdout) as { editorLoginVersion?: number };
    return reply.editorLoginVersion === LOGIN_HANDOFF_VERSION;
  } catch {
    return false;
  }
}

export function contextLaunchEnvironment(
  handoff: LoginHandoff & { inheritedNamespace?: string } = { selection: null, suppressInherited: false },
): Record<string, string | null> {
  const env: Record<string, string | null> = {};
  if (handoff.suppressInherited) {
    for (const key of Object.keys(process.env).filter(isF5ContextEnvKey)) {
      env[key] = null;
    }
  } else if (handoff.inheritedNamespace) {
    env[XCSH_NAMESPACE] = handoff.inheritedNamespace;
  }
  env[LOGIN_HANDOFF_ENV] = serializeLoginHandoff(handoff);
  return env;
}

export async function verifiedLaunchHandoff(manager: ContextManagerInterface) {
  try {
    return { handoff: await (manager.getLaunchHandoff?.() ?? manager.getHandoff?.()) };
  } catch {
    void vscode.window.showWarningMessage(
      vscode.l10n.t('xcsh could not verify the editor scope for this launch. Refresh the scope and try again.'),
    );
    return undefined;
  }
}

export async function offerLoginHandoffUpgrade(): Promise<void> {
  const upgrade = vscode.l10n.t('Copy Upgrade Command');
  if (
    (await vscode.window.showWarningMessage(
      vscode.l10n.t('Upgrade xcsh to use the editor’s verified F5 login in chat or the terminal.'),
      upgrade,
    )) === upgrade
  ) {
    await vscode.env.clipboard.writeText(UPGRADE_XCSH);
  }
}
