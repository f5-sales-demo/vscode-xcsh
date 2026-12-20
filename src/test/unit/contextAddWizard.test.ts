// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { DuplicateContextError } from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import { ContextAddController } from '../../commands/contextAddWizard';
import type { ContextManager } from '../../config/contextManager';

let discovery: jest.SpiedFunction<typeof fetch>;

beforeEach(() => {
  discovery = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 403 }));
});

afterEach(() => {
  discovery.mockRestore();
});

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
    getRememberedNamespace: jest.fn(),
    setActiveContext,
    reviewContext: jest.fn().mockReturnValue({ context, raw: 'reviewed' }),
  } as unknown as ContextManager;
  jest
    .mocked(vscode.window.showInputBox)
    .mockResolvedValueOnce(`${context.apiUrl}/web/home`)
    .mockResolvedValueOnce(context.apiToken);
  jest.mocked(vscode.window.showQuickPick).mockImplementationOnce(async (items) => (await items)[0]);
  await expect(new ContextAddController(manager).run()).resolves.toEqual({
    name: context.name,
    applied: true,
  });
  expect(vscode.window.showInputBox).toHaveBeenLastCalledWith(expect.objectContaining({ password: true }));
  expect(addContext).toHaveBeenCalledWith({ ...context, name: '' }, expect.any(AbortSignal));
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

test('validation failure keeps the draft available for retry', async () => {
  const saved = {
    name: 'saved-id',
    apiUrl: 'https://tenant.example.test',
    apiToken: 'fixture-token',
    defaultNamespace: 'default',
  };
  const addContext = jest.fn().mockRejectedValueOnce(new Error('validation failed')).mockResolvedValue(saved.name);
  const manager = {
    addContext,
    getRememberedNamespace: jest.fn(),
    reviewContext: jest.fn().mockReturnValue({ context: saved, raw: 'reviewed' }),
    setActiveContext: jest.fn().mockResolvedValue(false),
  } as unknown as ContextManager;
  jest
    .mocked(vscode.window.showInputBox)
    .mockResolvedValueOnce(saved.apiUrl)
    .mockResolvedValueOnce(saved.apiToken)
    .mockResolvedValueOnce(saved.apiUrl)
    .mockResolvedValueOnce('');
  jest.mocked(vscode.window.showQuickPick).mockImplementation(async (items) => (await items)[0]);
  jest.mocked(vscode.window.showErrorMessage).mockResolvedValueOnce('Return to Draft' as never);
  await expect(new ContextAddController(manager).run()).resolves.toEqual({
    name: saved.name,
    applied: true,
  });
  expect(addContext).toHaveBeenCalledTimes(2);
});

test('duplicate recovery opens the existing verified profile without another save', async () => {
  const existing = {
    name: '00000000-0000-4000-8000-000000000001',
    apiUrl: 'https://tenant.example.test',
    apiToken: 'fixture-token',
    defaultNamespace: 'default',
  };
  const addContext = jest.fn().mockRejectedValue(new DuplicateContextError([existing]));
  const manager = {
    addContext,
    getRememberedNamespace: jest.fn(),
    reviewContext: jest.fn().mockReturnValue({ context: existing, raw: 'reviewed' }),
    setActiveContext: jest.fn().mockResolvedValue(false),
  } as unknown as ContextManager;
  jest
    .mocked(vscode.window.showInputBox)
    .mockResolvedValueOnce(existing.apiUrl)
    .mockResolvedValueOnce(existing.apiToken);
  jest.mocked(vscode.window.showQuickPick).mockImplementation(async (items) => (await items)[0]);
  await expect(new ContextAddController(manager).run()).resolves.toEqual({
    name: existing.name,
    applied: true,
    existing: true,
  });
  expect(addContext).toHaveBeenCalledTimes(1);
});

test('tenant cancellation after save reports saved but not applied', async () => {
  const saved = {
    name: 'saved-id',
    apiUrl: 'https://tenant.example.test',
    apiToken: 'fixture-token',
    defaultNamespace: 'default',
    delegatedAccess: true as const,
  };
  const manager = {
    addContext: jest.fn().mockResolvedValue(saved.name),
    reviewContext: jest.fn().mockReturnValue({ context: saved, raw: 'reviewed' }),
  } as unknown as ContextManager;
  discovery.mockResolvedValueOnce(
    Response.json({ access_config: [{ name: 'managed-id', link: { name: 'managed-route' } }] }),
  );
  jest.mocked(vscode.window.showInputBox).mockResolvedValueOnce(saved.apiUrl).mockResolvedValueOnce(saved.apiToken);
  jest
    .mocked(vscode.window.showQuickPick)
    .mockImplementationOnce(async (items) => (await items)[0])
    .mockResolvedValueOnce(undefined);
  await expect(new ContextAddController(manager).run()).resolves.toEqual({
    name: saved.name,
    applied: false,
  });
});
