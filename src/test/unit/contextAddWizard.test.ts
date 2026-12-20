// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { ContextAddController } from '../../commands/contextAddWizard';
import type { ContextManager } from '../../config/contextManager';

test('normalizes the tenant URL, masks the credential prompt and activates the returned UUID', async () => {
  const context = {
    name: 'saved-id',
    apiUrl: 'https://tenant.example.test',
    apiToken: 'fixture-token',
    defaultNamespace: 'default',
  };
  const addContext = jest.fn().mockResolvedValue(context.name);
  const setActiveContext = jest.fn().mockResolvedValue(undefined);
  const manager = {
    addContext,
    setActiveContext,
    reviewContext: jest.fn().mockReturnValue({ context, raw: 'reviewed' }),
  } as unknown as ContextManager;
  jest
    .mocked(vscode.window.showInputBox)
    .mockResolvedValueOnce(`${context.apiUrl}/web/home`)
    .mockResolvedValueOnce(context.apiToken);
  await expect(new ContextAddController(manager).run()).resolves.toBe(context.name);
  expect(vscode.window.showInputBox).toHaveBeenLastCalledWith(expect.objectContaining({ password: true }));
  expect(addContext).toHaveBeenCalledWith({ ...context, name: '' });
  expect(setActiveContext).toHaveBeenCalledTimes(1);
});

test('cancellation leaves the profile store untouched', async () => {
  const addContext = jest.fn();
  const manager = { addContext } as unknown as ContextManager;
  jest
    .mocked(vscode.window.showInputBox)
    .mockResolvedValueOnce('https://tenant.example.test')
    .mockResolvedValueOnce(undefined);
  await expect(new ContextAddController(manager).run()).resolves.toBeUndefined();
  expect(addContext).not.toHaveBeenCalled();
});
