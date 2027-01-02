// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { ContextPickerController } from '../../commands/contextPicker';
import { ScopeController } from '../../commands/scope/scopeController';
import type { ContextManager } from '../../config/contextManager';

const profile = {
  name: '00000000-0000-4000-8000-000000000001',
  apiUrl: 'https://tenant.example.test',
  apiToken: 'private-fixture-token',
  defaultNamespace: 'default',
};

test('the released picker searches hidden identities and opens a saved connection for scope review', async () => {
  let accept: (() => void) | undefined;
  let query: ((value: string) => void) | undefined;
  const picker = {
    title: '',
    placeholder: '',
    matchOnDescription: false,
    matchOnDetail: false,
    items: [] as Array<{ entryKind: string; label: string; detail?: string }>,
    activeItems: [],
    selectedItems: [] as Array<{ entryKind: string; profileId?: string }>,
    onDidChangeValue: jest.fn((callback: (value: string) => void) => {
      query = callback;
      return { dispose: jest.fn() };
    }),
    onDidAccept: jest.fn((callback: () => void) => {
      accept = callback;
      return { dispose: jest.fn() };
    }),
    onDidTriggerItemButton: jest.fn(() => ({ dispose: jest.fn() })),
    onDidHide: jest.fn(() => ({ dispose: jest.fn() })),
    show: jest.fn(() => {
      query?.(profile.name);
      const selected = picker.items.find((item) => item.entryKind === 'profile');
      if (selected) {
        picker.selectedItems = [selected];
        accept?.();
      }
    }),
    dispose: jest.fn(),
  };
  jest.mocked(vscode.window.createQuickPick).mockReturnValueOnce(picker as never);
  const openScope = jest.spyOn(ScopeController.prototype, 'run').mockImplementation(function (this: ScopeController) {
    this.dispose();
    return Promise.resolve();
  });
  const manager = {
    inspectContextChoices: jest
      .fn()
      .mockReturnValue({ choices: [{ target: { name: profile.name }, context: profile }] }),
    getActiveContext: jest.fn().mockResolvedValue(null),
    getVerifiedScopeHistory: jest.fn().mockReturnValue([]),
  } as unknown as ContextManager;

  try {
    await new ContextPickerController(manager).run();
    expect(openScope).toHaveBeenCalledWith(profile.name);
  } finally {
    openScope.mockRestore();
  }

  expect(picker.title).toBe('Apply F5 Login Profile');
  expect(picker.matchOnDescription).toBe(true);
  expect(picker.matchOnDetail).toBe(true);
  expect(picker.placeholder).toContain('tenant');
  expect(JSON.stringify(picker.items)).not.toContain(profile.apiToken);
  expect(picker.items.find((item) => item.entryKind === 'profile')).toMatchObject({
    label: 'tenant',
    detail: 'tenant.example.test',
  });
});
