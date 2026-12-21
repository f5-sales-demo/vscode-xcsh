// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import {
  isActiveScope,
  matchesContextSearch,
  presentConnections,
  presentDestination,
  presentManagedTenant,
  presentRecentScope,
} from '../../commands/contextPresentation';
import type { VerifiedScopeHistoryEntry } from '../../config/contextManager';

const operating = {
  name: '00000000-0000-4000-8000-000000aaf001',
  apiUrl: 'https://acme.console.ves.volterra.io',
  apiToken: 'fixture-token',
  defaultNamespace: 'default',
};
const duplicate = { ...operating, name: '00000000-0000-4000-8000-000000bbf001' };
const staging = { ...operating, name: 'staging', apiUrl: 'https://acme.staging.volterra.us' };

test('only otherwise identical connections show a labeled ID suffix', () => {
  expect(presentConnections([operating, staging]).get(operating.name)).toMatchObject({
    label: 'acme',
    detail: undefined,
  });
  const connections = presentConnections([operating, duplicate, staging]);
  const first = connections.get(operating.name);
  expect(first?.detail).toBe('ID ending aaf001');
  expect(connections.get(duplicate.name)?.detail).toBe('ID ending bbf001');
  expect(connections.get(staging.name)?.detail).toBe('acme.staging.volterra.us');
  expect(matchesContextSearch(first?.keywords ?? [], operating.name)).toBe(true);
  expect(matchesContextSearch(first?.keywords ?? [], operating.apiToken)).toBe(false);
});

test('managed names and active markers use the exact stored destination', () => {
  const connection = presentConnections([operating]).get(operating.name);
  if (!connection) {
    throw new Error('Missing fixture connection');
  }
  const delegatedTenant = { routeName: 'demo', tenantId: 'demo-tenant-123' };
  const entry: VerifiedScopeHistoryEntry = {
    selection: {
      profileId: operating.name,
      origin: operating.apiUrl,
      tenant: { kind: 'managed', tenantId: delegatedTenant.tenantId },
      namespace: 'app',
    },
    routeName: delegatedTenant.routeName,
    verifiedAt: '2026-12-20T00:00:00Z',
  };
  expect(
    presentDestination(connection, { tenant: entry.selection.tenant, routeName: entry.routeName }, 'app'),
  ).toMatchObject({ label: 'demo', fullName: 'demo-tenant-123', detail: 'Namespace app · via acme' });
  expect(presentManagedTenant('demo', 'demo')).toEqual({ label: 'demo', fullName: undefined });
  expect(presentManagedTenant(undefined, 'demo-tenant-123')).toEqual({ label: 'Managed tenant', fullName: undefined });
  const active = { ...operating, delegatedTenant, defaultNamespace: 'app' };
  expect(presentRecentScope(connection, entry, active)).toMatchObject({
    label: 'demo',
    description: 'Active',
    detail: 'app · via acme',
  });
  expect(isActiveScope(entry, active)).toBe(true);
  expect(isActiveScope(entry, { ...active, defaultNamespace: 'default' })).toBe(false);
  expect(isActiveScope(entry, { ...active, apiUrl: staging.apiUrl })).toBe(false);
  expect(isActiveScope(entry, { ...active, delegatedTenant: { ...delegatedTenant, routeName: 'moved' } })).toBe(false);
});
