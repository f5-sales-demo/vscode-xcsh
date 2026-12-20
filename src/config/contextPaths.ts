// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as path from 'node:path';
import { getXCSHConfigDir } from '@f5-sales-demo/xcsh-f5-core/contexts';

export const FILE_MODE = 0o600;
export const DIR_MODE = 0o700;

export function getConfigDir(): string {
  return getXCSHConfigDir();
}

export function getContextsDir(): string {
  return path.join(getConfigDir(), 'contexts');
}

export function getContextPath(name: string): string {
  return path.join(getContextsDir(), `${name}.json`);
}

export function getActiveContextPath(): string {
  return path.join(getConfigDir(), 'active_context');
}

export function getLocalContextsDir(workspaceFolder: string): string {
  return path.join(workspaceFolder, '.xcsh', 'contexts');
}

export function getLocalActiveContextPath(workspaceFolder: string): string {
  return path.join(getLocalContextsDir(workspaceFolder), 'active_context');
}

export function getLocalContextPath(name: string, workspaceFolder: string): string {
  return path.join(getLocalContextsDir(workspaceFolder), `${name}.json`);
}
