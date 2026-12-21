// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { formatCoordinates } from '../api/popCoordinates';
import {
  type FiringAlert,
  MalformedHealthResponse,
  type RegionalEdge,
  type SiteInventory,
  type Tunnel,
} from '../api/tenantHealth';
import { XCSHApiError } from '../utils/errors';
import { escapeHtml, getWebviewBaseStyles } from '../utils/panelBaseStyles';

export type HealthResult<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'error'; message: string };

export async function readHealth<T>(read: () => Promise<T>, signal: AbortSignal): Promise<HealthResult<T>> {
  try {
    return { status: 'ready', data: await read() };
  } catch (error) {
    const reason: unknown = signal.reason;
    let message: string;
    if (error instanceof XCSHApiError && error.isAuthError) {
      message = vscode.l10n.t('Access denied for this context.');
    } else if (
      (reason instanceof Error && reason.name === 'TimeoutError') ||
      (error instanceof Error && error.message === 'Request timeout')
    ) {
      message = vscode.l10n.t('The request timed out.');
    } else if (error instanceof MalformedHealthResponse || error instanceof SyntaxError) {
      message = vscode.l10n.t('The API returned an invalid response.');
    } else if (error instanceof XCSHApiError && error.isNotFound) {
      message = vscode.l10n.t('This endpoint or site is unavailable.');
    } else {
      message = vscode.l10n.t('Unable to load data. Try refreshing.');
    }
    return { status: 'error', message };
  }
}

export function renderHealth<T>(result: HealthResult<T>, render: (data: T) => string): string {
  switch (result.status) {
    case 'loading':
      return `<p class="health-message" role="status">${vscode.l10n.t('Loading…')}</p>`;
    case 'error':
      return `<p class="health-message" role="status">${escapeHtml(result.message)}</p>`;
    case 'ready':
      return render(result.data);
  }
}

function empty(message: string): string {
  return `<p class="health-message">${escapeHtml(message)}</p>`;
}

export function regionalEdgeFields(edge: RegionalEdge): string {
  const format = (label: string) => escapeHtml(label.replace(/^ves-io-/, '').replace(/-/g, ' '));
  const rows = [
    edge.region && `<div><dt>${vscode.l10n.t('Region')}</dt><dd>${format(edge.region)}</dd></div>`,
    edge.country && `<div><dt>${vscode.l10n.t('Country')}</dt><dd>${format(edge.country)}</dd></div>`,
    edge.coordinates &&
      `<div><dt>${vscode.l10n.t('Coordinates')}</dt><dd>${formatCoordinates(edge.coordinates)}</dd></div>`,
  ].filter(Boolean);
  return rows.length ? `<dl class="health-fields">${rows.join('')}</dl>` : '';
}

function healthGroup(title: string, rows: string[], emptyMessage: string): string {
  return `<details class="health-group">
    <summary>${escapeHtml(title)} <span class="health-count">${rows.length}</span></summary>
    ${rows.length ? `<ul class="health-list">${rows.join('')}</ul>` : empty(emptyMessage)}
  </details>`;
}

export function renderInventory(inventory: SiteInventory): string {
  const regional = inventory.regionalEdges.map(
    (edge) => `<li><strong>${escapeHtml(edge.name)}</strong>${regionalEdgeFields(edge)}</li>`,
  );
  const customer = inventory.customerEdges.map(
    (edge) =>
      `<li>
      <div class="health-row-heading">
        <strong>${escapeHtml(edge.name)}</strong>
        <button type="button" class="detail-link" data-health-detail="tunnels" data-detail-id="${escapeHtml(edge.name)}"
          aria-label="${escapeHtml(vscode.l10n.t('Live tunnel status for {0}', edge.name))}">${vscode.l10n.t('Live tunnel status')}</button>
      </div>
      <dl class="health-fields">
        <div><dt>${vscode.l10n.t('Lifecycle state')}</dt><dd>${escapeHtml(edge.state?.replaceAll('_', ' ') ?? vscode.l10n.t('Unknown'))}</dd></div>
        <div><dt>${vscode.l10n.t('Inventory connection references')}</dt><dd>
          ${escapeHtml(edge.connectedRegionalEdges.join(', ') || vscode.l10n.t('None reported'))}
        </dd></div>
      </dl>
    </li>`,
  );
  return (
    healthGroup(vscode.l10n.t('Regional Edges'), regional, vscode.l10n.t('No Regional Edges reported.')) +
    healthGroup(vscode.l10n.t('Customer Edges'), customer, vscode.l10n.t('No Customer Edges reported.'))
  );
}

