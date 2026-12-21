// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import type { XCSHClient } from '../../api/client';
import type { Component } from '../../api/cloudStatus';
import {
  loadFiringAlerts,
  loadSiteInventory,
  loadTunnels,
  MalformedHealthResponse,
  matchRegionalEdge,
} from '../../api/tenantHealth';

const signal = new AbortController().signal;

function api(response: unknown) {
  const customRequest = jest.fn().mockResolvedValue(response);
  return { client: { customRequest } as unknown as XCSHClient, customRequest };
}

test('inventory requests the four report fields and classifies by get_spec even without a type label', async () => {
  const { client, customRequest } = api({
    errors: [],
    items: [
      {
        name: 'dc12-res',
        labels: { 'ves.io/region': 'ves-io-us-east', 'ves.io/country': 'ves-io-us' },
        get_spec: { site_type: 'REGIONAL_EDGE', coordinates: { latitude: 0, longitude: 20 }, inside_vip: 'omitted' },
      },
      {
        metadata: { name: 'test-ce' },
        get_spec: {
          site_type: 'CUSTOMER_EDGE',
          site_state: 'WAITING_FOR_REGISTRATION',
          connected_re: [{ name: 'dc12-res', tenant: 'omitted' }],
        },
      },
      { name: 'unrelated', get_spec: { site_type: 'NGINX_ONE' } },
      { name: 'dc13', get_spec: { site_type: 'REGIONAL_EDGE', coordinates: { latitude: 91, longitude: 0 } } },
    ],
  });
  await expect(loadSiteInventory(client, signal)).resolves.toEqual({
    customerEdges: [{ name: 'test-ce', state: 'WAITING_FOR_REGISTRATION', connectedRegionalEdges: ['dc12-res'] }],
    regionalEdges: [
      { name: 'dc12-res', region: 'ves-io-us-east', country: 'ves-io-us', coordinates: { latitude: 0, longitude: 20 } },
      { name: 'dc13' },
    ],
  });
  expect(customRequest).toHaveBeenCalledWith('/api/config/namespaces/system/sites', {
    queryParams: { report_fields: ['site_type', 'site_state', 'connected_re', 'coordinates'] },
    signal,
  });
});

test('an empty inventory is distinct from an untyped or incomplete list', async () => {
  const empty = api({ items: [] });
  await expect(loadSiteInventory(empty.client, signal)).resolves.toEqual({ regionalEdges: [], customerEdges: [] });
  const missing = api({ items: [{ name: 'dc12', labels: { 'ves.io/siteType': 'ves-io-re' } }] });
  await expect(loadSiteInventory(missing.client, signal)).rejects.toBeInstanceOf(MalformedHealthResponse);
  const errors = api({ items: [], errors: [{ message: 'unavailable' }] });
  await expect(loadSiteInventory(errors.client, signal)).rejects.toBeInstanceOf(MalformedHealthResponse);
});

test('alerts decode a JSON string, count only firing rows, and project allowed fields', async () => {
  const { client, customRequest } = api({
    data: JSON.stringify([
      {
        status: 'firing',
        startsAt: '2026-12-20T10:10:10Z',
        labels: {
          alertname: 'LinkDegraded',
          severity: 'WARNING',
          namespace: 'system',
          site: 'test-ce',
          omitted: 'secret',
        },
        annotations: { omitted: 'secret' },
      },
      { status: 'resolved', labels: { alertname: 'LinkDegraded' } },
      { status: 'firing', labels: { alertname: 'Fixture' }, startsAt: 'invalid' },
    ]),
  });
  await expect(loadFiringAlerts(client, signal)).resolves.toEqual([
    {
      name: 'LinkDegraded',
      severity: 'warning',
      namespace: 'system',
      site: 'test-ce',
      startsAt: '2026-12-20T10:10:10Z',
    },
    { name: 'Fixture' },
  ]);
  expect(customRequest).toHaveBeenCalledWith('/api/data/namespaces/system/all_ns_alerts', { signal });
  await expect(loadFiringAlerts(api({ data: [] }).client, signal)).rejects.toBeInstanceOf(MalformedHealthResponse);
  await expect(loadFiringAlerts(api({ data: '[' }).client, signal)).rejects.toBeInstanceOf(SyntaxError);
  await expect(loadFiringAlerts(api({ data: '[]' }).client, signal)).resolves.toEqual([]);
});

