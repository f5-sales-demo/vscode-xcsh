// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

/**
 * WebView provider for subscription plan and quota dashboards
 */

import * as vscode from 'vscode';
import { getAddonSchemaInfo } from '../api/addonCatalog';
import type { XCSHClient } from '../api/client';
import {
  type AccessStatus,
  type AddonService,
  type ApiRateLimitItem,
  createAddonSubscription,
  getAddonActivationStatus,
  getCurrentPlan,
  getQuotaUsage,
  type PlanInfo,
  type QuotaItem,
  type QuotaUsage,
} from '../api/subscription';
import type { ContextManager } from '../config/contextManager';
import { activeContextLocator, type XCSHContext } from '../config/contextTypes';
import { getLogger } from '../utils/logger';
import { escapeHtml, getNonce, getWebviewBaseStyles } from '../utils/panelBaseStyles';
import { getToolbarIconSvg } from '../utils/xcshIcons';

const logger = getLogger();

type ReportKind = 'plan' | 'quotas';

interface ReportPanel {
  panel: vscode.WebviewPanel;
  scope: XCSHContext;
}

function sameSubscriptionTenant(a: XCSHContext, b: XCSHContext): boolean {
  return (
    activeContextLocator(a) === activeContextLocator(b) &&
    a.delegatedTenant?.routeName === b.delegatedTenant?.routeName &&
    a.apiToken === b.apiToken
  );
}

export class SubscriptionDashboardProvider implements vscode.Disposable {
  private readonly panels: Partial<Record<ReportKind, ReportPanel>> = {};
  private readonly scopeSubscription: vscode.Disposable;
  private revision = 0;

  constructor(private readonly contextManager: ContextManager) {
    this.scopeSubscription = contextManager.onDidChangeContext(() => void this.updatePanels());
  }

  async showPlan(scope: XCSHContext): Promise<void> {
    try {
      logger.debug('subscription.operation.started');
      const client = await this.contextManager.getClient(scope.name, scope);
      const planInfo = await getCurrentPlan(client);
      const availableAddons = planInfo.allowedAddonServices.filter(
        (addon) => !planInfo.includedAddonServices.some((inc) => inc.name === addon.name),
      );
      const accessStatuses = await this.getAddonAccessStatuses(client, availableAddons);
      this.contextManager.assertActiveContext(scope);
      const panel = this.openReport('plan', scope);
      panel.webview.html = this.getPlanWebviewContent(planInfo, accessStatuses, panel.webview.cspSource);
    } catch (error) {
      if ((await this.contextManager.getActiveContext()) === scope) {
        logger.error('subscription.operation.failed');
        void vscode.window.showErrorMessage(vscode.l10n.t('Failed to load subscription plan: {0}', String(error)));
      }
    }
  }

  async showQuotas(scope: XCSHContext): Promise<void> {
    try {
      logger.debug('subscription.operation.started');
      const client = await this.contextManager.getClient(scope.name, scope);
      const quotaUsage = await getQuotaUsage(client, 'system');
      this.contextManager.assertActiveContext(scope);
      const panel = this.openReport('quotas', scope);
      panel.webview.html = this.getQuotasWebviewContent(quotaUsage, panel.webview.cspSource);
    } catch (error) {
      if ((await this.contextManager.getActiveContext()) === scope) {
        logger.error('subscription.operation.failed');
        void vscode.window.showErrorMessage(vscode.l10n.t('Failed to load quota usage: {0}', String(error)));
      }
    }
  }