export function renderAlerts(alerts: FiringAlert[]): string {
  if (!alerts.length) {
    return empty(vscode.l10n.t('No firing alerts.'));
  }
  const bySeverity = new Map<string, FiringAlert[]>();
  for (const alert of alerts) {
    const severity = alert.severity ?? vscode.l10n.t('Unknown');
    const group = bySeverity.get(severity) ?? [];
    group.push(alert);
    bySeverity.set(severity, group);
  }
  const severityOrder = ['critical', 'error', 'warning', 'info'];
  const priority = (severity: string) =>
    severityOrder.includes(severity) ? severityOrder.indexOf(severity) : severityOrder.length;
  return [...bySeverity.entries()]
    .sort(([a], [b]) => priority(a) - priority(b) || a.localeCompare(b))
    .map(([severity, group]) => {
      const rows = group.map(
        (alert) => `<li>
        <strong>${escapeHtml(alert.name)}</strong>
        <dl class="health-fields">
          ${alert.namespace ? `<div><dt>${vscode.l10n.t('Namespace')}</dt><dd>${escapeHtml(alert.namespace)}</dd></div>` : ''}
          ${alert.site ? `<div><dt>${vscode.l10n.t('Site')}</dt><dd>${escapeHtml(alert.site)}</dd></div>` : ''}
          ${alert.startsAt ? `<div><dt>${vscode.l10n.t('Started')}</dt><dd>${escapeHtml(new Date(alert.startsAt).toLocaleString())}</dd></div>` : ''}
        </dl>
      </li>`,
      );
      return healthGroup(severity, rows, '');
    })
    .join('');
}

export function renderTunnelDetails(site: string, result: HealthResult<Tunnel[]>): string {
  const title = vscode.l10n.t('Live tunnel status');
  const states = {
    up: vscode.l10n.t('Up'),
    down: vscode.l10n.t('Down'),
    degraded: vscode.l10n.t('Degraded'),
    unknown: vscode.l10n.t('Unknown'),
  };
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <title>${title}</title><style>${getWebviewBaseStyles()}${tenantHealthStyles}
    main { padding: 20px; max-width: 760px; margin: auto; overflow-wrap: anywhere; }
  </style></head><body><main>
  <h1>${title}</h1><p>${escapeHtml(site)}</p>
  ${renderHealth(result, (tunnels) =>
    tunnels.length
      ? `<ul class="health-list">${tunnels
          .map(
            (tunnel) =>
              `<li class="health-row-heading"><strong>${escapeHtml(tunnel.regionalEdge)}</strong><span>${states[tunnel.state]}</span></li>`,
          )
          .join('')}</ul>`
      : empty(vscode.l10n.t('No live Regional Edge tunnels reported.')),
  )}
  </main></body></html>`;
}

export const tenantHealthStyles = `
  .tenant-health { overflow-wrap: anywhere; }
  .tenant-health-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); gap: 20px; }
  .tenant-health :is(h2, h3) { margin: 0 0 10px; }
  .health-group, .health-list { border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
  .health-group { margin-bottom: 8px; }
  .health-group > summary { padding: 8px 12px; cursor: pointer; }
  .health-group > summary:hover { background: var(--vscode-list-hoverBackground); }
  .health-count { margin-inline-start: 4px; color: var(--vscode-descriptionForeground); }
  .health-list { list-style: none; padding: 0; margin: 0; }
  .health-group > .health-list { border: 0; }
  .health-list > li { padding: 10px 12px; border-top: 1px solid var(--vscode-panel-border); }
  .health-list > li:first-child { border-top: 0; }
  .health-group > .health-list > li:first-child { border-top: 1px solid var(--vscode-panel-border); }
  .health-row-heading { display: flex; gap: 4px 10px; flex-wrap: wrap; align-items: baseline; justify-content: space-between; }
  .health-fields { margin: 4px 0 0; }
  .health-fields dt { display: inline; color: var(--vscode-descriptionForeground); margin-inline-end: 6px; }
  .health-fields dd { display: inline; margin: 0; }
  .health-message { margin: 8px 12px; color: var(--vscode-descriptionForeground); }
`;
