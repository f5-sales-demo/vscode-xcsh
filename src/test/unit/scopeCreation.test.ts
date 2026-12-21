// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { DuplicateContextError, verifyDraftCredentials } from '@f5-sales-demo/xcsh-f5-core/contexts';
import { promptScopeToken, QuickScopeView } from '../../commands/scope/quickScopeView';
import { ScopeController } from '../../commands/scope/scopeController';
import type { ContextManager } from '../../config/contextManager';

jest.mock('@f5-sales-demo/xcsh-f5-core/contexts', () => ({
  ...jest.requireActual('@f5-sales-demo/xcsh-f5-core/contexts'),
  verifyDraftCredentials: jest.fn(),
}));
jest.mock('../../commands/scope/quickScopeView', () => ({
  ...jest.requireActual('../../commands/scope/quickScopeView'),
  promptScopeToken: jest.fn(),
}));

const draft = { apiUrl: 'https://demo.example.test', apiToken: 'fixture-token' };
const active = { ...draft, name: 'profile-id', defaultNamespace: 'default' };
const managed = { routeName: 'customer', tenantId: 'customer-abcd' };
const settle = () => new Promise(setImmediate);

function scenario() {
  jest.mocked(promptScopeToken).mockResolvedValue({ value: draft.apiToken, action: 'accept' });
  jest.mocked(verifyDraftCredentials).mockResolvedValue({
    validation: { status: 'connected', latencyMs: 0 },
    delegatedAccess: undefined,
  });
  const show = jest.spyOn(QuickScopeView.prototype, 'show').mockImplementation(() => {});
  const apply = jest.fn().mockResolvedValue(true);
  const manager = {
    beginScopeReview: jest.fn().mockResolvedValue(1),
    getActiveContext: jest.fn().mockResolvedValue(null),
    getContexts: jest.fn().mockResolvedValue([]),
    getRememberedNamespace: jest.fn(),
    reviewContext: jest.fn().mockReturnValue({ context: active, raw: 'reviewed' }),
    saveScopeDraft: jest.fn().mockResolvedValue(active.name),
    discoverScopeTenants: jest.fn(),
    prepareExactScope: jest.fn((_source, target) =>
      Promise.resolve({
        selection: { tenant: target.tenant, namespace: 'default' },
        routeName: target.routeName,
        apply,
      }),
    ),
  };
  const controller = new ScopeController(manager as unknown as ContextManager, 'create', 'quickInput', 'always');
  const run = controller.run();
  const screen = () => show.mock.lastCall?.[0];
  const pick = (label: string) =>
    screen()
      ?.rows?.find((row) => row.label === label)
      ?.action?.();
  const enterDraft = async () => {
    await settle();
    const input = screen()?.input;
    input?.change(`${draft.apiUrl}/web/home`);
    input?.submit();
    await settle();
  };
  const dispose = async () => {
    controller.dispose();
    await run;
    show.mockRestore();
  };
  return { manager, apply, run, screen, pick, enterDraft, dispose };
}

test.each([false, true])(
  'creation saves before discovery and reviews the destination (managed: %s)',
  async (delegated) => {
    const { manager, apply, run, screen, pick, enterDraft, dispose } = scenario();
    manager.discoverScopeTenants.mockResolvedValue({ kind: 'available', tenants: delegated ? [managed] : [] });
    try {
      await enterDraft();
      expect(screen()?.prompt).toBe('Review the verified connection.');
      expect(manager.saveScopeDraft).not.toHaveBeenCalled();
      expect(manager.discoverScopeTenants).not.toHaveBeenCalled();
      pick('Save connection · demo');
      await settle();
      expect(manager.saveScopeDraft).toHaveBeenCalledWith(draft, 1, expect.any(AbortSignal));
      expect(manager.discoverScopeTenants).toHaveBeenCalledTimes(1);
      if (delegated) {
        expect(manager.prepareExactScope).not.toHaveBeenCalled();
        pick('customer');
        await settle();
        expect(screen()?.summary?.join(' ')).toContain('Any saved SCIM credential will be removed.');
      }
      expect(screen()?.prompt).toBe('Review the verified workspace destination.');
      expect(apply).not.toHaveBeenCalled();
      const label = delegated ? 'Apply · customer' : 'Apply · demo';
      expect(screen()?.rows?.[0]?.label).toBe(label);
      pick(label);
      await run;
      expect(apply).toHaveBeenCalledTimes(1);
    } finally {
      await dispose();
    }
  },
);

test('duplicate creation uses the existing profile and cancellation leaves the destination unapplied', async () => {
  const { manager, apply, screen, pick, enterDraft, dispose } = scenario();
  manager.saveScopeDraft.mockRejectedValue(new DuplicateContextError([active]));
  manager.discoverScopeTenants.mockResolvedValue({ kind: 'available', tenants: [managed] });
  try {
    await enterDraft();
    pick('Save connection · demo');
    await settle();
    expect(screen()?.prompt).toContain('already saved');
    pick('demo');
    await settle();
    expect(manager.discoverScopeTenants).toHaveBeenCalledWith(
      { profileId: active.name, raw: 'reviewed' },
      1,
      '',
      undefined,
      expect.any(AbortSignal),
    );
    expect(manager.saveScopeDraft).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
  } finally {
    await dispose();
  }
});
