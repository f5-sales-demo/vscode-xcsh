// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { CONTEXT_HANDOFF_ENV, parseContextHandoff, type SavedSelection } from '@f5-sales-demo/xcsh-f5-core/contexts';
import { contextLaunchEnvironment } from '../../xcsh/contextHandoff';

test('passes the verified selection as metadata and clears conflicting inherited F5 variables', () => {
  const previous = process.env;
  process.env = { ...previous, XCSH_API_TOKEN: 'fixture', XCSH_NAMESPACE: 'wrong', XCSH_LOCALE: 'en' };
  try {
    const selection: SavedSelection = {
      profileId: '3904b6df-3afb-4f21-838b-e4a51eb87c57',
      origin: 'https://tenant.example.test',
      tenant: { kind: 'managed', tenantId: 'immutable-id' },
      namespace: 'app',
    };
    const env = contextLaunchEnvironment({ selection, suppressInherited: true });
    expect(parseContextHandoff(env[CONTEXT_HANDOFF_ENV] ?? '').selection).toEqual(selection);
    expect(env.XCSH_API_TOKEN).toBeNull();
    expect(env.XCSH_NAMESPACE).toBeNull();
    expect(env).not.toHaveProperty('XCSH_LOCALE');
  } finally {
    process.env = previous;
  }
});
