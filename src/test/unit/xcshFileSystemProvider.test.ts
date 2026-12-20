// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import type * as vscode from 'vscode';
import type { ContextManager } from '../../config/contextManager';
import { XCSHFileSystemProvider } from '../../providers/xcshFileSystemProvider';

test('virtual document stat and read start from the same remote snapshot', async () => {
  const scope = { name: 'profile', apiUrl: 'https://fixture.example.test', defaultNamespace: 'apps' };
  const getWithOptions = jest.fn().mockResolvedValue({ metadata: { name: 'target', namespace: 'apps' }, spec: {} });
  const manager = {
    getActiveContext: jest.fn().mockResolvedValue(scope),
    getClient: jest.fn().mockResolvedValue({ getWithOptions }),
    assertActiveContext: jest.fn(),
  } as unknown as ContextManager;
  const provider = new XCSHFileSystemProvider(manager);
  const uri = {
    authority: 'profile',
    path: '/apps/healthcheck/target.json',
    toString: () => 'xcsh://profile/apps/healthcheck/target.json',
  } as vscode.Uri;

  const [initial, content] = await Promise.all([provider.stat(uri), provider.readFile(uri)]);

  expect(initial.size).toBe(content.length);
  expect(initial.size).toBeGreaterThan(0);
  await expect(provider.stat(uri)).resolves.toEqual(initial);
  expect(getWithOptions).toHaveBeenCalledTimes(1);
});
