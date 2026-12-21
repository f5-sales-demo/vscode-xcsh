// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

/**
 * Public F5 status and authenticated tenant health.
 */

import * as vscode from 'vscode';
import {
  CloudStatusClient,
  type Component,
  type ComponentStatus,
  extractSiteCode,
  getIncidentStatusText,
  getStatusDisplayText,
  type Incident,
  isPoP,
  type ScheduledMaintenance,
  type SummaryResponse,
} from '../api/cloudStatus';
import { geocodeLocation } from '../api/geocoder';
import { type Coordinates, formatCoordinates, getPopCoordinates } from '../api/popCoordinates';
import {
  type FiringAlert,
  loadFiringAlerts,
  loadSiteInventory,
  loadTunnels,
  MalformedHealthResponse,
  matchRegionalEdge,
  type RegionalEdge,
  type SiteInventory,
} from '../api/tenantHealth';
import type { ContextManager } from '../config/contextManager';
import { activeContextLocator, type XCSHContext } from '../config/contextTypes';
import { escapeHtml, getNonce, getWebviewBaseStyles } from '../utils/panelBaseStyles';
import { getToolbarIconSvg } from '../utils/xcshIcons';
import {
  type HealthResult,
  readHealth,
  regionalEdgeFields,
  renderAlerts,
  renderHealth,
  renderInventory,
  renderTunnelDetails,
  tenantHealthStyles,
} from './tenantHealthContent';

interface PublicStatus {
  summary: SummaryResponse;
  banner: string;
  html: string;
}

interface HealthReport {
  scope: XCSHContext;
  requests: AbortController;
  publicStatus: HealthResult<PublicStatus>;
  inventory: HealthResult<SiteInventory>;
  alerts: HealthResult<FiringAlert[]>;
  inventoryRequest?: Promise<HealthResult<SiteInventory>>;
}

function sameTenant(a: XCSHContext, b: XCSHContext): boolean {
  return (
    activeContextLocator(a) === activeContextLocator(b) &&
    a.delegatedTenant?.routeName === b.delegatedTenant?.routeName &&
    a.apiToken === b.apiToken
  );
}

