// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { verifyDraftCredentials } from '@f5-sales-demo/xcsh-f5-core/contexts';
import { pickNamespace } from '../../commands/namespacePicker';
import { promptScopeToken, QuickScopeView } from '../../commands/scope/quickScopeView';
import { ScopeController } from '../../commands/scope/scopeController';
import type { ContextManager } from '../../config/contextManager';

jest.mock('@f5-sales-demo/xcsh-f5-core/contexts', () => ({
  ...jest.requireActual('@f5-sales-demo/xcsh-f5-core/contexts'),
  verifyDraftCredentials: jest.fn(),
}));
jest.mock('../../commands/namespacePicker', () => ({ pickNamespace: jest.fn() }));
jest.mock('../../commands/scope/quickScopeView', () => ({
  ...jest.requireActual('../../commands/scope/quickScopeView'),
  promptScopeToken: jest.fn(),
}));

test('creation reviews and saves the connection before applying it and offering namespace selection', async () => {
  const draft = { apiUrl: 'https://demo.example.test', apiToken: 'fixture-token' };
  const active = { ...draft, name: 'profile-id', defaultNamespace: 'default' };
  jest.mocked(promptScopeToken).mockResolvedValue({ value: draft.apiToken, action: 'accept' });
  jest.mocked(verifyDraftCredentials).mockResolvedValue({
    validation: { status: 'connected', latencyMs: 0 },
    delegatedAccess: undefined,
  });
  const show = jest.spyOn(QuickScopeView.prototype, 'show').mockImplementation(() => {});
  const calls: string[] = [];
  const saveScopeDraft = jest.fn(() => {
    calls.push('save');
    return Promise.resolve(active.name);
  });
  const applyExactScope = jest.fn(() => {
    calls.push('apply');
    return Promise.resolve(true);
  });
  jest.mocked(pickNamespace).mockImplementation(() => {
    calls.push('namespace');
    return Promise.resolve();
  });
  const manager = {
    beginScopeReview: jest.fn().mockResolvedValue(1),
    getContexts: jest.fn().mockResolvedValue([]),
    getActiveContext: jest.fn().mockResolvedValue(active),
    reviewContext: jest.fn().mockReturnValue({ context: active, raw: 'reviewed' }),
    saveScopeDraft,
    applyExactScope,
  } as unknown as ContextManager;
  const controller = new ScopeController(manager, 'create', 'quickInput', false);
  const run = controller.run();

  try {
    await new Promise(setImmediate);
    const input = show.mock.lastCall?.[0].input;
    input?.change(draft.apiUrl);
    input?.submit();
    await new Promise(setImmediate);
    const review = show.mock.lastCall?.[0];
    expect(review).toMatchObject({ step: 3, total: 3, prompt: 'Review the verified connection.' });
    expect(review?.rows?.map(({ label, detail }) => ({ label, detail }))).toEqual([
      { label: 'Create and Apply · demo', detail: 'demo.example.test' },
    ]);
    expect(calls).toEqual([]);
    review?.rows?.[0]?.action?.();
    await run;
    expect(saveScopeDraft).toHaveBeenCalledWith(draft, 1, expect.any(AbortSignal));
    expect(applyExactScope).toHaveBeenCalledWith(
      { profileId: active.name, raw: 'reviewed' },
      { tenant: { kind: 'operating' } },
      'default',
      1,
      expect.any(AbortSignal),
    );
    expect(pickNamespace).toHaveBeenCalledWith(manager, true, active);
    expect(calls).toEqual(['save', 'apply', 'namespace']);
  } finally {
    controller.dispose();
    show.mockRestore();
  }
});
