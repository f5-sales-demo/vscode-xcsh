// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { joinDetails, presentConnections, presentDestination } from '../commands/contextPresentation';
import type { ContextManager } from '../config/contextManager';
import type { XCSHContext } from '../config/contextTypes';
import { withErrorHandling } from '../utils/errors';
import type { SubscriptionDashboardProvider } from './subscriptionDashboardProvider';

export class ContextSelectorProvider implements vscode.WebviewViewProvider {
  constructor(
    private readonly manager: ContextManager,
    private readonly reports: Pick<SubscriptionDashboardProvider, 'showPlan' | 'showQuotas'> & {
      showPlatformHealth(scope: XCSHContext): Promise<void>;
    },
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    const webview = view.webview;
    webview.options = { enableScripts: true, localResourceRoots: [] };
    let activeId: string | undefined;
    let reportContext: XCSHContext | undefined;
    let pending = false;
    let disposed = false;
    let revision = 0;
    let available = new Set<string>();

    const refresh = async () => {
      if (disposed) {
        return;
      }
      const current = ++revision;
      const [profiles, active] = await Promise.all([this.manager.getContexts(), this.manager.getActiveContext()]);
      if (current !== revision) {
        return;
      }
      const connections = presentConnections(profiles);
      activeId = active && connections.has(active.name) ? active.name : undefined;
      reportContext = activeId ? (active ?? undefined) : undefined;
      available = new Set(connections.keys());
      const options = [...connections].map(([id, connection]) => {
        const managed = id === activeId ? active?.delegatedTenant : undefined;
        const label = managed
          ? presentDestination(connection, {
              tenant: { kind: 'managed', tenantId: managed.tenantId },
              routeName: managed.routeName,
            })
          : connection;
        return { id, label: joinDetails(label.label, label.detail) ?? label.label };
      });
      options.sort((a, b) => a.label.localeCompare(b.label));
      await webview.postMessage({
        options,
        activeId,
        revision: current,
        hasReports: Boolean(reportContext),
        reportLabel: vscode.l10n.t('Reports for the selected F5 login profile'),
        plan: vscode.l10n.t('Subscription'),
        health: vscode.l10n.t('Platform Health'),
        quotas: vscode.l10n.t('Quotas'),
        pending,
        label: vscode.l10n.t('Workspace F5 login profile'),
        placeholder: options.length
          ? vscode.l10n.t('Select an F5 login profile')
          : vscode.l10n.t('No saved F5 login profiles'),
        status: pending ? vscode.l10n.t('Checking the selected F5 login profile…') : '',
      });
    };
    const messages = webview.onDidReceiveMessage((message: unknown) => {
      if (!message || typeof message !== 'object') {
        return;
      }
      const { type, profileId, revision: renderedRevision } = message as Record<string, unknown>;
      if (type === 'ready') {
        void refresh();
      } else if (type === 'select') {
        if (pending || typeof profileId !== 'string' || !available.has(profileId) || profileId === activeId) {
          void refresh();
          return;
        }
        pending = true;
        void refresh();
        void withErrorHandling(async () => {
          try {
            await vscode.commands.executeCommand('xcsh.setActiveLoginProfile', profileId);
          } finally {
            pending = false;
            await refresh();
          }
        }, 'Set active F5 login profile');
      } else if (!pending && reportContext && renderedRevision === revision) {
        if (type === 'plan') {
          void this.reports.showPlan(reportContext);
        } else if (type === 'health') {
          void this.reports.showPlatformHealth(reportContext);
        } else if (type === 'quotas') {
          void this.reports.showQuotas(reportContext);
        }
      }
    });
    const changes = this.manager.onDidChangeContext(() => void refresh());
    view.onDidDispose(() => {
      disposed = true;
      revision++;
      messages.dispose();
      changes.dispose();
    });
    webview.html = selectorHtml(randomBytes(16).toString('base64'));
  }
}

function selectorHtml(nonce: string): string {
  return `<!doctype html>
<html lang="${vscode.env.language}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">
  body { margin: 0; padding: .35rem .65rem; }
  .field { position: relative; }
  .field::after {
    content: '';
    position: absolute;
    top: 9px;
    right: .55rem;
    width: 5px;
    height: 5px;
    border: solid var(--vscode-dropdown-foreground);
    border-width: 0 1px 1px 0;
    transform: rotate(45deg);
    pointer-events: none;
  }
  select {
    appearance: none;
    display: block;
    box-sizing: border-box;
    width: 100%;
    min-height: 26px;
    font: inherit;
    color: var(--vscode-dropdown-foreground);
    background: var(--vscode-dropdown-background);
    border: 1px solid var(--vscode-dropdown-border, transparent);
    border-radius: 3px;
    padding: 0 1.25rem 0 .35rem;
    text-overflow: ellipsis;
  }
  select:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  #reports { margin: .25rem 0 0 .5rem; }
  #reports button {
    display: block;
    width: 100%;
    min-height: 24px;
    padding: 0 .35rem;
    border: 0;
    border-radius: 3px;
    text-align: start;
    font: inherit;
    color: var(--vscode-foreground);
    background: transparent;
  }
  #reports button:enabled:hover { background: var(--vscode-list-hoverBackground); }
  #reports button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  #reports button:disabled { color: var(--vscode-disabledForeground); }
  #status { margin: .35rem 0 0; color: var(--vscode-descriptionForeground); }
  #status:empty { display: none; }
</style>
</head>
<body>
  <div class="field"><select id="context" disabled></select></div>
  <p id="status" role="status"></p>
  <div id="reports" role="group" hidden>
    <button id="plan" type="button"></button>
    <button id="health" type="button"></button>
    <button id="quotas" type="button"></button>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const select = document.getElementById('context');
  const status = document.getElementById('status');
  const reports = document.getElementById('reports');
  const plan = document.getElementById('plan');
  const health = document.getElementById('health');
  const quotas = document.getElementById('quotas');
  let revision;
  select.addEventListener('change', () => {
    select.disabled = true;
    plan.disabled = health.disabled = quotas.disabled = true;
    vscode.postMessage({ type: 'select', profileId: select.value });
  });
  window.addEventListener('message', ({ data }) => {
    select.replaceChildren(new Option(data.placeholder, ''), ...data.options.map(({ id, label }) => new Option(label, id)));
    select.options[0].disabled = true;
    select.value = data.activeId ?? '';
    select.title = select.selectedOptions[0]?.textContent ?? '';
    select.setAttribute('aria-label', data.label);
    select.disabled = data.pending || !data.options.length;
    status.textContent = data.status;
    revision = data.revision;
    reports.hidden = !data.hasReports;
    reports.setAttribute('aria-label', data.reportLabel);
    plan.textContent = data.plan;
    health.textContent = data.health;
    quotas.textContent = data.quotas;
    plan.disabled = health.disabled = quotas.disabled = data.pending;
  });
  plan.addEventListener('click', () => vscode.postMessage({ type: 'plan', revision }));
  health.addEventListener('click', () => vscode.postMessage({ type: 'health', revision }));
  quotas.addEventListener('click', () => vscode.postMessage({ type: 'quotas', revision }));
  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}