  private openReport(kind: ReportKind, scope: XCSHContext): vscode.WebviewPanel {
    const current = this.panels[kind];
    if (current && sameSubscriptionTenant(current.scope, scope)) {
      current.scope = scope;
      current.panel.reveal(vscode.ViewColumn.Beside);
      return current.panel;
    }
    current?.panel.dispose();

    const isPlan = kind === 'plan';
    const panel = vscode.window.createWebviewPanel(
      isPlan ? 'xcshPlanDashboard' : 'xcshQuotasDashboard',
      isPlan ? vscode.l10n.t('Subscription Plan') : vscode.l10n.t('Quota Usage'),
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] },
    );
    const report = { panel, scope };
    this.panels[kind] = report;
    panel.onDidDispose(() => {
      if (this.panels[kind] === report) {
        delete this.panels[kind];
      }
    });
    panel.webview.onDidReceiveMessage(
      async (message: { command: string; addonName?: string; addonDisplayName?: string }) => {
        if (this.panels[kind] !== report) {
          return;
        }
        if (message.command === 'refresh') {
          await (isPlan ? this.showPlan(report.scope) : this.showQuotas(report.scope));
        } else if (isPlan && message.command === 'activateAddon' && message.addonName) {
          await this.handleActivateAddon(
            message.addonName,
            message.addonDisplayName || message.addonName,
            report.scope,
          );
        }
      },
    );
    return panel;
  }

  private async updatePanels(): Promise<void> {
    const revision = ++this.revision;
    const scope = await this.contextManager.getActiveContext();
    if (revision !== this.revision) {
      return;
    }
    for (const report of Object.values(this.panels)) {
      if (scope && sameSubscriptionTenant(report.scope, scope)) {
        report.scope = scope;
      } else {
        report.panel.dispose();
      }
    }
  }

  /**
   * Handle addon activation request from webview
   */
  private async handleActivateAddon(addonName: string, addonDisplayName: string, scope: XCSHContext): Promise<void> {
    // Show confirmation dialog
    const confirm = await vscode.window.showInformationMessage(
      `Activate "${addonDisplayName}"?\n\nThis will create a pending subscription request. Activation may require approval from F5 support.`,
      { modal: true },
      'Activate',
      'Cancel',
    );

    if (confirm !== 'Activate') {
      return;
    }

    try {
      const client = await this.contextManager.getClient(scope.name, scope);

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Activating ${addonDisplayName}...`,
          cancellable: false,
        },
        async () => {
          await createAddonSubscription(client, addonName, 'system');
          logger.info('subscription.operation.completed');
        },
      );

      void vscode.window.showInformationMessage(
        `Activation request submitted for "${addonDisplayName}". Status: Pending approval.`,
      );

      // Refresh the dashboard to show updated status
      await this.showPlan(scope);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('subscription.operation.failed');
      void vscode.window.showErrorMessage(`Failed to activate addon: ${errorMessage}`);
    }
  }

  /**
   * Get access status for available addons
   */
  private async getAddonAccessStatuses(client: XCSHClient, addons: AddonService[]): Promise<Map<string, AccessStatus>> {
    const statuses = await Promise.all(
      addons.map(async (addon): Promise<[string, AccessStatus]> => {
        try {
          const status = await getAddonActivationStatus(client, addon.name);
          return [addon.name, status.accessStatus || 'AS_AC_ALLOWED'];
        } catch {
          return [addon.name, 'AS_AC_ALLOWED'];
        }
      }),
    );
    return new Map(statuses);
  }

  /**
   * Generate Plan dashboard HTML
   */
  private getPlanWebviewContent(
    planInfo: PlanInfo,
    accessStatuses: Map<string, AccessStatus>,
    cspSource: string,
  ): string {
    const nonce = getNonce();

    const tierBadge =
      planInfo.tier === 'advanced'
        ? '<span class="tier-badge tier-advanced">Advanced</span>'
        : '<span class="tier-badge tier-standard">Standard</span>';

    // Group addons by category
    const addonsByCategory = this.groupAddonsByCategory(planInfo.includedAddonServices);
    const availableByCategory = this.groupAddonsByCategory(
      planInfo.allowedAddonServices.filter(
        (addon) => !planInfo.includedAddonServices.some((inc) => inc.name === addon.name),
      ),
    );

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${cspSource};">
  <style>
    ${this.getStyles()}
  </style>
</head>
<body>
  <!-- Top Toolbar -->
  <div class="toolbar">
    <div class="toolbar-left">
      ${getToolbarIconSvg('billing')}
      <span class="resource-type">${vscode.l10n.t('Subscription')}</span>
      <span class="resource-name">${vscode.l10n.t('Plan')}</span>
    </div>
    <div class="toolbar-right">
      <button type="button" class="refresh-btn">⟳ ${vscode.l10n.t('Refresh')}</button>
    </div>
  </div>

  <!-- Main Content -->
  <div class="container">
    <main class="content">
      <!-- Plan Overview Card -->
      <div class="card plan-card">
        <div class="card-header">
          <h2>${vscode.l10n.t('Plan Overview')}</h2>
          ${tierBadge}
        </div>
        <div class="card-body">
          <div class="plan-title">${escapeHtml(planInfo.title)}</div>
          ${planInfo.subtitle ? `<div class="plan-subtitle">${escapeHtml(planInfo.subtitle)}</div>` : ''}
          ${planInfo.description ? `<div class="plan-description">${escapeHtml(planInfo.description)}</div>` : ''}
        </div>
      </div>

      <!-- Active Addons Section -->
      <div class="section">
        <h3 class="section-header">${vscode.l10n.t('Active Addon Services')}</h3>
        ${this.renderAddonsByCategory(addonsByCategory, true)}
        ${
          planInfo.includedAddonServices.length === 0
            ? `<div class="empty-state">${vscode.l10n.t('No addon services currently active')}</div>`
            : ''
        }
      </div>

      <!-- Available Addons Section -->
      <div class="section">
        <h3 class="section-header">${vscode.l10n.t('Available Addon Services')}</h3>
        ${this.renderAddonsByCategory(availableByCategory, false, accessStatuses)}
        ${
          Object.keys(availableByCategory).length === 0
            ? `<div class="empty-state">${vscode.l10n.t('All available addon services are active')}</div>`
            : ''
        }
      </div>
    </main>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();

    document.querySelector('.refresh-btn').addEventListener('click', () => {
      vscode.postMessage({ command: 'refresh' });
    });

    for (const button of document.querySelectorAll('button[data-addon-name]')) {
      button.addEventListener('click', () => vscode.postMessage({
        command: 'activateAddon',
        addonName: button.dataset.addonName,
        addonDisplayName: button.dataset.addonDisplayName,
      }));
    }
  </script>
</body>
</html>`;
  }

  /**
   * Group addons by category
   */
  private groupAddonsByCategory(addons: AddonService[]): Record<string, AddonService[]> {
    return addons.reduce<Record<string, AddonService[]>>((grouped, addon) => {
      const category = addon.category;
      if (!grouped[category]) {
        grouped[category] = [];
      }
      grouped[category].push(addon);
      return grouped;
    }, {});
  }

  /**
   * Render addons grouped by category
   */
  private renderAddonsByCategory(
    grouped: Record<string, AddonService[]>,
    isActive: boolean,
    accessStatuses?: Map<string, AccessStatus>,
  ): string {
    if (Object.keys(grouped).length === 0) {
      return '';
    }

    const categoryLabels: Record<string, string> = {
      bot_defense: 'Bot Defense',
      waap: 'Web App & API Protection',
      securemesh: 'SecureMesh',
      appstack: 'App Stack',
      dns: 'DNS Services',
      observability: 'Observability',
      other: 'Other Services',
    };

    return Object.entries(grouped)
      .map(
        ([category, addons]) => `
      <div class="addon-group">
        <div class="addon-group-header">${categoryLabels[category] || category}</div>
        <div class="addon-list">
          ${addons.map((addon) => this.renderAddonItem(addon, isActive, addons.length > 1, accessStatuses?.get(addon.name))).join('')}
        </div>
      </div>
    `,
      )
      .join('');
  }

  /**
   * Render a single addon item
   * When showName is false (single addon in category), we omit the name since
   * the category header already shows it. When showName is true (multiple addons
   * in same category), we show the name to distinguish between them.
   * For available (inactive) addons, shows an Activate button based on accessStatus.
   */
  private renderAddonItem(
    addon: AddonService,
    isActive: boolean,
    showName: boolean,
    accessStatus?: AccessStatus,
  ): string {
    const tierClass = addon.tier === 'advanced' ? 'tier-advanced' : 'tier-standard';
    const statusIcon = isActive ? '✓' : '';
    const statusClass = isActive ? 'addon-active' : 'addon-available';
    const tierLabel = addon.tier === 'advanced' ? 'Advanced' : 'Standard';

    // Show addon name only when there are multiple addons in the same category
    const nameHtml = showName ? `<span class="addon-name">${escapeHtml(addon.displayName)}</span>` : '';

    // Generate activate button for available (not active) addons
    let actionHtml = '';
    if (!isActive) {
      actionHtml = this.renderActivateButton(addon, accessStatus);
    }

    return `
      <div class="addon-item ${statusClass}">
        ${nameHtml}
        <span class="addon-tier ${tierClass}">${tierLabel}</span>
        ${isActive ? `<span class="addon-status">${statusIcon}</span>` : actionHtml}
      </div>
      ${this.renderAddonSchema(addon)}
    `;
  }

  /**
   * Render the schema-derived capabilities for an add-on: where it runs (cloud), which API
   * base/service-segment it serves, and the resource types it unlocks in the namespace tree.
   * Renders nothing for add-ons with no mapped capabilities.
   */
  private renderAddonSchema(addon: AddonService): string {
    const info = getAddonSchemaInfo(addon);
    if (!info.cloud && info.apiBases.length === 0 && info.resources.length === 0) {
      return '';
    }

    const rows: string[] = [];
    if (info.cloud) {
      rows.push(
        `<div class="addon-meta"><span class="meta-label">${vscode.l10n.t('Hosted on')}</span> ${escapeHtml(info.cloud)}</div>`,
      );
    }
    if (info.apiBases.length > 0) {
      rows.push(
        `<div class="addon-meta"><span class="meta-label">${vscode.l10n.t('API')}</span> <code>${info.apiBases.map(escapeHtml).join('</code> <code>')}</code></div>`,
      );
    }
    if (info.resources.length > 0) {
      rows.push(
        `<div class="addon-meta"><span class="meta-label">${vscode.l10n.t('Resources')}</span> ${info.resources.map((r) => escapeHtml(r.displayName)).join(', ')}</div>`,
      );
    }
    return `<div class="addon-detail">${rows.join('')}</div>`;
  }

  /**
   * Render activate button based on access status
   */
  private renderActivateButton(addon: AddonService, accessStatus?: AccessStatus): string {
    const escapedName = escapeHtml(addon.name);
    const escapedDisplayName = escapeHtml(addon.displayName);

    // Determine button state based on access status
    switch (accessStatus) {
      case 'AS_AC_PBAC_DENY_UPGRADE_PLAN':
        return `
          <button class="activate-btn disabled" disabled title="Upgrade your plan to enable this addon">
            Upgrade Plan
          </button>
        `;

      case 'AS_AC_PBAC_DENY_CONTACT_SALES':
        return `
          <button class="activate-btn disabled" disabled title="Contact F5 Sales to enable this addon">
            Contact Sales
          </button>
        `;

      case 'AS_AC_PBAC_DENY':
      case 'AS_AC_PBAC_DENY_AS_AC_EOL':
        return `
          <button class="activate-btn disabled" disabled title="This addon is not available for your account">
            Not Available
          </button>
        `;
      default:
        return `
          <button type="button" class="activate-btn" data-addon-name="${escapedName}" data-addon-display-name="${escapedDisplayName}" title="Request activation for this addon">
            Activate →
          </button>
        `;
    }
  }

  /**
   * Generate Quotas dashboard HTML
   */
  private getQuotasWebviewContent(quotaUsage: QuotaUsage, cspSource: string): string {
    const nonce = getNonce();

    // Summary tiles reflect OBJECT quotas (comparable integer counts). Resource quotas
    // (floats/large units like vCPU limits) and API rate limits (different units) are not
    // summed here — mixing them yields a meaningless total; they get their own sections.
    // Only rows with tracked usage are measurable, so untracked-usage rows are excluded.
    const measuredObjects = quotaUsage.objects.filter((item) => item.usageKnown);
    const totalUsed = measuredObjects.reduce((sum, item) => sum + item.usage, 0);
    const totalLimit = measuredObjects.reduce((sum, item) => sum + item.limit, 0);
    const criticalItems = measuredObjects.filter((item) => item.percentUsed >= 80);
    const isEmpty =
      quotaUsage.objects.length === 0 && quotaUsage.resources.length === 0 && quotaUsage.apis.length === 0;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${cspSource};">
  <style>
    ${this.getStyles()}
  </style>
</head>
<body>
  <!-- Top Toolbar -->
  <div class="toolbar">
    <div class="toolbar-left">
      ${getToolbarIconSvg('billing')}
      <span class="resource-type">${vscode.l10n.t('Subscription')}</span>
      <span class="resource-name">${vscode.l10n.t('Quotas')}</span>
    </div>
    <div class="toolbar-right">
      <button type="button" class="refresh-btn">⟳ ${vscode.l10n.t('Refresh')}</button>
    </div>
  </div>

  <!-- Main Content -->
  <div class="container">
    <main class="content">
      <!-- Summary Cards -->
      <div class="summary-cards">
        <div class="summary-card">
          <div class="summary-value">${totalUsed}</div>
          <div class="summary-label">${vscode.l10n.t('Total Used')}</div>
        </div>
        <div class="summary-card">
          <div class="summary-value">${totalLimit}</div>
          <div class="summary-label">${vscode.l10n.t('Total Limit')}</div>
        </div>
        <div class="summary-card ${criticalItems.length > 0 ? 'warning' : ''}">
          <div class="summary-value">${criticalItems.length}</div>
          <div class="summary-label">Critical (≥80%)</div>
        </div>
      </div>

      <!-- Object Quotas -->
      ${
        quotaUsage.objects.length > 0
          ? `
      <div class="section">
        <h3 class="section-header">${vscode.l10n.t('Object Quotas')}</h3>
        <div class="quota-table">
          ${quotaUsage.objects.map((item) => this.renderQuotaItem(item)).join('')}
        </div>
      </div>
      `
          : ''
      }

      <!-- Resource Quotas -->
      ${
        quotaUsage.resources.length > 0
          ? `
      <div class="section">
        <h3 class="section-header">${vscode.l10n.t('Resource Quotas')}</h3>
        <div class="quota-table">
          ${quotaUsage.resources.map((item) => this.renderQuotaItem(item)).join('')}
        </div>
      </div>
      `
          : ''
      }

      <!-- API Rate Limits -->
      ${
        quotaUsage.apis.length > 0
          ? `
      <div class="section">
        <h3 class="section-header">${vscode.l10n.t('API Rate Limits')}</h3>
        <div class="quota-table">
          ${quotaUsage.apis.map((item) => this.renderApiRateLimitItem(item)).join('')}
        </div>
      </div>
      `
          : ''
      }

      ${isEmpty ? `<div class="empty-state">${vscode.l10n.t('No quota information available')}</div>` : ''}
    </main>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.querySelector('.refresh-btn').addEventListener('click', () => {
      vscode.postMessage({ command: 'refresh' });
    });
  </script>
</body>
</html>`;
  }

  /**
   * Render a single quota item with progress bar
   */
  private renderQuotaItem(item: QuotaItem): string {
    // Rows whose usage the API does not track (usage.current == -1): show the real
    // limit but no percentage/bar — usage is unavailable, not zero or negative.
    if (!item.usageKnown) {
      return `
      <div class="quota-row">
        <div class="quota-info">
          <span class="quota-name">${escapeHtml(item.displayName)}</span>
          <span class="quota-values">— / ${item.limit}</span>
        </div>
        <div class="quota-progress">
          <div class="progress-bar">
            <div class="progress-fill unknown" style="width: 0%"></div>
          </div>
          <span class="quota-percent unknown" title="${escapeHtml(
            vscode.l10n.t('Usage is not tracked for this quota type'),
          )}">${vscode.l10n.t('n/a')}</span>
        </div>
      </div>
    `;
    }

    // Over-limit is a genuine state (usage exceeds a reduced/soft limit); flag it
    // distinctly so it reads as real data, not a rendering glitch. Bar stays capped.
    let statusClass = 'good';
    if (item.overLimit) {
      statusClass = 'over-limit';
    } else if (item.percentUsed >= 80) {
      statusClass = 'critical';
    } else if (item.percentUsed >= 60) {
      statusClass = 'warning';
    }

    const overLimitBadge = item.overLimit
      ? `<span class="over-limit-badge" title="${escapeHtml(
          vscode.l10n.t(
            'Usage exceeds the configured limit — the limit may have been reduced after these objects were created.',
          ),
        )}">${vscode.l10n.t('Over limit')}</span>`
      : '';

    return `
      <div class="quota-row">
        <div class="quota-info">
          <span class="quota-name">${escapeHtml(item.displayName)}${overLimitBadge}</span>
          <span class="quota-values">${item.usage} / ${item.limit}</span>
        </div>
        <div class="quota-progress">
          <div class="progress-bar">
            <div class="progress-fill ${statusClass}" style="width: ${Math.min(item.percentUsed, 100)}%"></div>
          </div>
          <span class="quota-percent ${statusClass}">${item.percentUsed}%</span>
        </div>
      </div>
    `;
  }

  /**
   * Render an API rate-limit row (rate/burst/unit) — no usage bar, distinct from
   * count quotas.
   */
  private renderApiRateLimitItem(item: ApiRateLimitItem): string {
    const unit = item.unit ? item.unit.replace(/^per-/, '/') : '';
    const rateText = `${item.rate}${unit ? ` ${unit}` : ''}`;
    const burstText = item.burst > 0 ? ` · ${vscode.l10n.t('burst')} ${item.burst}` : '';
    // Many services share generic method names (Create/Delete/Get); show the service
    // group as muted context so rows are distinguishable.
    const groupContext = item.group ? ` <span class="quota-group">${escapeHtml(item.group)}</span>` : '';
    return `
      <div class="quota-row">
        <div class="quota-info">
          <span class="quota-name">${escapeHtml(item.displayName)}${groupContext}</span>
          <span class="quota-values">${escapeHtml(rateText + burstText)}</span>
        </div>
      </div>
    `;
  }

  /**
   * Get CSS styles for both dashboards
   */
  private getStyles(): string {
    return `
    ${getWebviewBaseStyles()}

    body {
      height: 100vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    /* Toolbar override */
    .toolbar { flex-shrink: 0; }

    /* Container */
    .container {
      flex: 1;
      overflow-y: auto;
      padding: 16px;
    }

    .content {
      max-width: 800px;
      margin: 0 auto;
    }

    /* Cards */
    .card {
      background: var(--vscode-editor-background);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      margin-bottom: 16px;
      overflow: hidden;
    }

    .card-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 12px 16px;
      background: var(--vscode-sideBar-background);
      border-bottom: 1px solid var(--vscode-panel-border);
    }

    .card-header h2 {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
    }

    .card-body {
      padding: 16px;
    }

    /* Tier Badges */
    .tier-badge {
      padding: 4px 10px;
      border-radius: 12px;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
    }

    .tier-advanced {
      background: linear-gradient(135deg, var(--f5-brand-red) 0%, #ff4d4d 100%);
      color: white;
    }

    .tier-standard {
      background: linear-gradient(135deg, #0076d6 0%, #0099ff 100%);
      color: white;
    }

    /* Plan Card */
    .plan-title {
      font-size: 24px;
      font-weight: 600;
      margin-bottom: 8px;
    }

    .plan-subtitle {
      font-size: 14px;
      color: var(--vscode-descriptionForeground);
      margin-bottom: 8px;
    }

    .plan-description {
      font-size: 13px;
      color: var(--vscode-descriptionForeground);
      line-height: 1.5;
    }

    /* Sections */
    .section {
      margin-bottom: 24px;
    }

    .section-header {
      font-size: 13px;
      font-weight: 600;
      color: var(--vscode-symbolIcon-classForeground);
      margin: 0 0 12px 0;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }

    /* Addon Groups */
    .addon-group {
      margin-bottom: 16px;
    }

    .addon-group-header {
      font-size: 12px;
      font-weight: 500;
      color: var(--vscode-descriptionForeground);
      margin-bottom: 8px;
      padding-left: 4px;
    }

    .addon-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .addon-item {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 8px 12px;
      background: var(--vscode-sideBar-background);
      border-radius: 4px;
    }

    .addon-active {
      border-left: 3px solid var(--vscode-testing-iconPassed, #73c991);
    }

    .addon-available {
      border-left: 3px solid var(--vscode-descriptionForeground);
      opacity: 0.7;
    }

    .addon-name {
      flex: 1;
      font-size: 12px;
    }

    .addon-tier {
      padding: 2px 8px;
      border-radius: 10px;
      font-size: 10px;
      font-weight: 500;
    }

    .addon-status {
      color: var(--vscode-testing-iconPassed, #73c991);
      font-weight: bold;
    }

    /* Schema-derived add-on capabilities */
    .addon-detail {
      margin: 2px 0 6px 12px;
      padding-left: 10px;
      border-left: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.35));
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .addon-meta {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      line-height: 1.5;
    }

    .addon-meta .meta-label {
      display: inline-block;
      min-width: 72px;
      color: var(--vscode-foreground);
      opacity: 0.8;
      font-weight: 500;
    }

    .addon-meta code {
      font-size: 10px;
      background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.15));
      padding: 1px 5px;
      border-radius: 3px;
    }

    /* Activate Button */
    .activate-btn {
      background: linear-gradient(135deg, #0076d6 0%, #0099ff 100%);
      color: white;
      border: none;
      padding: 4px 12px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      transition: all 0.2s ease;
      white-space: nowrap;
    }

    .activate-btn:hover:not(.disabled) {
      background: linear-gradient(135deg, #0066c0 0%, #0088e0 100%);
      transform: translateY(-1px);
    }

    .activate-btn:active:not(.disabled) {
      transform: translateY(0);
    }

    .activate-btn.disabled {
      background: var(--vscode-button-secondaryBackground, #3a3d41);
      color: var(--vscode-descriptionForeground);
      cursor: not-allowed;
      opacity: 0.7;
    }

    /* Summary Cards */
    .summary-cards {
      display: flex;
      gap: 16px;
      margin-bottom: 24px;
    }

    .summary-card {
      flex: 1;
      background: var(--vscode-sideBar-background);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      padding: 16px;
      text-align: center;
    }

    .summary-card.warning {
      border-color: var(--vscode-testing-iconFailed, #f14c4c);
    }

    .summary-value {
      font-size: 28px;
      font-weight: 600;
      margin-bottom: 4px;
    }

    .summary-card.warning .summary-value {
      color: var(--vscode-testing-iconFailed, #f14c4c);
    }

    .summary-label {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      text-transform: uppercase;
    }

    /* Quota Table */
    .quota-table {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .quota-row {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 10px 12px;
      background: var(--vscode-sideBar-background);
      border-radius: 4px;
    }

    .quota-info {
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    .quota-name {
      font-size: 12px;
      font-weight: 500;
    }

    .quota-values {
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
    }

    .quota-progress {
      display: flex;
      align-items: center;
      gap: 12px;
    }

    .progress-bar {
      flex: 1;
      height: 6px;
      background: var(--vscode-editorWidget-background);
      border-radius: 3px;
      overflow: hidden;
    }

    .progress-fill {
      height: 100%;
      border-radius: 3px;
      transition: width 0.3s ease;
    }

    .progress-fill.good {
      background: var(--vscode-testing-iconPassed, #73c991);
    }

    .progress-fill.warning {
      background: var(--vscode-testing-iconQueued, #cca700);
    }

    .progress-fill.critical {
      background: var(--vscode-testing-iconFailed, #f14c4c);
    }

    .progress-fill.unknown {
      background: var(--vscode-descriptionForeground, #808080);
      opacity: 0.3;
    }

    .progress-fill.over-limit {
      background: repeating-linear-gradient(
        45deg,
        var(--vscode-testing-iconFailed, #f14c4c),
        var(--vscode-testing-iconFailed, #f14c4c) 6px,
        var(--vscode-errorForeground, #be1100) 6px,
        var(--vscode-errorForeground, #be1100) 12px
      );
    }

    .quota-percent {
      font-size: 11px;
      font-weight: 600;
      min-width: 40px;
      text-align: right;
    }

    .quota-percent.good {
      color: var(--vscode-testing-iconPassed, #73c991);
    }

    .quota-percent.warning {
      color: var(--vscode-testing-iconQueued, #cca700);
    }

    .quota-percent.critical {
      color: var(--vscode-testing-iconFailed, #f14c4c);
    }

    .quota-percent.over-limit {
      color: var(--vscode-errorForeground, #f14c4c);
    }

    .quota-percent.unknown {
      color: var(--vscode-descriptionForeground, #808080);
      font-style: italic;
    }

    .quota-group {
      margin-left: 8px;
      font-size: 11px;
      color: var(--vscode-descriptionForeground, #808080);
    }

    .over-limit-badge {
      margin-left: 8px;
      padding: 1px 6px;
      border-radius: 3px;
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: var(--vscode-inputValidation-errorForeground, #fff);
      background: var(--vscode-errorForeground, #be1100);
    }

    /* Empty State */
    .empty-state {
      color: var(--vscode-descriptionForeground);
      font-style: italic;
      padding: 16px;
      text-align: center;
    }

    /* Scrollbar */
    ::-webkit-scrollbar {
      width: 10px;
      height: 10px;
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
   * Dispose of all webview panels
   */
  dispose(): void {
    this.revision++;
    this.scopeSubscription.dispose();
    for (const report of Object.values(this.panels)) {
      report.panel.dispose();
    }
  }
}
