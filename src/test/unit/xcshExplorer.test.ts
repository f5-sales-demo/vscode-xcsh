// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { registerNamespaceCommands } from '../../commands/namespace';
import type { ContextManager } from '../../config/contextManager';
import type { XCSHContext } from '../../config/contextTypes';
import { NamespaceChoiceNode, XCSHExplorerProvider } from '../../tree/xcshExplorer';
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

describe('XCSHExplorerProvider root items', () => {
  it('renders the active namespace and every available namespace as a direct choice', async () => {
    const provider = makeProvider('demo-app');
    const roots = await provider.getChildren();
    const items = roots.map((node) => node.getTreeItem());

    expect(items.map((item) => item.label)).toEqual(['demo-app', 'default', 'a-franklin', 'b-x', 'shared', 'system']);
    expect(items[0]?.contextValue).toBe('namespace:active');
    for (const [i, item] of items.entries()) {
      if (i > 0) {
        expect(item.command).toMatchObject({ command: 'xcsh.useNamespace', arguments: [roots[i]] });
      }
    }
  });

  it('displays the verified default once and keeps it expandable', async () => {
    const provider = makeProvider('default');
    const roots = await provider.getChildren();
    const items = roots.map((node) => node.getTreeItem());

    expect(items.map((item) => item.label)).toEqual(['default', 'a-franklin', 'b-x', 'shared', 'system']);
    expect(items[0]?.collapsibleState).toBe(vscode.TreeItemCollapsibleState.Collapsed);
    expect(items[0]?.command).toBeUndefined();
    expect(items[0]?.contextValue).toBe('namespace:active:builtin');
  });

  it('returns no items when there is no active context', async () => {
    const contextManager = {
      getActiveContext: jest.fn().mockResolvedValue(null),
      getNamespaceSelectionContext: jest.fn().mockResolvedValue(null),
    } as never;
    const provider = new XCSHExplorerProvider(contextManager, jest.fn() as never);
    expect(await provider.getChildren()).toEqual([]);
  });

  it.each([true, false])(
    'lists recovery namespaces under the pending tenant (existing scope: %s)',
    async (hasActive) => {
      const active = { name: 'active', apiUrl: 'https://current.example.test', defaultNamespace: 'current' };
      const pending = { name: 'candidate', apiUrl: 'https://target.example.test', defaultNamespace: 'missing' };
      const manager = {
        getActiveContext: jest.fn().mockResolvedValue(hasActive ? active : null),
        getNamespaceSelectionContext: jest.fn().mockResolvedValue(pending),
        readNamespaceInventory: jest.fn((scope) =>
          Promise.resolve({ names: scope === pending ? ['system', 'apps'] : ['current'] }),
        ),
      };
      const provider = new XCSHExplorerProvider(manager as never, jest.fn() as never);
      const [recovery, activeNamespace] = await provider.getChildren();
      expect(recovery?.getTreeItem()).toMatchObject({
        label: 'target',
        tooltip: 'Select a namespace for target',
        collapsibleState: vscode.TreeItemCollapsibleState.Expanded,
      });
      expect(recovery?.getTreeItem().command).toBeUndefined();
      const choices = await provider.getChildren(recovery);
      expect(choices.map((node) => node.getTreeItem().label)).toEqual(['apps', 'system']);
      expect(choices[0]?.getTreeItem().command).toMatchObject({
        command: 'xcsh.useNamespace',
        arguments: [choices[0]],
      });
      expect(activeNamespace?.getTreeItem().label).toBe(hasActive ? 'current' : undefined);
    },
  );

  it('keeps a recovered built-in namespace as a single active row', async () => {
    const roots = await makeProvider('system').getChildren();
    const system = roots.filter((node) => node.getTreeItem().label === 'system');
    expect(system).toHaveLength(1);
    expect(system[0]?.getTreeItem().contextValue).toBe('namespace:active:builtin');
  });

  it.each([
    [new XCSHApiError(401), 'Authentication failed', 'xcsh.editLoginProfile', ['ctx1']],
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

    const [node, exact] = await provider.getChildren();
    const item = node?.getTreeItem();
    expect(item?.label).toBe(title);
    expect(item?.command?.command).toBe(command);
    expect(item?.command?.arguments).toEqual(args);
    expect(exact?.getTreeItem()).toMatchObject({
      label: 'Enter exact namespace name',
      command: { command: 'xcsh.useNamespace' },
    });
  });
});

test('a Resources row applies its bound namespace and a stale row cannot select again', async () => {
  const scope = {
    name: 'candidate',
    apiUrl: 'https://target.example.test',
    defaultNamespace: 'missing',
    apiToken: 'synthetic',
  };
  const manager = { assertNamespaceScope: jest.fn(), setContextNamespace: jest.fn().mockResolvedValue(undefined) };
  const extension = { subscriptions: [] } as unknown as vscode.ExtensionContext;
  registerNamespaceCommands(extension, manager as unknown as ContextManager, {} as XCSHExplorerProvider);
  const row = new NamespaceChoiceNode(scope, 'apps').getTreeItem();
  const select = jest
    .mocked(vscode.commands.registerCommand)
    .mock.calls.find(([id]) => id === row.command?.command)?.[1];
  expect(select).toBeDefined();
  await select?.(...(row.command?.arguments ?? []));

  expect(manager.assertNamespaceScope).toHaveBeenCalledWith(scope);
  expect(manager.setContextNamespace).toHaveBeenCalledWith('candidate', 'apps', scope, expect.any(AbortSignal));
  expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
  expect(vscode.window.showInputBox).not.toHaveBeenCalled();

  manager.assertNamespaceScope.mockImplementationOnce(() => {
    throw new Error('The active scope changed');
  });
  await select?.(...(row.command?.arguments ?? []));
  expect(manager.setContextNamespace).toHaveBeenCalledTimes(1);
});
