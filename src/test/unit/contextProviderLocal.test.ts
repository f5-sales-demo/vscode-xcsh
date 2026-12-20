// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import type { ContextManager } from '../../config/contextManager';
import { ContextProvider, ContextTreeItem } from '../../tree/contextProvider';

test('Contexts distinguishes profiles for the same origin and places the verified one first', async () => {
  const a = {
    name: '3904b6df-3afb-4f21-838b-e4a51eb87c57',
    apiUrl: 'https://test.example.test',
    apiToken: 'one',
    defaultNamespace: 'default',
  };
  const b = { ...a, name: '915a27ad-ad62-4dd2-9a67-2f31cc14f258', apiToken: 'two' };
  const manager = {
    getActiveContext: jest.fn().mockResolvedValue({ ...b, defaultNamespace: 'app' }),
    getContexts: jest.fn().mockResolvedValue([a, b]),
    onDidChangeContext: jest.fn(),
    getTokenHealth: jest.fn().mockReturnValue('ok'),
  } as unknown as ContextManager;
  const nodes = await new ContextProvider(manager).getChildren();
  expect(nodes.map((node) => node.getTreeItem().label)).toEqual(['test', 'test']);
  expect(nodes[0]?.getContext().defaultNamespace).toBe('app');
  expect(nodes[1]?.getTreeItem().command?.command).toBe('xcsh.setActiveContext');
  expect(nodes.map((node) => node.getTreeItem().description)).toEqual([
    'Namespace app · test.example.test · ID ending 14f258',
    'test.example.test · ID ending b87c57',
  ]);
});

test('Contexts shows the managed tenant alongside the active profile name', () => {
  const apiUrl = 'https://support.example.test';
  const item = new ContextTreeItem(
    {
      name: 'support',
      apiUrl,
      apiToken: 'fixture-token',
      defaultNamespace: 'default',
      delegatedTenant: { tenantId: 'managed-1', routeName: 'managed-demo' },
    },
    true,
    'ok',
  ).getTreeItem();
  expect(item.label).toBe('managed-demo');
  expect(item.description).toBe('Namespace default · via support · support.example.test');
  expect(item.tooltip).not.toContain(apiUrl);
});
