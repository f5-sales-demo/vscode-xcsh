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
    getRememberedNamespace: jest.fn(),
    setActiveContext,
  } as unknown as ContextManager;
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 403 }));
  try {
    await expect(new ContextActivationController(manager).run('candidate')).resolves.toBe(true);
    expect(setActiveContext).toHaveBeenCalledWith(
      'candidate',
      { kind: 'operating' },
      undefined,
      'default',
      'reviewed',
      expect.any(AbortSignal),
    );
  } finally {
    fetchMock.mockRestore();
  }
});

test('discovers newly granted access and binds the managed route to its immutable tenant ID', async () => {
  const setActiveContext = jest.fn().mockResolvedValue(undefined);
  const manager = {
    reviewContext: jest.fn().mockReturnValue({ context, raw: 'reviewed' }),
    getRememberedNamespace: jest.fn(),
    setActiveContext,
  } as unknown as ContextManager;
  const fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ access_config: [{ name: 'customer-123', link: { name: 'managed-route' } }] }));
  const pick = jest.mocked(vscode.window.showQuickPick);
  pick.mockImplementationOnce(async (items) => {
    const choices = await items;
    return Array.isArray(choices) ? (choices[1] as never) : undefined;
  });
  try {
    await expect(new ContextActivationController(manager).run('candidate')).resolves.toBe(true);
    expect(setActiveContext).toHaveBeenCalledWith(
      'candidate',
      { kind: 'managed', tenantId: 'customer-123' },
      'managed-route',
      'default',
      'reviewed',
      expect.any(AbortSignal),
    );
  } finally {
    fetchMock.mockRestore();
  }
});

test('managed tenant discovery pages forward and backward before applying', async () => {
  const setActiveContext = jest.fn().mockResolvedValue(true);
  const manager = {
    reviewContext: jest.fn().mockReturnValue({ context: { ...context, delegatedAccess: true }, raw: 'reviewed' }),
    getRememberedNamespace: jest.fn(),
    setActiveContext,
  } as unknown as ContextManager;
  const fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      Response.json({
        access_config: [{ name: 'first-id', link: { name: 'first-route' } }],
        next_page: 'second',
      }),
    )
    .mockResolvedValueOnce(Response.json({ access_config: [{ name: 'second-id', link: { name: 'second-route' } }] }))
    .mockResolvedValueOnce(
      Response.json({
        access_config: [{ name: 'first-id', link: { name: 'first-route' } }],
        next_page: 'second',
      }),
    );
  let menu = 0;
  jest.mocked(vscode.window.showQuickPick).mockImplementation(async (items) => {
    const choices = await items;
    if (!Array.isArray(choices)) {
      return undefined;
    }
    const label = ['Next page', 'Previous page', 'Operating tenant'][menu++];
    return choices.find((choice) => choice.label === label);
  });
  try {
    await expect(new ContextActivationController(manager).run('candidate')).resolves.toBe(true);
    expect(fetchMock.mock.calls.map(([input]) => new URL(String(input)).searchParams.get('page_start'))).toEqual([
      null,
      'second',
      null,
    ]);
    expect(setActiveContext).toHaveBeenCalledWith(
      'candidate',
      { kind: 'operating' },
      undefined,
      'default',
      'reviewed',
      expect.any(AbortSignal),
    );
  } finally {
    fetchMock.mockRestore();
  }
});

test('managed tenant discovery retries after a failure before applying', async () => {
  const setActiveContext = jest.fn().mockResolvedValue(true);
  const manager = {
    reviewContext: jest.fn().mockReturnValue({ context, raw: 'reviewed' }),
    getRememberedNamespace: jest.fn(),
    setActiveContext,
  } as unknown as ContextManager;
  const fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({ access_config: [{ name: 'example-corp', link: { name: 'managed-route' } }] }),
    );
  let menu = 0;
  jest.mocked(vscode.window.showQuickPick).mockImplementation(async (items) => {
    const choices = await items;
    if (!Array.isArray(choices)) {
      return undefined;
    }
    const label = ['Retry discovery', 'managed-route'][menu++];
    return choices.find((choice) => choice.label === label) as never;
  });
  try {
    await expect(new ContextActivationController(manager).run('candidate')).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(setActiveContext).toHaveBeenCalledWith(
      'candidate',
      { kind: 'managed', tenantId: 'example-corp' },
      'managed-route',
      'default',
      'reviewed',
      expect.any(AbortSignal),
    );
  } finally {
    fetchMock.mockRestore();
  }
});

test('namespace inventory failure keeps the applied namespace and offers retry', async () => {
  const readNamespaceInventory = jest
    .fn()
    .mockRejectedValueOnce(new Error('inventory offline'))
    .mockResolvedValue({ names: ['default'] });
  const setContextNamespace = jest.fn();
  const manager = {
    reviewContext: jest.fn().mockReturnValue({ context, raw: 'reviewed' }),
    getRememberedNamespace: jest.fn(),
    setActiveContext: jest.fn().mockResolvedValue(true),
    getActiveContext: jest.fn().mockResolvedValue(context),
    getNamespaceSelectionContext: jest.fn().mockResolvedValue(context),
    assertNamespaceScope: jest.fn(),
    readNamespaceInventory,
    setContextNamespace,
  } as unknown as ContextManager;
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 403 }));
  jest.mocked(vscode.window.showQuickPick).mockImplementationOnce(async (items) => (await items)[0]);
  jest.mocked(vscode.window.showQuickPick).mockResolvedValueOnce(undefined);
  try {
    await expect(new ContextActivationController(manager).run('candidate', true)).resolves.toBe(true);
    expect(readNamespaceInventory).toHaveBeenCalledTimes(2);
    expect(setContextNamespace).not.toHaveBeenCalled();
  } finally {
    fetchMock.mockRestore();
  }
});
