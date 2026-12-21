// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import type { XCSHContext } from '../../config/contextTypes';
import { buildNamespacePickChoices, buildSelectableNamespaces, XCSHExplorerProvider } from '../../tree/xcshExplorer';
import { XCSHApiError } from '../../utils/errors';

const NAMESPACES = ['b-x', 'a-franklin', 'default', 'system', 'shared'];

function makeProvider(defaultNamespace: string) {
  const activeContext = { name: 'ctx1', defaultNamespace } as XCSHContext;
  const contextManager = {
    getActiveContext: jest.fn().mockResolvedValue(activeContext),
    getNamespaceSelectionContext: jest.fn().mockResolvedValue(null),
    readNamespaceInventory: jest.fn().mockResolvedValue({ names: NAMESPACES }),
  } as never;
  const clientFactory = jest.fn();
  return new XCSHExplorerProvider(contextManager, clientFactory as never);
}

describe('buildSelectableNamespaces', () => {
  it('excludes system and shared, lists default first then the rest alphabetically', () => {
    expect(buildSelectableNamespaces(['b-x', 'a-franklin', 'default', 'system', 'shared'])).toEqual([
      'default',
      'a-franklin',
      'b-x',
    ]);
  });

  it('omits default when the tenant has no default namespace', () => {
    expect(buildSelectableNamespaces(['system', 'shared', 'c-ns', 'a-ns'])).toEqual(['a-ns', 'c-ns']);
  });

  it('returns an empty list when only built-in root namespaces exist', () => {
    expect(buildSelectableNamespaces(['system', 'shared'])).toEqual([]);
  });
});

describe('buildNamespacePickChoices', () => {
  it('lists default first, then custom namespaces alphabetically, with a custom-entry option last', () => {
    expect(buildNamespacePickChoices(['b-x', 'a-franklin', 'default', 'system', 'shared'])).toEqual([
      { name: 'default', isCustom: false },
      { name: 'a-franklin', isCustom: false },
      { name: 'b-x', isCustom: false },
      { name: '', isCustom: true },
    ]);
  });

  it('excludes system and shared but keeps the custom-entry option', () => {
    expect(buildNamespacePickChoices(['system', 'shared', 'c-ns', 'a-ns'])).toEqual([
      { name: 'a-ns', isCustom: false },
      { name: 'c-ns', isCustom: false },
      { name: '', isCustom: true },
    ]);
  });

  it('offers only the custom-entry option when no selectable namespaces exist', () => {
    expect(buildNamespacePickChoices(['system', 'shared'])).toEqual([{ name: '', isCustom: true }]);
    expect(buildNamespacePickChoices([])).toEqual([{ name: '', isCustom: true }]);
  });
});

describe('XCSHExplorerProvider root items', () => {
  it('renders system, shared, then the active namespace node', async () => {
    const provider = makeProvider('demo-app');
    const roots = await provider.getChildren();
    const items = roots.map((node) => node.getTreeItem());

    expect(items.map((i) => i.label)).toEqual(['system', 'shared', 'demo-app']);
    expect(items[0]?.contextValue).toBe('namespace:builtin');
    expect(items[1]?.contextValue).toBe('namespace:builtin');
    expect(items[2]?.contextValue).toBe('namespace:active');
  });

  it('renders the verified default namespace with its selector', async () => {
    const provider = makeProvider('default');
    const roots = await provider.getChildren();
    const items = roots.map((node) => node.getTreeItem());

    expect(items.map((i) => i.label)).toEqual(['system', 'shared', 'default']);
    expect(items[2]?.contextValue).toBe('namespace:active:builtin');
  });

  it('returns no items when there is no active context', async () => {
    const contextManager = {
      getActiveContext: jest.fn().mockResolvedValue(null),
      getNamespaceSelectionContext: jest.fn().mockResolvedValue(null),
    } as never;
    const provider = new XCSHExplorerProvider(contextManager, jest.fn() as never);
    expect(await provider.getChildren()).toEqual([]);
  });

  it('offers namespace recovery for a different tenant alongside the active namespace', async () => {
    const active = { name: 'active', apiUrl: 'https://current.example.test', defaultNamespace: 'current' };
    const pending = { name: 'candidate', apiUrl: 'https://target.example.test', defaultNamespace: 'missing' };
    const manager = {
      getActiveContext: jest.fn().mockResolvedValue(active),
      getNamespaceSelectionContext: jest.fn().mockResolvedValue(pending),
      readNamespaceInventory: jest.fn().mockResolvedValue({ names: ['current'] }),
    };
    const provider = new XCSHExplorerProvider(manager as never, jest.fn() as never);
    const [recovery, activeNamespace] = (await provider.getChildren()).map((node) => node.getTreeItem());
    expect(recovery).toMatchObject({ label: 'target', description: 'Select namespace' });
    expect(recovery?.command).toMatchObject({
      command: 'xcsh.selectPendingNamespace',
      arguments: [expect.stringMatching(/^candidate\./)],
    });
    expect(activeNamespace?.label).toBe('current');
  });

  it.each([
    [new XCSHApiError(401), 'Authentication failed', 'xcsh.editContext', ['ctx1']],
    [new XCSHApiError(403), 'Permission denied', 'xcsh.refresh', undefined],
    [new XCSHApiError(429), 'Rate limited', 'xcsh.refresh', undefined],
    [new XCSHApiError(503), 'Server unavailable', 'xcsh.refresh', undefined],
    [new Error('Request timeout'), 'Request timed out', 'xcsh.refresh', undefined],
    [Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }), 'Network error', 'xcsh.refresh', undefined],
  ])('classifies namespace failures and supplies a working recovery command', async (error, title, command, args) => {
    const contextManager = {
      getActiveContext: jest.fn().mockResolvedValue({ ...({ name: 'ctx1' } as XCSHContext) }),
      getNamespaceSelectionContext: jest.fn().mockResolvedValue(null),
      readNamespaceInventory: jest.fn().mockRejectedValue(error),
    } as never;
    const provider = new XCSHExplorerProvider(contextManager, jest.fn().mockRejectedValue(error) as never);

    const [node] = await provider.getChildren();
    const item = node?.getTreeItem();
    expect(item?.label).toBe(title);
    expect(item?.command?.command).toBe(command);
    expect(item?.command?.arguments).toEqual(args);
  });
});
