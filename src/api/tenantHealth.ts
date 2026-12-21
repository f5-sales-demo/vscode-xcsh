// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import type { XCSHClient } from './client';
import { type Component, extractSiteCode } from './cloudStatus';
import type { Coordinates } from './popCoordinates';

export interface RegionalEdge {
  name: string;
  region?: string;
  country?: string;
  coordinates?: Coordinates;
}

interface CustomerEdge {
  name: string;
  state?: string;
  connectedRegionalEdges: string[];
}

export interface SiteInventory {
  regionalEdges: RegionalEdge[];
  customerEdges: CustomerEdge[];
}

export interface FiringAlert {
  name: string;
  severity?: string;
  namespace?: string;
  site?: string;
  startsAt?: string;
}

export interface Tunnel {
  regionalEdge: string;
  state: 'up' | 'down' | 'degraded' | 'unknown';
}

export class MalformedHealthResponse extends Error {}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new MalformedHealthResponse();
  }
  return value;
}

function coordinates(value: unknown): Coordinates | undefined {
  const { latitude, longitude } = record(value) ?? {};
  if (
    typeof latitude === 'number' &&
    Number.isFinite(latitude) &&
    Math.abs(latitude) <= 90 &&
    typeof longitude === 'number' &&
    Number.isFinite(longitude) &&
    Math.abs(longitude) <= 180
  ) {
    return { latitude, longitude };
  }
  return undefined;
}

export async function loadSiteInventory(client: XCSHClient, signal: AbortSignal): Promise<SiteInventory> {
  const response = record(
    await client.customRequest<unknown>('/api/config/namespaces/system/sites', {
      queryParams: { report_fields: ['site_type', 'site_state', 'connected_re', 'coordinates'] },
      signal,
    }),
  );
  if (response?.errors !== undefined && array(response.errors).length > 0) {
    throw new MalformedHealthResponse();
  }

  const regionalEdges: RegionalEdge[] = [];
  const customerEdges: CustomerEdge[] = [];
  for (const value of array(response?.items)) {
    const item = record(value);
    const metadata = record(item?.metadata);
    const name = text(item?.name) ?? text(metadata?.name);
    const spec = record(item?.get_spec);
    const siteType = text(spec?.site_type);
    if (!name || !spec || !siteType) {
      throw new MalformedHealthResponse();
    }

    if (siteType === 'REGIONAL_EDGE') {
      const labels = record(item?.labels) ?? record(metadata?.labels);
      regionalEdges.push({
        name,
        region: text(labels?.['ves.io/region']),
        country: text(labels?.['ves.io/country']),
        coordinates: coordinates(spec.coordinates),
      });
    } else if (siteType === 'CUSTOMER_EDGE') {
      const names = array(spec.connected_re ?? []).map((ref) => text(record(ref)?.name));
      if (names.some((value) => value === undefined)) {
        throw new MalformedHealthResponse();
      }
      customerEdges.push({
        name,
        state: text(spec.site_state),
        connectedRegionalEdges: [...new Set(names.filter((value): value is string => value !== undefined))].sort(),
      });
    }
  }
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  return { regionalEdges: regionalEdges.sort(byName), customerEdges: customerEdges.sort(byName) };
}

export async function loadFiringAlerts(client: XCSHClient, signal: AbortSignal): Promise<FiringAlert[]> {
  const response = record(await client.customRequest<unknown>('/api/data/namespaces/system/all_ns_alerts', { signal }));
  if (typeof response?.data !== 'string') {
    throw new MalformedHealthResponse();
  }
  const alerts: FiringAlert[] = [];
  for (const value of array(JSON.parse(response.data) as unknown)) {
    const alert = record(value);
    const status = text(alert?.status);
    const labels = record(alert?.labels);
    const name = text(labels?.alertname);
    if (!status || !name) {
      throw new MalformedHealthResponse();
    }
    if (status === 'firing') {
      const startsAt = text(alert?.startsAt);
      alerts.push({
        name,
        severity: text(labels?.severity)?.toLowerCase(),
        namespace: text(labels?.namespace),
        site: text(labels?.site),
        startsAt: startsAt && Number.isFinite(Date.parse(startsAt)) ? startsAt : undefined,
      });
    }
  }
  return alerts;
}

function linkState(value: unknown): Tunnel['state'] {
  switch (value) {
    case 'LINK_STATUS_UP':
      return 'up';
    case 'LINK_STATUS_DOWN':
      return 'down';
    case 'LINK_STATUS_DEGRADED':
      return 'degraded';
    default:
      return 'unknown';
  }
}

export async function loadTunnels(
  client: XCSHClient,
  site: string,
  regionalEdges: readonly RegionalEdge[],
  signal: AbortSignal,
): Promise<Tunnel[]> {
  if (!/^[a-z0-9_][a-z0-9_.-]*$/i.test(site)) {
    throw new MalformedHealthResponse();
  }
  const path = `/api/data/namespaces/system/topology/site/${encodeURIComponent(site)}`;
  const response = record(
    await client.customRequest<unknown>(path, { method: 'POST', body: { site, level: 1 }, signal }),
  );
  const inventoryNames = new Map(regionalEdges.map(({ name }) => [name.toLowerCase(), name]));
  const regionalNodes = new Map<string, string>();
  const customerNodes = new Set<string>();
  const nodeIds = new Set<string>();
  for (const value of array(response?.nodes)) {
    const node = record(value);
    const id = text(node?.id);
    if (!id || nodeIds.has(id)) {
      throw new MalformedHealthResponse();
    }
    nodeIds.add(id);
    const type = record(record(node?.site)?.info)?.site_type;
    const name = text(record(node?.metadata)?.name);
    if (type === 'REGIONAL_EDGE' && name) {
      regionalNodes.set(id, inventoryNames.get(name.toLowerCase()) ?? name);
    } else if (type === 'CUSTOMER_EDGE' && name === site) {
      customerNodes.add(id);
    }
  }

  const tunnels: Tunnel[] = [];
  for (const value of array(response?.edges)) {
    const edge = record(value);
    const first = text(edge?.node_id1);
    const second = text(edge?.node_id2);
    if (!first || !second || !nodeIds.has(first) || !nodeIds.has(second)) {
      throw new MalformedHealthResponse();
    }
    const peer = customerNodes.has(first) ? second : first;
    const regionalEdge = regionalNodes.get(peer);
    if (!regionalEdge || (!customerNodes.has(first) && !customerNodes.has(second))) {
      continue;
    }
    for (const link of array(edge?.links ?? [])) {
      const info = record(record(link)?.info);
      if (info?.type === 'LINK_TYPE_TUNNEL') {
        tunnels.push({ regionalEdge, state: linkState(info.status) });
      }
    }
  }
  return tunnels.sort((a, b) => a.regionalEdge.localeCompare(b.regionalEdge));
}

/** A feed code and a typed Regional Edge must each identify exactly one row. */
export function matchRegionalEdge(
  component: Component,
  components: readonly Component[],
  regionalEdges: readonly RegionalEdge[],
): RegionalEdge | undefined {
  const code = extractSiteCode(component.name)?.toLowerCase();
  if (
    !code ||
    components.filter((item) => !item.group && extractSiteCode(item.name)?.toLowerCase() === code).length !== 1
  ) {
    return undefined;
  }
  const matches = regionalEdges.filter(({ name }) => {
    const normalized = name.toLowerCase();
    return (
      normalized === code || (normalized.startsWith(`${code}-`) && /^[a-z]{3}$/.test(normalized.slice(code.length + 1)))
    );
  });
  return matches.length === 1 ? matches[0] : undefined;
}