export class CloudStatusDashboardProvider implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private scope?: XCSHContext;
  private report?: HealthReport;
  private readonly tenantDetails = new Map<vscode.WebviewPanel, XCSHContext>();
  private readonly client = new CloudStatusClient();
  private readonly selectionListener: vscode.Disposable;

  constructor(private readonly contextManager: ContextManager) {
    this.selectionListener = contextManager.onDidChangeContext(() => void this.updateScope());
  }

  async showDashboard(expected?: XCSHContext): Promise<void> {
    const active = await this.contextManager.getActiveContext();
    if (!active || (expected && active !== expected) || !this.isSelected(active)) {
      return;
    }
    if (this.panel && this.scope && sameTenant(this.scope, active)) {
      this.scope = active;
      this.panel.reveal(vscode.ViewColumn.One);
      await this.refresh();
      return;
    }

    this.panel?.dispose();
    const panel = vscode.window.createWebviewPanel(
      'cloudStatusDashboard',
      vscode.l10n.t('Platform Health'),
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] },
    );
    this.panel = panel;
    this.scope = active;

    panel.onDidDispose(() => {
      if (this.panel === panel) {
        this.panel = undefined;
        this.scope = undefined;
        this.report?.requests.abort();
        this.report = undefined;
      }
    });
    panel.webview.onDidReceiveMessage(async (value: unknown) => {
      if (this.panel !== panel || !value || typeof value !== 'object' || !this.contextManager.isSessionActivated()) {
        return;
      }
      const { command, kind, id } = value as Record<string, unknown>;
      if (command === 'ready') {
        this.publishReport('publicStatus');
        this.publishReport('inventory');
        this.publishReport('alerts');
      } else if (command === 'refresh') {
        await this.refresh();
      } else if (command === 'openExternal') {
        await vscode.env.openExternal(vscode.Uri.parse('https://www.f5cloudstatus.com'));
      } else if (command === 'details' && typeof id === 'string') {
        await this.openDetails(kind, id);
      }
    });

    panel.webview.html = this.getWebviewContent(panel.webview);
    await this.refresh();
  }

  private async updateScope(): Promise<void> {
    const active = await this.contextManager.getActiveContext();
    const verified = active && this.isSelected(active) ? active : undefined;
    for (const [detail, boundScope] of this.tenantDetails) {
      if (boundScope !== verified) {
        detail.dispose();
      }
    }
    const { panel, scope } = this;
    if (!panel || !scope || scope === verified) {
      return;
    }
    if (verified && sameTenant(scope, verified)) {
      this.scope = verified;
      await this.refresh();
    } else {
      panel.dispose();
    }
  }

  private isSelected(scope: XCSHContext): boolean {
    try {
      this.contextManager.assertActiveContext(scope);
      return this.contextManager.isSessionActivated();
    } catch {
      return false;
    }
  }

  private publishReport(section: 'publicStatus' | 'inventory' | 'alerts'): void {
    const { panel, report } = this;
    if (!panel || !report || !this.isSelected(report.scope)) {
      return;
    }
    if (section === 'publicStatus') {
      const status = report.publicStatus;
      const html = status.status === 'ready' ? status.data.html : '';
      const banner = renderHealth(status, (data) => data.banner);
      void panel.webview.postMessage({ section, html, banner });
      return;
    }
    const html =
      section === 'inventory'
        ? renderHealth(report.inventory, renderInventory)
        : renderHealth(report.alerts, renderAlerts);
    void panel.webview.postMessage({ section, html });
  }

  async refresh(): Promise<void> {
    const { scope, panel } = this;
    if (!panel || !scope || !this.isSelected(scope)) {
      return;
    }
    this.report?.requests.abort();
    const requests = new AbortController();
    const report: HealthReport = {
      scope,
      requests,
      publicStatus: { status: 'loading' },
      inventory: { status: 'loading' },
      alerts: { status: 'loading' },
    };
    this.report = report;
    const current = () => this.report === report && this.isSelected(scope);
    this.publishReport('publicStatus');
    this.publishReport('inventory');
    this.publishReport('alerts');

    const client = this.contextManager.getClient(scope.name, scope);
    const inventorySignal = AbortSignal.any([requests.signal, AbortSignal.timeout(15000)]);
    const alertSignal = AbortSignal.any([requests.signal, AbortSignal.timeout(15000)]);
    this.client.clearCache();
    const publicStatus = readHealth(async () => {
      const summary = await this.client.getSummary();
      try {
        return { summary, banner: this.renderPublicBanner(summary), html: this.renderPublicStatus(summary) };
      } catch {
        throw new MalformedHealthResponse();
      }
    }, requests.signal);
    report.inventoryRequest = readHealth(async () => loadSiteInventory(await client, inventorySignal), inventorySignal);
    const alerts = readHealth(async () => loadFiringAlerts(await client, alertSignal), alertSignal);
    await Promise.all([
      publicStatus.then((result) => {
        if (current()) {
          report.publicStatus = result;
          this.publishReport('publicStatus');
        }
      }),
      report.inventoryRequest.then((result) => {
        if (current()) {
          report.inventory = result;
          this.publishReport('inventory');
        }
      }),
      alerts.then((result) => {
        if (current()) {
          report.alerts = result;
          this.publishReport('alerts');
        }
      }),
    ]);
  }

  private async openDetails(kind: unknown, id: string): Promise<void> {
    const report = this.report;
    if (!report || !this.isSelected(report.scope)) {
      return;
    }
    if (kind === 'tunnels' && report.inventory.status === 'ready') {
      const inventory = report.inventory.data;
      const site = inventory.customerEdges.find((item) => item.name === id);
      if (site) {
        await this.showTunnelDetails(report.scope, site.name, inventory.regionalEdges);
      }
      return;
    }
    if (report.publicStatus.status !== 'ready') {
      return;
    }
    const summary = report.publicStatus.data.summary;
    if (kind === 'component') {
      const component = summary.components.find((item) => item.id === id && !item.group);
      if (component) {
        await (isPoP(component) ? this.showPoPDetails(component, report) : this.showComponentDetails(component));
      }
    } else if (kind === 'incident') {
      const incident = summary.incidents.find((item) => item.id === id);
      if (incident) {
        this.showIncidentDetails(incident);
      }
    } else if (kind === 'maintenance') {
      const maintenance = summary.scheduled_maintenances.find((item) => item.id === id);
      if (maintenance) {
        this.showMaintenanceDetails(maintenance);
      }
    }
  }

  /**
   * Get status color class
   */
  private getStatusColor(status: ComponentStatus): string {
    switch (status) {
      case 'operational':
        return 'status-operational';
      case 'degraded_performance':
        return 'status-degraded';
      case 'partial_outage':
        return 'status-partial';
      case 'major_outage':
        return 'status-major';
      case 'under_maintenance':
        return 'status-maintenance';
      default:
        return '';
    }
  }

  /**
   * Get impact color class
   */
  private getImpactColor(impact: string): string {
    switch (impact) {
      case 'none':
        return 'impact-none';
      case 'minor':
        return 'impact-minor';
      case 'major':
        return 'impact-major';
      case 'critical':
        return 'impact-critical';
      case 'maintenance':
        return 'impact-maintenance';
      default:
        return '';
    }
  }

  /**
   * Get worst status from a group of components
   */
  private getWorstStatus(components: Component[]): ComponentStatus {
    const statusPriority: ComponentStatus[] = [
      'major_outage',
      'partial_outage',
      'degraded_performance',
      'under_maintenance',
      'operational',
    ];

    for (const status of statusPriority) {
      if (components.some((c) => c.status === status)) {
        return status;
      }
    }
    return 'operational';
  }

  private renderPublicStatus(summary: SummaryResponse): string {
    // Group components by their group_id
    const groups = new Map<string, Component>();
    const componentsByGroup = new Map<string, Component[]>();
    const standaloneComponents: Component[] = [];

    for (const component of summary.components) {
      if (component.group) {
        groups.set(component.id, component);
        componentsByGroup.set(component.id, []);
      }
    }

    for (const component of summary.components) {
      if (!component.group) {
        if (component.group_id && componentsByGroup.has(component.group_id)) {
          componentsByGroup.get(component.group_id)?.push(component);
        } else {
          standaloneComponents.push(component);
        }
      }
    }

    // Build component groups HTML
    const groupsHtml = Array.from(groups.entries())
      .map(([groupId, group]) => {
        const children = componentsByGroup.get(groupId) || [];
        if (children.length === 0) {
          return '';
        }
        const worstStatus = this.getWorstStatus(children);
        return this.renderComponentGroup(group, children, worstStatus);
      })
      .filter((html) => html)
      .join('\n');

    // Build standalone components HTML
    const standaloneHtml = standaloneComponents.map((c) => this.renderComponent(c)).join('\n');

    // Build incidents HTML
    const unresolvedIncidents = summary.incidents.filter((i) => i.status !== 'resolved');
    const incidentsHtml =
      unresolvedIncidents.length > 0
        ? `
        <div class="section">
          <h2 class="section-title incident-title">
            <span class="incident-icon"></span>
            ${vscode.l10n.t('Active Incidents')} (${unresolvedIncidents.length})
          </h2>
          <div class="incidents-list">
            ${unresolvedIncidents.map((i) => this.renderIncident(i)).join('\n')}
          </div>
        </div>
      `
        : '';

    // Build maintenance HTML
    const activeMaintenance = summary.scheduled_maintenances.filter((m) => m.status !== 'completed');
    const maintenanceHtml =
      activeMaintenance.length > 0
        ? `
        <div class="section">
          <h2 class="section-title maintenance-title">
            <span class="maintenance-icon"></span>
            ${vscode.l10n.t('Scheduled Maintenance')} (${activeMaintenance.length})
          </h2>
          <div class="maintenance-list">
            ${activeMaintenance.map((m) => this.renderMaintenance(m)).join('\n')}
          </div>
        </div>
      `
        : '';

    return `
  <div class="container">
    <!-- Components Section -->
    <div class="section">
      <h2 class="section-title">${vscode.l10n.t('Service Status')}</h2>
      <div class="component-groups">
        ${groupsHtml}
        ${standaloneHtml}
      </div>
    </div>

    <!-- Incidents Section -->
    ${incidentsHtml}

    <!-- Maintenance Section -->
    ${maintenanceHtml}

    <!-- Empty State -->
    ${
      unresolvedIncidents.length === 0 && activeMaintenance.length === 0
        ? `<div class="empty-state"><span class="check-icon"></span>${vscode.l10n.t('No active incidents or scheduled maintenance')}</div>`
        : ''
    }
  </div>`;
  }

  private renderPublicBanner(summary: SummaryResponse): string {
    // Overall status banner
    const overallStatus = summary.status;
    const statusBannerClass =
      overallStatus.indicator === 'none' ? 'banner-operational' : `banner-${overallStatus.indicator}`;

    return `
  <!-- Status Banner -->
  <div class="status-banner ${escapeHtml(statusBannerClass)}">
    <span class="status-indicator"></span>
    <span class="status-text">${escapeHtml(overallStatus.description)}</span>
    <span class="updated-at">Updated: ${new Date(summary.page.updated_at).toLocaleString()}</span>
  </div>`;
  }

  private getWebviewContent(webview: vscode.Webview): string {
    const nonce = getNonce();
    const cspSource = webview.cspSource;
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${cspSource};">
  <title>${vscode.l10n.t('Platform Health')}</title>
  <style>${this.getStyles()}</style>
</head>
<body>
  <!-- Toolbar -->
  <div class="toolbar">
    <div class="toolbar-left">
      ${getToolbarIconSvg('observability')}
      <span class="title">${vscode.l10n.t('Platform Health')}</span>
    </div>
    <div class="toolbar-right">
      <button class="btn btn-secondary" id="openExternal">
        <span class="external-icon"></span>
        ${vscode.l10n.t('Open in Browser')}
      </button>
      <button class="btn btn-primary" id="refresh">
        <span class="refresh-icon"></span>
        ${vscode.l10n.t('Refresh')}
      </button>
    </div>
  </div>

  <div id="publicBanner" aria-live="polite"></div>
  <section class="container tenant-health" aria-labelledby="tenant-health-title">
    <h2 id="tenant-health-title">${vscode.l10n.t('Tenant health')}</h2>
    <div class="tenant-health-grid">
      <div><h3>${vscode.l10n.t('Site inventory')}</h3><div id="inventory" aria-live="polite"></div></div>
      <div><h3>${vscode.l10n.t('Firing alerts')}</h3><div id="alerts" aria-live="polite"></div></div>
    </div>
  </section>
  <div id="publicStatus"></div>
  <script nonce="${nonce}">${this.getScript()}</script>
</body>
</html>`;
  }

  /**
   * Render a component group (collapsible)
   */
  private renderComponentGroup(group: Component, children: Component[], worstStatus: ComponentStatus): string {
    const statusClass = this.getStatusColor(worstStatus);
    const componentsHtml = children
      .sort((a, b) => a.position - b.position)
      .map((c) => this.renderComponent(c))
      .join('\n');

    return `
      <div class="component-group" data-expanded="true">
        <div class="group-header ${statusClass}">
          <span class="expand-icon"></span>
          <span class="group-name">${escapeHtml(group.name)}</span>
          <span class="group-status">${getStatusDisplayText(worstStatus)}</span>
          <span class="component-count">${children.length} components</span>
        </div>
        <div class="group-children">
          ${componentsHtml}
        </div>
      </div>
    `;
  }

  /**
   * Render a single component
   */
  private renderComponent(component: Component): string {
    const statusClass = this.getStatusColor(component.status);
    return `
      <div class="component ${statusClass}">
        <span class="component-indicator"></span>
        <button type="button" class="component-name detail-link" data-health-detail="component" data-detail-id="${escapeHtml(component.id)}">${escapeHtml(component.name)}</button>
        <span class="component-status">${getStatusDisplayText(component.status)}</span>
      </div>
    `;
  }

  /**
   * Render an incident
   */
  private renderIncident(incident: Incident): string {
    const impactClass = this.getImpactColor(incident.impact);
    const startedAt = new Date(incident.started_at).toLocaleString();
    const latestUpdate = incident.incident_updates[0];
    const affectedComponents = incident.components.map((c) => c.name).join(', ');

    return `
      <div class="incident ${impactClass}">
        <div class="incident-header">
          <span class="incident-indicator"></span>
          <span class="incident-name">${escapeHtml(incident.name)}</span>
          <span class="incident-status">${getIncidentStatusText(incident.status)}</span>
        </div>
        <div class="incident-details">
          <div class="incident-meta">
            <span class="meta-item"><strong>${vscode.l10n.t('Impact:')}</strong> ${escapeHtml(incident.impact)}</span>
            <span class="meta-item"><strong>${vscode.l10n.t('Started:')}</strong> ${startedAt}</span>
          </div>
          ${affectedComponents ? `<div class="affected"><strong>${vscode.l10n.t('Affected:')}</strong> ${escapeHtml(affectedComponents)}</div>` : ''}
          ${latestUpdate ? `<div class="latest-update"><strong>${vscode.l10n.t('Latest Update:')}</strong> ${escapeHtml(latestUpdate.body)}</div>` : ''}
        </div>
        <button type="button" class="incident-link detail-link" data-health-detail="incident" data-detail-id="${escapeHtml(incident.id)}">${vscode.l10n.t('View Details')}</button>
      </div>
    `;
  }

  /**
   * Render a scheduled maintenance
   */
  private renderMaintenance(maintenance: ScheduledMaintenance): string {
    const scheduledFor = new Date(maintenance.scheduled_for).toLocaleString();
    const scheduledUntil = new Date(maintenance.scheduled_until).toLocaleString();
    const affectedComponents = maintenance.components.map((c) => c.name).join(', ');

    return `
      <div class="maintenance">
        <div class="maintenance-header">
          <span class="maintenance-indicator"></span>
          <span class="maintenance-name">${escapeHtml(maintenance.name)}</span>
          <span class="maintenance-status">${getIncidentStatusText(maintenance.status)}</span>
        </div>
        <div class="maintenance-details">
          <div class="maintenance-meta">
            <span class="meta-item"><strong>${vscode.l10n.t('Scheduled:')}</strong> ${scheduledFor} - ${scheduledUntil}</span>
          </div>
          ${affectedComponents ? `<div class="affected"><strong>${vscode.l10n.t('Affected:')}</strong> ${escapeHtml(affectedComponents)}</div>` : ''}
        </div>
        <button type="button" class="maintenance-link detail-link" data-health-detail="maintenance" data-detail-id="${escapeHtml(maintenance.id)}">${vscode.l10n.t('View Details')}</button>
      </div>
    `;
  }

  /**
   * Get CSS styles
   */
  private getStyles(): string {
    return `
    ${getWebviewBaseStyles()}
    ${tenantHealthStyles}

    body {
      line-height: 1.5;
    }

    /* Toolbar overrides */
    .btn {
      display: flex;
      align-items: center;
      gap: 6px;
      font-weight: 500;
    }

    .btn-primary {
      background: white;
      color: var(--f5-brand-red);
      border: none;
      border-radius: 4px;
      padding: 4px 12px;
      cursor: pointer;
      font-size: 12px;
      transition: background 0.2s;
    }

    .btn-primary:hover {
      background: #f0f0f0;
    }

    /* Icons */
    .refresh-icon::before { content: "\\21BB"; font-size: 14px; }
    .external-icon::before { content: "\\2197"; font-size: 14px; }
    .expand-icon::before { content: "\\25BC"; font-size: 10px; transition: transform 0.15s; }
    .check-icon::before { content: "\\2713"; font-size: 24px; color: #73c991; }
    .incident-icon::before { content: "\\26A0"; font-size: 16px; }
    .maintenance-icon::before { content: "\\1F527"; font-size: 16px; }

    [data-expanded="false"] .expand-icon::before {
      transform: rotate(-90deg);
    }

    /* Status Banner */
    .status-banner {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 16px 24px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }

    .banner-operational { background: rgba(115, 201, 145, 0.15); }
    .banner-minor { background: rgba(204, 167, 0, 0.15); }
    .banner-major { background: rgba(241, 76, 76, 0.15); }
    .banner-critical { background: rgba(241, 76, 76, 0.25); }
    .banner-maintenance { background: rgba(0, 122, 204, 0.15); }

    .status-indicator {
      width: 12px;
      height: 12px;
      border-radius: 50%;
    }

    .banner-operational .status-indicator { background: #73c991; }
    .banner-minor .status-indicator { background: #cca700; }
    .banner-major .status-indicator { background: #f14c4c; }
    .banner-critical .status-indicator { background: #f14c4c; }
    .banner-maintenance .status-indicator { background: #007acc; }

    .status-text {
      overflow-wrap: anywhere;
      font-weight: 600;
      flex: 1;
    }

    .updated-at {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
    }

    /* Container */
    .container {
      padding: 24px;
      max-width: 1200px;
      margin: 0 auto;
    }

    /* Sections */
    .section {
      margin-bottom: 32px;
    }

    .section-title {
      font-size: 18px;
      font-weight: 600;
      margin-bottom: 16px;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .incident-title { color: #f14c4c; }
    .maintenance-title { color: #007acc; }

    /* Component Groups */
    .component-groups {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .component-group {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      overflow: hidden;
    }

    .group-header {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 12px 16px;
      cursor: pointer;
      transition: background 0.15s;
    }

    .group-header:hover {
      background: var(--vscode-list-hoverBackground);
    }

    .group-name {
      font-weight: 600;
      flex: 1;
    }

    .group-status {
      font-size: 12px;
      padding: 2px 8px;
      border-radius: 4px;
    }

    .component-count {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
    }

    .group-children {
      border-top: 1px solid var(--vscode-panel-border);
    }

    [data-expanded="false"] .group-children {
      display: none;
    }

    /* Components */
    .component {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 10px 16px 10px 32px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }

    .component:last-child {
      border-bottom: none;
    }

    .component-indicator {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      flex-shrink: 0;
    }

    .component-name {
      flex: 1;
    }

    .component-status {
      font-size: 12px;
      padding: 2px 8px;
      border-radius: 4px;
    }

    /* Status Colors */
    .status-operational .component-indicator,
    .status-operational .group-header .component-indicator { background: #73c991; }
    .status-operational .group-status,
    .status-operational .component-status { background: rgba(115, 201, 145, 0.2); color: #73c991; }

    .status-degraded .component-indicator { background: #cca700; }
    .status-degraded .group-status,
    .status-degraded .component-status { background: rgba(204, 167, 0, 0.2); color: #cca700; }

    .status-partial .component-indicator { background: #f0883e; }
    .status-partial .group-status,
    .status-partial .component-status { background: rgba(240, 136, 62, 0.2); color: #f0883e; }

    .status-major .component-indicator { background: #f14c4c; }
    .status-major .group-status,
    .status-major .component-status { background: rgba(241, 76, 76, 0.2); color: #f14c4c; }

    .status-maintenance .component-indicator { background: #007acc; }
    .status-maintenance .group-status,
    .status-maintenance .component-status { background: rgba(0, 122, 204, 0.2); color: #007acc; }

    /* Incidents */
    .incidents-list, .maintenance-list {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .incident, .maintenance {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      padding: 16px;
    }

    .incident-header, .maintenance-header {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 12px;
    }

    .incident-indicator {
      width: 10px;
      height: 10px;
      border-radius: 50%;
    }

    .impact-none .incident-indicator { background: #73c991; }
    .impact-minor .incident-indicator { background: #cca700; }
    .impact-major .incident-indicator { background: #f0883e; }
    .impact-critical .incident-indicator { background: #f14c4c; }
    .impact-maintenance .incident-indicator { background: #007acc; }

    .incident-name, .maintenance-name {
      font-weight: 600;
      flex: 1;
    }

    .incident-status, .maintenance-status {
      font-size: 12px;
      padding: 2px 8px;
      border-radius: 4px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }

    .incident-details, .maintenance-details {
      font-size: 13px;
      color: var(--vscode-descriptionForeground);
    }

    .incident-meta, .maintenance-meta {
      display: flex;
      gap: 16px;
      margin-bottom: 8px;
    }

    .affected, .latest-update {
      margin-top: 8px;
      padding: 8px;
      background: var(--vscode-textCodeBlock-background);
      border-radius: 4px;
    }

    .detail-link {
      padding: 0;
      border: 0;
      background: transparent;
      text-align: start;
      font: inherit;
      color: var(--vscode-textLink-foreground);
      cursor: pointer;
    }

    .detail-link:hover { text-decoration: underline; }

    .incident-link, .maintenance-link {
      display: inline-block;
      margin-top: 12px;
      color: var(--vscode-textLink-foreground);
      text-decoration: none;
    }

    .incident-link:hover, .maintenance-link:hover {
      text-decoration: underline;
    }

    .maintenance-indicator {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: #007acc;
    }

    /* Empty State */
    .empty-state {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 48px;
      text-align: center;
      color: var(--vscode-descriptionForeground);
    }

    @media (max-width: 520px) {
      .toolbar, .status-banner, .group-header, .component, .incident-meta, .maintenance-meta { flex-wrap: wrap; }
      .container { padding: 16px; }
    }

    /* Scrollbar */
    ::-webkit-scrollbar {
      width: 10px;
    }

    ::-webkit-scrollbar-track {
      background: transparent;
    }

    ::-webkit-scrollbar-thumb {
      background: var(--vscode-scrollbarSlider-background);
      border-radius: 5px;
    }

    ::-webkit-scrollbar-thumb:hover {
      background: var(--vscode-scrollbarSlider-hoverBackground);
    }
    `;
  }

  /**
   * Get JavaScript for interactivity
   */
  private getScript(): string {
    return `
    (function() {
      const vscode = acquireVsCodeApi();

      const sections = ['publicStatus', 'inventory', 'alerts'];
      window.addEventListener('message', ({ data }) => {
        if (data && sections.includes(data.section) && typeof data.html === 'string') {
          document.getElementById(data.section).innerHTML = data.html;
          if (data.section === 'publicStatus' && typeof data.banner === 'string') {
            document.getElementById('publicBanner').innerHTML = data.banner;
          }
        }
      });

      document.getElementById('refresh').addEventListener('click', () => vscode.postMessage({ command: 'refresh' }));
      document.getElementById('openExternal').addEventListener('click', () => vscode.postMessage({ command: 'openExternal' }));
      document.addEventListener('click', (event) => {
        const button = event.target.closest('[data-health-detail]');
        if (button) {
          vscode.postMessage({ command: 'details', kind: button.dataset.healthDetail, id: button.dataset.detailId });
        }
        const group = event.target.closest('.group-header')?.closest('.component-group');
        if (group) {
          group.dataset.expanded = group.dataset.expanded === 'true' ? 'false' : 'true';
        }
      });
      vscode.postMessage({ command: 'ready' });
    })();
    `;
  }

  /**
   * Show maintenance details in a WebView panel
   */
  showMaintenanceDetails(maintenance: ScheduledMaintenance): void {
    const panel = vscode.window.createWebviewPanel(
      'maintenanceDetails',
      `Maintenance: ${maintenance.name}`,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [],
      },
    );

    panel.webview.html = this.getMaintenanceDetailsContent(maintenance, panel.webview);

    panel.webview.onDidReceiveMessage(async (message: { command: string }) => {
      switch (message.command) {
        case 'openExternal':
          await vscode.env.openExternal(vscode.Uri.parse(maintenance.shortlink));
          break;
      }
    });
  }

  /**
   * Generate HTML content for maintenance details
   */
  private getMaintenanceDetailsContent(maintenance: ScheduledMaintenance, webview: vscode.Webview): string {
    const nonce = getNonce();
    const cspSource = webview.cspSource;
    const scheduledFor = new Date(maintenance.scheduled_for).toLocaleString();
    const scheduledUntil = new Date(maintenance.scheduled_until).toLocaleString();
    const createdAt = new Date(maintenance.created_at).toLocaleString();
    const updatedAt = new Date(maintenance.updated_at).toLocaleString();
    const affectedComponents = maintenance.components.map((c) => c.name);

    // Build updates timeline
    const updatesHtml = maintenance.incident_updates
      .map((update) => {
        const updateTime = new Date(update.created_at).toLocaleString();
        return `
          <div class="update">
            <div class="update-header">
              <span class="update-status status-${update.status}">${escapeHtml(update.status)}</span>
              <span class="update-time">${updateTime}</span>
            </div>
            <div class="update-body">${escapeHtml(update.body)}</div>
          </div>
        `;
      })
      .join('\n');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${cspSource};">
  <title>${vscode.l10n.t('Maintenance Details')}</title>
  <style>${this.getMaintenanceStyles()}</style>
</head>
<body>
  <div class="toolbar">
    <div class="toolbar-left">
      ${getToolbarIconSvg('shared-configuration')}
      <span class="title">${vscode.l10n.t('Scheduled Maintenance')}</span>
    </div>
    <div class="toolbar-right">
      <button class="btn btn-secondary" id="openExternal">
        <span class="external-icon"></span>
        ${vscode.l10n.t('Open in Browser')}
      </button>
    </div>
  </div>
  <div class="container">
    <div class="maintenance-header">
      <div class="maintenance-icon"></div>
      <h1 class="maintenance-title">${escapeHtml(maintenance.name)}</h1>
      <span class="status-badge status-${maintenance.status}">${getIncidentStatusText(maintenance.status)}</span>
    </div>

    <div class="info-grid">
      <div class="info-card">
        <h3>${vscode.l10n.t('Schedule')}</h3>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Start:')}</span>
          <span class="value">${scheduledFor}</span>
        </div>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('End:')}</span>
          <span class="value">${scheduledUntil}</span>
        </div>
      </div>

      <div class="info-card">
        <h3>${vscode.l10n.t('Details')}</h3>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Impact:')}</span>
          <span class="value impact-${maintenance.impact}">${maintenance.impact}</span>
        </div>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Created:')}</span>
          <span class="value">${createdAt}</span>
        </div>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Updated:')}</span>
          <span class="value">${updatedAt}</span>
        </div>
      </div>
    </div>

    ${
      affectedComponents.length > 0
        ? `
    <div class="section">
      <h2>${vscode.l10n.t('Affected Components')}</h2>
      <div class="components-list">
        ${affectedComponents.map((c) => `<span class="component-badge">${escapeHtml(c)}</span>`).join('\n')}
      </div>
    </div>
    `
        : ''
    }

    ${
      maintenance.incident_updates.length > 0
        ? `
    <div class="section">
      <h2>${vscode.l10n.t('Updates Timeline')}</h2>
      <div class="updates-list">
        ${updatesHtml}
      </div>
    </div>
    `
        : ''
    }
  </div>
  <script nonce="${nonce}">
    (function() {
      const vscode = acquireVsCodeApi();
      document.getElementById('openExternal')?.addEventListener('click', () => {
        vscode.postMessage({ command: 'openExternal' });
      });
    })();
  </script>
</body>
</html>`;
  }

  /**
   * Get CSS styles for maintenance details view
   */
  private getMaintenanceStyles(): string {
    return `
    ${getWebviewBaseStyles()}

    body {
      line-height: 1.5;
    }
    .toolbar {
      position: sticky;
      top: 0;
      z-index: 100;
    }
    .external-icon::before {
      content: "↗";
    }
    .container {
      max-width: 900px;
      margin: 0 auto;
      padding: 24px;
    }
    .maintenance-header {
      display: flex;
      align-items: center;
      gap: 16px;
      margin-bottom: 24px;
      flex-wrap: wrap;
    }
    .maintenance-icon {
      width: 48px;
      height: 48px;
      background: var(--vscode-charts-blue);
      border-radius: 8px;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .maintenance-icon::before {
      content: "🔧";
      font-size: 24px;
    }
    .maintenance-title {
      font-size: 24px;
      font-weight: 600;
      flex: 1;
      min-width: 200px;
    }
    .status-badge {
      padding: 6px 12px;
      border-radius: 16px;
      font-size: 12px;
      font-weight: 500;
      text-transform: capitalize;
    }
    .status-scheduled {
      background: var(--vscode-charts-blue);
      color: white;
    }
    .status-in_progress {
      background: var(--vscode-charts-yellow);
      color: black;
    }
    .status-verifying {
      background: var(--vscode-charts-orange);
      color: white;
    }
    .status-completed {
      background: var(--vscode-charts-green);
      color: white;
    }
    .info-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 16px;
      margin-bottom: 24px;
    }
    .info-card {
      background: var(--vscode-editor-inactiveSelectionBackground);
      border-radius: 8px;
      padding: 16px;
    }
    .info-card h3 {
      font-size: 14px;
      font-weight: 600;
      margin-bottom: 12px;
      color: var(--vscode-foreground);
    }
    .info-item {
      display: flex;
      justify-content: space-between;
      padding: 8px 0;
      border-bottom: 1px solid var(--vscode-widget-border);
    }
    .info-item:last-child {
      border-bottom: none;
    }
    .label {
      color: var(--vscode-descriptionForeground);
    }
    .value {
      font-weight: 500;
    }
    .impact-none { color: var(--vscode-charts-green); }
    .impact-minor { color: var(--vscode-charts-yellow); }
    .impact-major { color: var(--vscode-charts-orange); }
    .impact-critical { color: var(--vscode-charts-red); }
    .impact-maintenance { color: var(--vscode-charts-blue); }
    .section {
      margin-bottom: 24px;
    }
    .section h2 {
      font-size: 16px;
      font-weight: 600;
      margin-bottom: 16px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--vscode-widget-border);
    }
    .components-list {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .component-badge {
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      padding: 4px 12px;
      border-radius: 12px;
      font-size: 12px;
    }
    .updates-list {
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .update {
      background: var(--vscode-editor-inactiveSelectionBackground);
      border-radius: 8px;
      padding: 16px;
      border-left: 3px solid var(--vscode-charts-blue);
    }
    .update-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 8px;
    }
    .update-status {
      padding: 2px 8px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 500;
      text-transform: capitalize;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .update-time {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
    }
    .update-body {
      color: var(--vscode-foreground);
      white-space: pre-wrap;
    }
    `;
  }

  /**
   * Show incident details in a WebView panel
   */
  showIncidentDetails(incident: Incident): void {
    const panel = vscode.window.createWebviewPanel(
      'incidentDetails',
      `Incident: ${incident.name}`,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [],
      },
    );

    panel.webview.html = this.getIncidentDetailsContent(incident, panel.webview);

    panel.webview.onDidReceiveMessage(async (message: { command: string }) => {
      switch (message.command) {
        case 'openExternal':
          await vscode.env.openExternal(vscode.Uri.parse(incident.shortlink));
          break;
      }
    });
  }

  /**
   * Generate HTML content for incident details
   */
  private getIncidentDetailsContent(incident: Incident, webview: vscode.Webview): string {
    const nonce = getNonce();
    const cspSource = webview.cspSource;
    const startedAt = new Date(incident.started_at).toLocaleString();
    const resolvedAt = incident.resolved_at ? new Date(incident.resolved_at).toLocaleString() : 'Ongoing';
    const createdAt = new Date(incident.created_at).toLocaleString();
    const updatedAt = new Date(incident.updated_at).toLocaleString();
    const affectedComponents = incident.components.map((c) => c.name);

    // Build updates timeline
    const updatesHtml = incident.incident_updates
      .map((update) => {
        const updateTime = new Date(update.created_at).toLocaleString();
        return `
          <div class="update">
            <div class="update-header">
              <span class="update-status status-${update.status}">${escapeHtml(update.status)}</span>
              <span class="update-time">${updateTime}</span>
            </div>
            <div class="update-body">${escapeHtml(update.body)}</div>
          </div>
        `;
      })
      .join('\n');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${cspSource};">
  <title>${vscode.l10n.t('Incident Details')}</title>
  <style>${this.getMaintenanceStyles()}
    .incident-icon::before {
      content: "⚠️";
      font-size: 24px;
    }
    .status-investigating {
      background: var(--vscode-charts-orange);
      color: white;
    }
    .status-identified {
      background: var(--vscode-charts-yellow);
      color: black;
    }
    .status-monitoring {
      background: var(--vscode-charts-blue);
      color: white;
    }
    .status-resolved {
      background: var(--vscode-charts-green);
      color: white;
    }
    .status-postmortem {
      background: var(--vscode-descriptionForeground);
      color: var(--vscode-editor-background);
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <div class="toolbar-left">
      ${getToolbarIconSvg('audit-logs-and-alerts')}
      <span class="title">${vscode.l10n.t('Active Incident')}</span>
    </div>
    <div class="toolbar-right">
      <button class="btn btn-secondary" id="openExternal">
        <span class="external-icon"></span>
        ${vscode.l10n.t('Open in Browser')}
      </button>
    </div>
  </div>
  <div class="container">
    <div class="maintenance-header">
      <div class="incident-icon"></div>
      <h1 class="maintenance-title">${escapeHtml(incident.name)}</h1>
      <span class="status-badge status-${incident.status}">${getIncidentStatusText(incident.status)}</span>
    </div>

    <div class="info-grid">
      <div class="info-card">
        <h3>${vscode.l10n.t('Timeline')}</h3>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Started:')}</span>
          <span class="value">${startedAt}</span>
        </div>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Resolved:')}</span>
          <span class="value">${resolvedAt}</span>
        </div>
      </div>

      <div class="info-card">
        <h3>${vscode.l10n.t('Details')}</h3>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Impact:')}</span>
          <span class="value impact-${incident.impact}">${incident.impact}</span>
        </div>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Created:')}</span>
          <span class="value">${createdAt}</span>
        </div>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Updated:')}</span>
          <span class="value">${updatedAt}</span>
        </div>
      </div>
    </div>

    ${
      affectedComponents.length > 0
        ? `
    <div class="section">
      <h2>${vscode.l10n.t('Affected Components')}</h2>
      <div class="components-list">
        ${affectedComponents.map((c) => `<span class="component-badge">${escapeHtml(c)}</span>`).join('\n')}
      </div>
    </div>
    `
        : ''
    }

    ${
      incident.incident_updates.length > 0
        ? `
    <div class="section">
      <h2>${vscode.l10n.t('Incident Updates')}</h2>
      <div class="updates-list">
        ${updatesHtml}
      </div>
    </div>
    `
        : ''
    }
  </div>
  <script nonce="${nonce}">
    (function() {
      const vscode = acquireVsCodeApi();
      document.getElementById('openExternal')?.addEventListener('click', () => {
        vscode.postMessage({ command: 'openExternal' });
      });
    })();
  </script>
</body>
</html>`;
  }

  /**
   * Show component details in a WebView panel
   */
  async showComponentDetails(component: Component): Promise<void> {
    const panel = vscode.window.createWebviewPanel(
      'componentDetails',
      `Service: ${component.name}`,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [],
      },
    );

    // Fetch related incidents for this component
    const relatedIncidents = await this.client.getIncidentsForComponent(component.id);

    panel.webview.html = this.getComponentDetailsContent(component, relatedIncidents, panel.webview);

    panel.webview.onDidReceiveMessage(async (message: { command: string }) => {
      switch (message.command) {
        case 'openExternal':
          await vscode.env.openExternal(vscode.Uri.parse('https://www.f5cloudstatus.com'));
          break;
      }
    });
  }

  /**
   * Generate HTML content for component details
   */
  private getComponentDetailsContent(component: Component, incidents: Incident[], webview: vscode.Webview): string {
    const nonce = getNonce();
    const cspSource = webview.cspSource;
    const createdAt = new Date(component.created_at).toLocaleString();
    const updatedAt = new Date(component.updated_at).toLocaleString();
    const startDate = component.start_date ? new Date(component.start_date).toLocaleDateString() : 'N/A';

    // Separate active and resolved incidents
    const activeIncidents = incidents.filter((i) => i.status !== 'resolved');
    const resolvedIncidents = incidents.filter((i) => i.status === 'resolved').slice(0, 10);

    // Build active incidents HTML
    const activeIncidentsHtml =
      activeIncidents.length > 0
        ? activeIncidents
            .map((incident) => {
              const startedAt = new Date(incident.started_at).toLocaleString();
              const latestUpdate = incident.incident_updates[0];
              return `
              <div class="incident-card active">
                <div class="incident-header">
                  <span class="incident-name">${escapeHtml(incident.name)}</span>
                  <span class="status-badge status-${incident.status}">${getIncidentStatusText(incident.status)}</span>
                </div>
                <div class="incident-meta">
                  <span class="impact impact-${incident.impact}">Impact: ${incident.impact}</span>
                  <span class="incident-time">Started: ${startedAt}</span>
                </div>
                ${latestUpdate ? `<div class="incident-update"><strong>Latest:</strong> ${escapeHtml(latestUpdate.body)}</div>` : ''}
              </div>
            `;
            })
            .join('\n')
        : `<div class="no-incidents">${vscode.l10n.t('No active incidents affecting this service')}</div>`;

    // Build resolved incidents HTML
    const resolvedIncidentsHtml =
      resolvedIncidents.length > 0
        ? resolvedIncidents
            .map((incident) => {
              const startedAt = new Date(incident.started_at).toLocaleString();
              const resolvedAt = incident.resolved_at ? new Date(incident.resolved_at).toLocaleString() : 'N/A';
              return `
              <div class="incident-card resolved">
                <div class="incident-header">
                  <span class="incident-name">${escapeHtml(incident.name)}</span>
                  <span class="status-badge status-resolved">Resolved</span>
                </div>
                <div class="incident-meta">
                  <span class="impact impact-${incident.impact}">Impact: ${incident.impact}</span>
                  <span class="incident-time">Started: ${startedAt} | Resolved: ${resolvedAt}</span>
                </div>
              </div>
            `;
            })
            .join('\n')
        : `<div class="no-incidents">${vscode.l10n.t('No recent resolved incidents')}</div>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${cspSource};">
  <title>${vscode.l10n.t('Service Details')}</title>
  <style>${this.getMaintenanceStyles()}
    .component-icon::before {
      content: "🔧";
      font-size: 24px;
    }
    .status-operational {
      background: var(--vscode-charts-green);
      color: white;
    }
    .status-degraded_performance {
      background: var(--vscode-charts-yellow);
      color: black;
    }
    .status-partial_outage {
      background: var(--vscode-charts-orange);
      color: white;
    }
    .status-major_outage {
      background: var(--vscode-charts-red);
      color: white;
    }
    .status-under_maintenance {
      background: var(--vscode-charts-blue);
      color: white;
    }
    .incident-card {
      background: var(--vscode-editor-inactiveSelectionBackground);
      border-radius: 8px;
      padding: 16px;
      margin-bottom: 12px;
      border-left: 3px solid var(--vscode-charts-blue);
    }
    .incident-card.active {
      border-left-color: var(--vscode-charts-orange);
    }
    .incident-card.resolved {
      border-left-color: var(--vscode-charts-green);
      opacity: 0.8;
    }
    .incident-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      margin-bottom: 8px;
      gap: 12px;
    }
    .incident-name {
      font-weight: 500;
      flex: 1;
    }
    .incident-meta {
      display: flex;
      gap: 16px;
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
      margin-bottom: 8px;
    }
    .incident-update {
      font-size: 13px;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      padding: 8px;
      border-radius: 4px;
      margin-top: 8px;
    }
    .no-incidents {
      color: var(--vscode-descriptionForeground);
      font-style: italic;
      padding: 12px;
    }
    .status-investigating {
      background: var(--vscode-charts-orange);
      color: white;
    }
    .status-identified {
      background: var(--vscode-charts-yellow);
      color: black;
    }
    .status-monitoring {
      background: var(--vscode-charts-blue);
      color: white;
    }
    .status-resolved {
      background: var(--vscode-charts-green);
      color: white;
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <div class="toolbar-left">
      ${getToolbarIconSvg('platform')}
      <span class="title">${vscode.l10n.t('Service Status')}</span>
    </div>
    <div class="toolbar-right">
      <button class="btn btn-secondary" id="openExternal">
        <span class="external-icon"></span>
        ${vscode.l10n.t('Open Status Page')}
      </button>
    </div>
  </div>
  <div class="container">
    <div class="maintenance-header">
      <div class="component-icon"></div>
      <h1 class="maintenance-title">${escapeHtml(component.name)}</h1>
      <span class="status-badge status-${component.status}">${getStatusDisplayText(component.status)}</span>
    </div>

    <div class="info-grid">
      <div class="info-card">
        <h3>${vscode.l10n.t('Status Information')}</h3>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Current Status:')}</span>
          <span class="value">${getStatusDisplayText(component.status)}</span>
        </div>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Last Updated:')}</span>
          <span class="value">${updatedAt}</span>
        </div>
      </div>

      <div class="info-card">
        <h3>${vscode.l10n.t('Service Details')}</h3>
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Service Start:')}</span>
          <span class="value">${startDate}</span>
        </div>
        <div class="info-item">
          <span class="label">Created:</span>
          <span class="value">${createdAt}</span>
        </div>
        ${
          component.description
            ? `
        <div class="info-item">
          <span class="label">Description:</span>
          <span class="value">${escapeHtml(component.description)}</span>
        </div>
        `
            : ''
        }
      </div>
    </div>

    <div class="section">
      <h2>${vscode.l10n.t('Active Incidents')} (${activeIncidents.length})</h2>
      <div class="incidents-list">
        ${activeIncidentsHtml}
      </div>
    </div>

    <div class="section">
      <h2>${vscode.l10n.t('Recent Incident History')}</h2>
      <div class="incidents-list">
        ${resolvedIncidentsHtml}
      </div>
    </div>
  </div>
  <script nonce="${nonce}">
    (function() {
      const vscode = acquireVsCodeApi();
      document.getElementById('openExternal')?.addEventListener('click', () => {
        vscode.postMessage({ command: 'openExternal' });
      });
    })();
  </script>
</body>
</html>`;
  }

  private trackTenantDetails(panel: vscode.WebviewPanel, scope: XCSHContext, requests: AbortController): void {
    this.tenantDetails.set(panel, scope);
    panel.onDidDispose(() => {
      this.tenantDetails.delete(panel);
      requests.abort();
    });
  }

  private async showTunnelDetails(scope: XCSHContext, site: string, regionalEdges: RegionalEdge[]): Promise<void> {
    const panel = vscode.window.createWebviewPanel(
      'tenantTunnelDetails',
      vscode.l10n.t('Live tunnel status'),
      vscode.ViewColumn.One,
      { enableScripts: false, localResourceRoots: [] },
    );
    const requests = new AbortController();
    this.trackTenantDetails(panel, scope, requests);
    panel.webview.html = renderTunnelDetails(site, { status: 'loading' });
    const signal = AbortSignal.any([requests.signal, AbortSignal.timeout(15000)]);
    const result = await readHealth(async () => {
      const client = await this.contextManager.getClient(scope.name, scope);
      return loadTunnels(client, site, regionalEdges, signal);
    }, signal);
    if (!requests.signal.aborted && this.isSelected(scope)) {
      panel.webview.html = renderTunnelDetails(site, result);
    }
  }

  /** Show public PoP details with optional Regional Edge enrichment. */
  async showPoPDetails(component: Component, report?: HealthReport): Promise<void> {
    const active = report?.scope ?? (await this.contextManager.getActiveContext());
    const scope = active && this.isSelected(active) ? active : undefined;
    const panel = vscode.window.createWebviewPanel('popDetails', `PoP: ${component.name}`, vscode.ViewColumn.One, {
      enableScripts: true,
      retainContextWhenHidden: false,
      localResourceRoots: [],
    });
    const requests = new AbortController();
    if (scope) {
      this.trackTenantDetails(panel, scope, requests);
    } else {
      panel.onDidDispose(() => requests.abort());
    }

    const siteCode = extractSiteCode(component.name);
    const incidents = this.client.getIncidentsForComponent(component.id).catch(() => []);
    let regionalEdge: RegionalEdge | undefined;
    if (scope && siteCode) {
      const signal = AbortSignal.any([requests.signal, AbortSignal.timeout(15000)]);
      const [summary, inventory] = await Promise.all([
        report?.publicStatus.status === 'ready'
          ? report.publicStatus.data.summary
          : this.client.getSummary().catch(() => undefined),
        report?.inventoryRequest ??
          readHealth(async () => {
            const client = await this.contextManager.getClient(scope.name, scope);
            return loadSiteInventory(client, signal);
          }, signal),
      ]);
      if (Array.isArray(summary?.components) && inventory.status === 'ready') {
        const publicComponent = summary.components.find(({ id, group }) => id === component.id && !group);
        if (publicComponent) {
          regionalEdge = matchRegionalEdge(publicComponent, summary.components, inventory.data.regionalEdges);
        }
      }
    }

    if (requests.signal.aborted || (scope && !this.isSelected(scope))) {
      return;
    }
    const coordinates =
      regionalEdge?.coordinates ?? (await getPopCoordinates(siteCode, component.name, geocodeLocation));
    const relatedIncidents = await incidents;
    if (requests.signal.aborted || (scope && !this.isSelected(scope))) {
      return;
    }
    panel.webview.html = this.getPoPDetailsContent(
      component,
      siteCode,
      regionalEdge,
      relatedIncidents,
      coordinates,
      panel.webview,
    );

    panel.webview.onDidReceiveMessage(async (message: { command: string }) => {
      switch (message.command) {
        case 'openExternal':
          await vscode.env.openExternal(vscode.Uri.parse('https://www.f5cloudstatus.com'));
          break;
      }
    });
  }

  /**
   * Generate HTML content for PoP details
   */
  private getPoPDetailsContent(
    component: Component,
    siteCode: string | null,
    regionalEdge: RegionalEdge | undefined,
    incidents: Incident[],
    coordinates: Coordinates | null,
    webview: vscode.Webview,
  ): string {
    const nonce = getNonce();
    const cspSource = webview.cspSource;
    const updatedAt = new Date(component.updated_at).toLocaleString();

    // Parse location from component name (e.g., "Ashburn (dc12), VA, United States")
    const nameParts = component.name.split(',').map((p) => p.trim());
    const cityWithCode = nameParts[0] || component.name;
    const city = cityWithCode.replace(/\s*\([^)]+\)/, '').trim();
    const stateOrRegion = nameParts[1] || '';
    const country = nameParts[2] || nameParts[1] || '';

    // Separate active and resolved incidents
    const activeIncidents = incidents.filter((i) => i.status !== 'resolved');
    const resolvedIncidents = incidents.filter((i) => i.status === 'resolved').slice(0, 5);

    // Build active incidents HTML
    const activeIncidentsHtml =
      activeIncidents.length > 0
        ? activeIncidents
            .map((incident) => {
              const startedAt = new Date(incident.started_at).toLocaleString();
              const latestUpdate = incident.incident_updates[0];
              return `
              <div class="incident-card active">
                <div class="incident-header">
                  <span class="incident-name">${escapeHtml(incident.name)}</span>
                  <span class="status-badge status-${incident.status}">${getIncidentStatusText(incident.status)}</span>
                </div>
                <div class="incident-meta">
                  <span class="impact impact-${incident.impact}">Impact: ${incident.impact}</span>
                  <span class="incident-time">Started: ${startedAt}</span>
                </div>
                ${latestUpdate ? `<div class="incident-update"><strong>Latest:</strong> ${escapeHtml(latestUpdate.body)}</div>` : ''}
              </div>
            `;
            })
            .join('\n')
        : `<div class="no-incidents">${vscode.l10n.t('No active incidents affecting this PoP')}</div>`;

    // Build resolved incidents HTML
    const resolvedIncidentsHtml =
      resolvedIncidents.length > 0
        ? resolvedIncidents
            .map((incident) => {
              const startedAt = new Date(incident.started_at).toLocaleString();
              const resolvedAt = incident.resolved_at ? new Date(incident.resolved_at).toLocaleString() : 'N/A';
              return `
              <div class="incident-card resolved">
                <div class="incident-header">
                  <span class="incident-name">${escapeHtml(incident.name)}</span>
                  <span class="status-badge status-resolved">Resolved</span>
                </div>
                <div class="incident-meta">
                  <span class="impact impact-${incident.impact}">Impact: ${incident.impact}</span>
                  <span class="incident-time">Started: ${startedAt} | Resolved: ${resolvedAt}</span>
                </div>
              </div>
            `;
            })
            .join('\n')
        : `<div class="no-incidents">${vscode.l10n.t('No recent resolved incidents')}</div>`;

    const regionalEdgeHtml = regionalEdge
      ? `
      <div class="info-card xc-details">
        <h3>${vscode.l10n.t('Regional Edge Details')}</h3>
        <strong>${escapeHtml(regionalEdge.name)}</strong>
        ${regionalEdgeFields(regionalEdge)}
      </div>`
      : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${cspSource};">
  <title>${vscode.l10n.t('PoP Details')}</title>
  <style>${this.getMaintenanceStyles()}
    .pop-icon::before {
      content: "🌐";
      font-size: 24px;
    }
    .status-operational {
      background: var(--vscode-charts-green);
      color: white;
    }
    .status-degraded_performance {
      background: var(--vscode-charts-yellow);
      color: black;
    }
    .status-partial_outage {
      background: var(--vscode-charts-orange);
      color: white;
    }
    .status-major_outage {
      background: var(--vscode-charts-red);
      color: white;
    }
    .status-under_maintenance {
      background: var(--vscode-charts-blue);
      color: white;
    }
    .incident-card {
      background: var(--vscode-editor-inactiveSelectionBackground);
      border-radius: 8px;
      padding: 16px;
      margin-bottom: 12px;
      border-left: 3px solid var(--vscode-charts-blue);
    }
    .incident-card.active {
      border-left-color: var(--vscode-charts-orange);
    }
    .incident-card.resolved {
      border-left-color: var(--vscode-charts-green);
      opacity: 0.8;
    }
    .incident-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      margin-bottom: 8px;
      gap: 12px;
    }
    .incident-name {
      font-weight: 500;
      flex: 1;
    }
    .incident-meta {
      display: flex;
      gap: 16px;
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
      margin-bottom: 8px;
    }
    .incident-update {
      font-size: 13px;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      padding: 8px;
      border-radius: 4px;
      margin-top: 8px;
    }
    .no-incidents {
      color: var(--vscode-descriptionForeground);
      font-style: italic;
      padding: 12px;
    }
    .status-investigating {
      background: var(--vscode-charts-orange);
      color: white;
    }
    .status-identified {
      background: var(--vscode-charts-yellow);
      color: black;
    }
    .status-monitoring {
      background: var(--vscode-charts-blue);
      color: white;
    }
    .status-resolved {
      background: var(--vscode-charts-green);
      color: white;
    }
    ${tenantHealthStyles}
    .xc-details {
      border-left: 3px solid var(--vscode-charts-purple);
      overflow-wrap: anywhere;
    }
    .site-code {
      font-family: var(--vscode-editor-font-family);
      background: var(--vscode-textCodeBlock-background);
      padding: 2px 6px;
      border-radius: 3px;
    }
    .coordinates {
      font-family: var(--vscode-editor-font-family);
      background: var(--vscode-textCodeBlock-background);
      padding: 2px 8px;
      border-radius: 3px;
      letter-spacing: 0.5px;
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <div class="toolbar-left">
      ${getToolbarIconSvg('multi-cloud-network-connect')}
      <span class="title">${vscode.l10n.t('Regional Edge Status')}</span>
    </div>
    <div class="toolbar-right">
      <button class="btn btn-secondary" id="openExternal">
        <span class="external-icon"></span>
        ${vscode.l10n.t('Open Status Page')}
      </button>
    </div>
  </div>
  <div class="container">
    <div class="maintenance-header">
      <div class="pop-icon"></div>
      <h1 class="maintenance-title">${escapeHtml(component.name)}</h1>
      <span class="status-badge status-${component.status}">${getStatusDisplayText(component.status)}</span>
    </div>

    <div class="info-grid">
      <div class="info-card">
        <h3>${vscode.l10n.t('Cloud Status')}</h3>
        <div class="info-item">
          <span class="label">Current Status:</span>
          <span class="value">${getStatusDisplayText(component.status)}</span>
        </div>
        <div class="info-item">
          <span class="label">Last Updated:</span>
          <span class="value">${updatedAt}</span>
        </div>
        ${
          siteCode
            ? `
        <div class="info-item">
          <span class="label">Site Code:</span>
          <span class="value"><span class="site-code">${escapeHtml(siteCode)}</span></span>
        </div>
        `
            : ''
        }
      </div>

      <div class="info-card">
        <h3>${vscode.l10n.t('Location')}</h3>
        <div class="info-item">
          <span class="label">City:</span>
          <span class="value">${escapeHtml(city)}</span>
        </div>
        ${
          stateOrRegion && stateOrRegion !== country
            ? `
        <div class="info-item">
          <span class="label">State/Region:</span>
          <span class="value">${escapeHtml(stateOrRegion)}</span>
        </div>
        `
            : ''
        }
        ${
          country
            ? `
        <div class="info-item">
          <span class="label">Country:</span>
          <span class="value">${escapeHtml(country)}</span>
        </div>
        `
            : ''
        }
        ${
          regionalEdge?.coordinates
            ? ''
            : `
        <div class="info-item">
          <span class="label">${vscode.l10n.t('Coordinates')}</span>
          <span class="value coordinates">${formatCoordinates(coordinates)}</span>
        </div>`
        }
        ${
          component.description
            ? `
        <div class="info-item">
          <span class="label">Description:</span>
          <span class="value">${escapeHtml(component.description)}</span>
        </div>
        `
            : ''
        }
      </div>
    </div>

    ${regionalEdgeHtml}

    <div class="section">
      <h2>${vscode.l10n.t('Active Incidents')} (${activeIncidents.length})</h2>
      <div class="incidents-list">
        ${activeIncidentsHtml}
      </div>
    </div>

    <div class="section">
      <h2>${vscode.l10n.t('Recent Incident History')}</h2>
      <div class="incidents-list">
        ${resolvedIncidentsHtml}
      </div>
    </div>
  </div>
  <script nonce="${nonce}">
    (function() {
      const vscode = acquireVsCodeApi();
      document.getElementById('openExternal')?.addEventListener('click', () => {
        vscode.postMessage({ command: 'openExternal' });
      });
    })();
  </script>
</body>
</html>`;
  }

  /**
   * Dispose of the panel
   */
  dispose(): void {
    this.selectionListener.dispose();
    this.panel?.dispose();
    for (const detail of this.tenantDetails.keys()) {
      detail.dispose();
    }
  }
}
