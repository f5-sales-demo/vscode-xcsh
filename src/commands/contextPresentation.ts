// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { contextSelector, deriveTenantFromUrl } from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import type { ScopeTenant, VerifiedScopeHistoryEntry } from '../config/contextManager';
import type { XCSHContext } from '../config/contextTypes';

export interface ConnectionPresentation {
  label: string;
  detail?: string;
  keywords: string[];
}

type ConnectionIdentity = Pick<XCSHContext, 'name' | 'apiUrl'>;

export function presentConnections(profiles: readonly ConnectionIdentity[]): Map<string, ConnectionPresentation> {
  const groups = new Map<string, ConnectionIdentity[]>();
  for (const profile of profiles) {
    const group = groups.get(profile.apiUrl) ?? [];
    group.push(profile);
    groups.set(profile.apiUrl, group);
  }
  return new Map(profiles.map((profile) => [profile.name, presentConnection(profile, groups.get(profile.apiUrl))]));
}

export function presentConnection(
  profile: ConnectionIdentity,
  peers: readonly ConnectionIdentity[] = [],
): ConnectionPresentation {
  const host = new URL(profile.apiUrl).host;
  const label = deriveTenantFromUrl(profile.apiUrl) ?? host;
  const standard = host === `${label}.console.ves.volterra.io`;
  let suffix: string | undefined;
  if (peers.length > 1) {
    const id = profile.name;
    let length = 6;
    while (length < id.length && peers.some((peer) => peer.name !== id && peer.name.endsWith(id.slice(-length)))) {
      length += 2;
    }
    suffix = vscode.l10n.t('ID ending {0}', id.slice(-length));
  }
  return {
    label,
    detail: joinDetails(suffix, (standard && profile.name) || host === label ? undefined : host),
    keywords: [label, profile.apiUrl, profile.name, ...(profile.name ? [contextSelector(profile)] : [])],
  };
}

export function presentManagedTenant(routeName?: string, tenantId?: string) {
  const label = routeName ?? vscode.l10n.t('Managed tenant');
  return { label, fullName: routeName && tenantId !== routeName ? tenantId : undefined };
}

export function presentDestination(
  connection: ConnectionPresentation,
  scope: ScopeTenant,
  namespace?: string,
  operatingFullName?: string,
) {
  const managed = scope.tenant.kind === 'managed';
  const tenant = managed
    ? presentManagedTenant(scope.routeName, scope.tenant.tenantId)
    : { label: connection.label, fullName: operatingFullName === connection.label ? undefined : operatingFullName };
  const via = managed ? vscode.l10n.t('via {0}', connection.label) : undefined;
  return {
    ...tenant,
    via,
    detail: joinDetails(namespace && vscode.l10n.t('Namespace {0}', namespace), via, connection.detail),
    keywords: [...connection.keywords, tenant.label, tenant.fullName ?? '', namespace ?? ''],
  };
}

export function presentRecentScope(
  connection: ConnectionPresentation,
  entry: VerifiedScopeHistoryEntry,
  active: XCSHContext | null | undefined,
  operatingFullName?: string,
) {
  const { selection, routeName } = entry;
  const destination = presentDestination(
    connection,
    { tenant: selection.tenant, routeName },
    undefined,
    operatingFullName,
  );
  return {
    label: destination.label,
    description: isActiveScope(entry, active) ? vscode.l10n.t('Active') : undefined,
    detail: joinDetails(selection.namespace, destination.detail),
    keywords: [...destination.keywords, selection.namespace],
  };
}

export function isActiveScope(entry: VerifiedScopeHistoryEntry, active: XCSHContext | null | undefined): boolean {
  const { selection, routeName } = entry;
  const tenantId = selection.tenant.kind === 'managed' ? selection.tenant.tenantId : undefined;
  return Boolean(
    active &&
      selection.profileId === active.name &&
      selection.origin === active.apiUrl &&
      selection.namespace === active.defaultNamespace &&
      tenantId === active.delegatedTenant?.tenantId &&
      routeName === active.delegatedTenant?.routeName,
  );
}

export function joinDetails(...parts: Array<string | undefined>): string | undefined {
  return parts.filter(Boolean).join(' · ') || undefined;
}

export function matchesContextSearch(keywords: readonly string[], value: string): boolean {
  const query = value.trim().toLowerCase();
  return !query || keywords.some((keyword) => keyword.toLowerCase().includes(query));
}

export function profileDetails(profile: ConnectionIdentity, scope?: ScopeTenant, namespace?: string): string[] {
  const tenant =
    scope?.tenant.kind === 'managed' ? presentManagedTenant(scope.routeName, scope.tenant.tenantId) : undefined;
  return [
    vscode.l10n.t('Endpoint: {0}', profile.apiUrl),
    ...(profile.name ? [vscode.l10n.t('Profile ID: {0}', profile.name)] : []),
    ...(tenant ? [tenant.label, ...(tenant.fullName ? [vscode.l10n.t('Full name: {0}', tenant.fullName)] : [])] : []),
    ...(namespace ? [vscode.l10n.t('Namespace {0}', namespace)] : []),
  ];
}

export async function copyProfileSelector(profile: XCSHContext): Promise<void> {
  await vscode.env.clipboard.writeText(contextSelector(profile));
  void vscode.window.showInformationMessage(vscode.l10n.t('Copied profile selector.'));
}

export async function showProfileDetails(
  profile: XCSHContext,
  scope?: ScopeTenant,
  namespace = profile.defaultNamespace,
): Promise<void> {
  const copy = vscode.l10n.t('Copy Selector');
  const activeManaged = profile.delegatedTenant && {
    tenant: { kind: 'managed' as const, tenantId: profile.delegatedTenant.tenantId },
    routeName: profile.delegatedTenant.routeName,
  };
  const selected = await vscode.window.showInformationMessage(
    vscode.l10n.t('Details'),
    { modal: true, detail: profileDetails(profile, scope ?? activeManaged, namespace).join('\n') },
    copy,
  );
  if (selected === copy) {
    await copyProfileSelector(profile);
  }
}
