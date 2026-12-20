// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { ContextBundleController } from '../../commands/contextBundles';
import type { ContextManager } from '../../config/contextManager';

test('stale import approval writes nothing and the review is credential-free', async () => {
  const uri = vscode.Uri.file('/tmp/profiles.json');
  const bundle = {
    version: 2,
    tokensMasked: false,
    contexts: [
      {
        id: '00000000-0000-4000-8000-000000000001',
        kind: 'connection',
        version: 4,
        apiUrl: 'https://tenant.example.test',
        apiToken: 'private-import-token',
      },
    ],
  };
  const imported = bundle.contexts[0];
  if (!imported) {
    throw new Error('Expected import fixture');
  }
  const preview = {
    additions: [
      {
        id: imported.id,
        selector: `tenant@${imported.id}`,
        apiUrl: imported.apiUrl,
      },
    ],
    replacements: [],
    skips: [],
  };
  const prepared = { preview, commit: jest.fn() };
  const commitProfileImport = jest.fn().mockRejectedValue(new Error('Saved profiles changed after review.'));
  const manager = {
    prepareProfileImport: jest.fn().mockReturnValue(prepared),
    commitProfileImport,
  } as unknown as ContextManager;
  jest.mocked(vscode.window.showOpenDialog).mockResolvedValueOnce([uri]);
  jest.spyOn(vscode.workspace.fs, 'readFile').mockResolvedValueOnce(new TextEncoder().encode(JSON.stringify(bundle)));
  jest.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce('Import Profiles' as never);

  await expect(new ContextBundleController(manager).importBundle()).rejects.toThrow('changed after review');

  expect(commitProfileImport).toHaveBeenCalledWith(prepared);
  expect(JSON.stringify(jest.mocked(vscode.window.showWarningMessage).mock.calls.at(-1))).not.toContain(
    imported.apiToken,
  );
});

test('export always requests and writes a masked bundle', async () => {
  const uri = vscode.Uri.file('/tmp/profiles-masked.json');
  const bundle = {
    version: 2,
    exportedAt: '2026-12-20T00:00:00.000Z',
    tokensMasked: true,
    contexts: [{ id: '00000000-0000-4000-8000-000000000001', apiToken: '••••' }],
  };
  const exportMaskedProfiles = jest.fn().mockResolvedValue(bundle);
  const manager = { exportMaskedProfiles } as unknown as ContextManager;
  jest.mocked(vscode.window.showSaveDialog).mockResolvedValueOnce(uri);
  const writeFile = jest.spyOn(vscode.workspace.fs, 'writeFile');

  await new ContextBundleController(manager).exportBundle();

  expect(exportMaskedProfiles).toHaveBeenCalledWith();
  const written = writeFile.mock.calls.at(-1)?.[1];
  if (!written) {
    throw new Error('Expected masked export bytes');
  }
  expect(new TextDecoder().decode(written)).toContain('"tokensMasked": true');
  expect(new TextDecoder().decode(written)).not.toContain('private');
});
