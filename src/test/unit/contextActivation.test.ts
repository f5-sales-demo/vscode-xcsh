// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { ContextActivationController } from '../../commands/contextActivation';
import type { ContextManager } from '../../config/contextManager';

const context = {
  name: 'candidate',
  apiUrl: 'https://tenant.example.test',
  apiToken: 'token',
  defaultNamespace: 'default',
};

test('activates the reviewed operating profile revision', async () => {
  const setActiveContext = jest.fn().mockResolvedValue(undefined);
  const manager = {
    reviewContext: jest.fn().mockReturnValue({ context, raw: 'reviewed' }),
    setActiveContext,
  } as unknown as ContextManager;
  await expect(new ContextActivationController(manager).run('candidate')).resolves.toBe(true);
  expect(setActiveContext).toHaveBeenCalledWith('candidate', { kind: 'operating' }, undefined, 'default', 'reviewed');
});

test('binds managed activation to both the reviewed route and immutable tenant ID', async () => {
  const setActiveContext = jest.fn().mockResolvedValue(undefined);
  const manager = {
    reviewContext: jest.fn().mockReturnValue({ context: { ...context, delegatedAccess: true }, raw: 'reviewed' }),
    setActiveContext,
  } as unknown as ContextManager;
  const fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ access_config: [{ name: 'immutable-id', link: { name: 'managed-route' } }] }));
  const pick = jest.mocked(vscode.window.showQuickPick);
  pick.mockImplementationOnce(async (items) => {
    const choices = await items;
    return Array.isArray(choices) ? (choices[1] as never) : undefined;
  });
  try {
    await expect(new ContextActivationController(manager).run('candidate')).resolves.toBe(true);
    expect(setActiveContext).toHaveBeenCalledWith(
      'candidate',
      { kind: 'managed', tenantId: 'immutable-id' },
      'managed-route',
      'default',
      'reviewed',
    );
  } finally {
    fetchMock.mockRestore();
  }
});