test('site topology uses typed node metadata and reports each tunnel state', async () => {
  const site = (id: string, name: string, site_type: string) => ({
    id,
    metadata: { name },
    site: { info: { site_type } },
  });
  const link = (status: string, type = 'LINK_TYPE_TUNNEL') => ({ info: { status, type } });
  const { client, customRequest } = api({
    nodes: [
      site('root', 'test-ce', 'CUSTOMER_EDGE'),
      site('peer', 'DC12-RES', 'REGIONAL_EDGE'),
      site('other', 'dc13', 'CUSTOMER_EDGE'),
    ],
    edges: [
      {
        node_id1: 'peer',
        node_id2: 'root',
        status: 'LINK_STATUS_UP',
        links: [
          link('LINK_STATUS_UP'),
          link('LINK_STATUS_DOWN'),
          link('LINK_STATUS_DEGRADED'),
          link('LINK_STATUS_UNKNOWN'),
          link('FutureStatus'),
          link('LINK_STATUS_UP', 'LINK_TYPE_NETWORK'),
        ],
      },
      { node_id1: 'root', node_id2: 'other', links: [link('LINK_STATUS_UP')] },
    ],
  });
  await expect(loadTunnels(client, 'test-ce', [{ name: 'dc12-res' }], signal)).resolves.toEqual(
    ['up', 'down', 'degraded', 'unknown', 'unknown'].map((state) => ({ regionalEdge: 'dc12-res', state })),
  );
  expect(customRequest).toHaveBeenCalledWith('/api/data/namespaces/system/topology/site/test-ce', {
    method: 'POST',
    body: { site: 'test-ce', level: 1 },
    signal,
  });
  await expect(loadTunnels(api({ nodes: [], edges: [] }).client, 'test-ce', [], signal)).resolves.toEqual([]);
  await expect(loadTunnels(api({ nodes: [], edges: [{}] }).client, 'test-ce', [], signal)).rejects.toBeInstanceOf(
    MalformedHealthResponse,
  );
});

test('each Ashburn code matches only its exact or three-letter-suffixed typed Regional Edge', () => {
  const pop = (name: string, id: string) => ({ id, name, group: false }) as Component;
  const components = [
    pop('Ashburn (dc12), VA, United States', '1'),
    pop('Ashburn (b-dc12), VA, United States', '2'),
    pop('Ashburn (c-dc12), VA, United States', '3'),
  ];
  const regionalEdges = [
    { name: 'dc12-res' },
    { name: 'b-dc12' },
    { name: 'c-dc12-res' },
    { name: 'dc120-res' },
    { name: 'other-dc12-res' },
    { name: 'dc12-test' },
  ];
  expect(components.map((component) => matchRegionalEdge(component, components, regionalEdges)?.name)).toEqual([
    'dc12-res',
    'b-dc12',
    'c-dc12-res',
  ]);
  const first = pop('Ashburn (dc12), VA, United States', '1');
  expect(matchRegionalEdge(first, components, [...regionalEdges, { name: 'dc12' }])).toBeUndefined();
  expect(matchRegionalEdge(first, [...components, pop('Duplicate (DC12)', '4')], regionalEdges)).toBeUndefined();
  expect(matchRegionalEdge(first, components, [{ name: 'dc12-other' }])).toBeUndefined();
  const noCode = pop('Ashburn, VA, United States', '5');
  expect(matchRegionalEdge(noCode, [...components, noCode], regionalEdges)).toBeUndefined();
});
