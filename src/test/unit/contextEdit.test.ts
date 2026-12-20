// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { ContextEditController } from '../../commands/contextEdit';
import type { ContextManager } from '../../config/contextManager';

const profile = {
  name: 'saved-id',
  apiUrl: 'https://tenant.example.test',
  apiToken: 'saved-token',
  defaultNamespace: 'default',
};

function fixture() {
  const updateContext = jest.fn().mockResolvedValue(undefined);
  const manager = {
    reviewContext: jest.fn().mockReturnValue({ context: profile, raw: 'reviewed' }),
    updateContext,
  } as unknown as ContextManager;
  return { updateContext, edit: new ContextEditController(manager) };
}

test('passes the edited origin, masked replacement token and reviewed revision', async () => {
  const { updateContext, edit } = fixture();
  jest
    .mocked(vscode.window.showInputBox)
    .mockResolvedValueOnce('https://new.example.test')
    .mockResolvedValueOnce('new-token');
  jest.mocked(vscode.window.showQuickPick).mockImplementationOnce(async (items) => (await items)[0]);
  await expect(edit.run(profile.name)).resolves.toBe(true);
  expect(vscode.window.showInputBox).toHaveBeenLastCalledWith(expect.objectContaining({ password: true }));
  expect(updateContext).toHaveBeenCalledWith(
    profile.name,
    { apiUrl: 'https://new.example.test', apiToken: 'new-token' },
    'reviewed',
    expect.any(AbortSignal),
  );
});

test('retains the token at the same origin when the masked prompt is blank', async () => {
  const { updateContext, edit } = fixture();
  jest.mocked(vscode.window.showInputBox).mockResolvedValueOnce(profile.apiUrl).mockResolvedValueOnce('');
  jest.mocked(vscode.window.showQuickPick).mockImplementationOnce(async (items) => (await items)[0]);
  await expect(edit.run(profile.name)).resolves.toBe(true);
  expect(updateContext).toHaveBeenCalledWith(
    profile.name,
    { apiUrl: profile.apiUrl, apiToken: profile.apiToken },
    'reviewed',
    expect.any(AbortSignal),
  );
});
