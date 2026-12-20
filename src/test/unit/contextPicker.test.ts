// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { ContextPickerController } from '../../commands/contextPicker';
import type { ContextManager } from '../../config/contextManager';

const profile = {
  name: '00000000-0000-4000-8000-000000000001',
  apiUrl: 'https://tenant.example.test',
  apiToken: 'private-fixture-token',
  defaultNamespace: 'default',
};

test('the native picker searches safe identity fields and applies the selected profile', async () => {
  let accept: (() => void) | undefined;
  const picker = {
    title: '',
    placeholder: '',
    matchOnDescription: false,
    matchOnDetail: false,
    items: [] as Array<{ entryKind: string; profileId?: string }>,
    activeItems: [],
    selectedItems: [] as Array<{ entryKind: string; profileId?: string }>,
    onDidAccept: jest.fn((callback: () => void) => {
      accept = callback;
      return { dispose: jest.fn() };
    }),
    onDidTriggerItemButton: jest.fn(() => ({ dispose: jest.fn() })),
    onDidHide: jest.fn(() => ({ dispose: jest.fn() })),
    show: jest.fn(() => {
      const selected = picker.items.find((item) => item.entryKind === 'profile');
      if (selected) {
        picker.selectedItems = [selected];
        accept?.();
      }
    }),
    dispose: jest.fn(),
  };
  jest.mocked(vscode.window.createQuickPick).mockReturnValueOnce(picker as never);
  const setActiveContext = jest.fn().mockResolvedValue(false);
  const manager = {
    inspectContextChoices: jest
      .fn()
      .mockReturnValue({ choices: [{ target: { name: profile.name }, context: profile }] }),
    getActiveContext: jest.fn().mockResolvedValue(null),
    getVerifiedScopeHistory: jest.fn().mockReturnValue([]),
    reviewContext: jest.fn().mockReturnValue({ context: profile, raw: 'reviewed' }),
    getRememberedNamespace: jest.fn(),
    setActiveContext,
  } as unknown as ContextManager;

  const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 403 }));
  try {
    await new ContextPickerController(manager).run();
  } finally {
    fetchMock.mockRestore();
  }

  expect(picker.matchOnDescription).toBe(true);
  expect(picker.matchOnDetail).toBe(true);
  expect(picker.placeholder).toContain('tenant');
  expect(JSON.stringify(picker.items)).not.toContain(profile.apiToken);
  expect(setActiveContext).toHaveBeenCalledWith(
    profile.name,
    { kind: 'operating' },
    undefined,
    'default',
    'reviewed',
    expect.any(AbortSignal),
  );
});
