// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { ScopeScreen, ScopeView } from './scopeView';

export class EditorScopeView implements ScopeView {
  private readonly panel: vscode.WebviewPanel;
  private readonly cancel: () => void;
  private screen?: ScopeScreen;
  private revision = 0;
  private ready = false;

  constructor(title: string, cancel: () => void) {
    this.cancel = cancel;
    this.panel = vscode.window.createWebviewPanel('xcsh.scopePrototype', title, vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [],
    });
    this.panel.onDidDispose(cancel);
    this.panel.webview.onDidReceiveMessage((message: unknown) => this.receive(message));
    this.panel.webview.html = editorHtml(randomBytes(16).toString('base64'));
  }

  show(screen: ScopeScreen): void {
    this.panel.title = screen.title;
    this.screen = screen;
    this.revision++;
    this.render();
  }

  private render(): void {
    if (!this.screen || !this.ready) {
      return;
    }
    const { title, prompt, summary, status, error, busy, rows, input, search, back, step, total } = this.screen;
    void this.panel.webview.postMessage({
      revision: this.revision,
      title,
      step,
      total,
      prompt,
      summary,
      status,
      error,
      busy,
      rows: rows?.map(({ label, description, detail, group, primary, action, details }) => ({
        label,
        description,
        detail,
        group,
        primary,
        action: Boolean(action),
        details: Boolean(details),
      })),
      input: input && { value: input.value, accept: input.accept },
      search: search && { value: search.value },
      back: Boolean(back),
      backLabel: vscode.l10n.t('Back'),
      detailsLabel: vscode.l10n.t('Details'),
      progressLabel: vscode.l10n.t('Working…'),
    });
  }

  private receive(message: unknown): void {
    if (!message || typeof message !== 'object') {
      return;
    }
    const { type, revision, value, index } = message as Record<string, unknown>;
    if (type === 'ready') {
      this.ready = true;
      this.render();
      return;
    }
    const screen = this.screen;
    if (!screen) {
      return;
    }
    if (type === 'search' && typeof value === 'string') {
      screen.search?.change(value);
      return;
    }
    if (revision !== this.revision) {
      return;
    }
    if (type === 'cancel') {
      this.cancel();
    } else if (type === 'back') {
      screen.back?.();
    } else if (type === 'row' && Number.isInteger(index) && typeof index === 'number') {
      screen.rows?.[index]?.action?.();
    } else if (type === 'details' && Number.isInteger(index) && typeof index === 'number') {
      screen.rows?.[index]?.details?.();
    } else if (type === 'submit' && typeof value === 'string' && screen.input) {
      screen.input.change(value);
      screen.input.submit();
    } else if (type === 'input' && typeof value === 'string') {
      screen.input?.change(value);
    }
  }

  dispose(): void {
    this.panel.dispose();
  }
}

function editorHtml(nonce: string): string {
  return `<!doctype html>
<html lang="${vscode.env.language}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">
  body { max-width: 60rem; margin: 1.5rem auto; padding: 0 clamp(.75rem, 3vw, 1.5rem); color: var(--vscode-editor-foreground); }
  h1 { margin: 0 0 1rem; overflow-wrap: anywhere; }
  h2 { font-size: 1rem; margin: 1.25rem 0 .25rem; }
  #progress, small { color: var(--vscode-descriptionForeground); }
  #destination { border-inline-start: 2px solid var(--vscode-focusBorder); padding-inline-start: 1rem; margin: 1rem 0; overflow-wrap: anywhere; }
  #status[data-error="true"] { color: var(--vscode-errorForeground); }
  label { display: block; margin-block: .75rem .25rem; }
  button, input { font: inherit; padding: .45rem .65rem; border: 1px solid transparent; }
  button { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); cursor: pointer; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button.primary:hover { background: var(--vscode-button-hoverBackground); }
  button.primary small { color: inherit; }
  button:focus-visible, input:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 1px; }
  input { color: var(--vscode-input-foreground); background: var(--vscode-input-background); border-color: var(--vscode-input-border, currentColor); }
  #field { width: min(100%, 28rem); box-sizing: border-box; margin-inline-end: .5rem; }
  #rows button { display: block; text-align: start; width: 100%; margin: .35rem 0; overflow-wrap: anywhere; }
  #rows .connection { display: flex; gap: .35rem; align-items: center; }
  #rows .connection > :first-child { flex: 1; min-width: 0; }
  #rows .details { flex: none; width: auto; white-space: nowrap; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  #rows .details:hover { background: var(--vscode-button-secondaryHoverBackground); }
  @media (max-width: 360px) {
    #rows .connection { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0; margin-block: .35rem; }
    #rows .connection > button { margin: 0; }
    #rows .connection .details { justify-self: end; margin-block-start: .125rem; padding: .25rem .5rem; }
  }
  #rows p { overflow-wrap: anywhere; }
  small { display: block; margin-top: .25rem; }
  #back { margin-top: 1rem; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  @media (max-width: 180px) {
    body { padding: 0 .35rem; }
    h1 { font-size: 1rem; }
    button, input { padding-inline: .25rem; }
  }
</style>
</head>
<body>
  <header><h1 id="title"></h1><div id="progress"></div></header>
  <div id="destination"></div>
  <div id="status" role="status" aria-live="polite"></div>
  <form id="form"><label id="prompt" for="field"></label><input id="field" autocomplete="off" spellcheck="false"><button id="submit"></button></form>
  <div id="rows"></div>
  <button type="button" id="back"></button>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const byId = id => document.getElementById(id);
  const field = byId('field');
  let model;
  const send = (type, data) => vscode.postMessage({ type, revision: model && model.revision, ...data });
  const element = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
  byId('back').onclick = () => send('back');
  byId('form').onsubmit = event => {
    event.preventDefault();
    if (model.input) send('submit', { value: field.value });
  };
  field.oninput = () => send(model.search ? 'search' : 'input', { value: field.value });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      send('cancel');
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = Array.from(byId('rows').querySelectorAll('button'));
    const index = buttons.indexOf(document.activeElement);
    if ((index < 0 && !(model.search && document.activeElement === field)) || !buttons.length) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' && index === 0 && model.search) {
      field.focus();
      return;
    }
    const next = index + (event.key === 'ArrowDown' ? 1 : -1);
    buttons[Math.max(0, Math.min(buttons.length - 1, next))].focus();
  });
  window.addEventListener('message', event => {
    const previous = model;
    model = event.data;
    byId('title').textContent = model.title;
    byId('progress').textContent = model.step + ' / ' + model.total;
    const status = byId('status');
    status.textContent = model.status || (model.busy ? model.progressLabel : '');
    status.dataset.error = model.error ?? false;
    const destination = byId('destination');
    destination.hidden = !model.summary?.length;
    destination.replaceChildren(...(model.summary || []).map(line => element('div', line)));
    const prompt = byId('prompt');
    prompt.textContent = model.prompt;
    field.hidden = !model.input && !model.search;
    if (!field.hidden && (model.step !== previous?.step || field !== document.activeElement)) {
      field.value = (model.input || model.search).value;
    }
    byId('submit').hidden = !model.input;
    byId('submit').textContent = model.input?.accept ?? '';
    byId('back').hidden = !model.back;
    byId('back').textContent = model.backLabel;
    const rows = byId('rows');
    const focusKey = document.activeElement?.dataset.key;
    rows.replaceChildren();
    let group;
    const revision = model.revision;
    (model.rows || []).forEach((row, index) => {
      if (row.group && group !== row.group) rows.append(element('h2', group = row.group));
      const button = element(row.action ? 'button' : 'p', row.label);
      if (row.primary) button.classList.add('primary');
      button.dataset.key = [row.group, row.label, row.description, row.detail].join('|');
      for (const text of [row.description, row.detail]) if (text) button.append(element('small', text));
      if (row.action) button.onclick = () => send('row', { index, revision });
      if (row.details) {
        const controls = element('div', '');
        controls.className = 'connection';
        const details = element('button', model.detailsLabel);
        details.className = 'details';
        details.dataset.key = button.dataset.key + '|details';
        details.setAttribute('aria-label', model.detailsLabel + ' · ' + row.label);
        details.onclick = () => send('details', { index, revision });
        controls.append(button, details);
        rows.append(controls);
      } else {
        rows.append(button);
      }
    });
    if (!previous || previous.step !== model.step || previous.prompt !== model.prompt) {
      (field.hidden ? rows.querySelector('button') || (!byId('back').hidden && byId('back')) : field)?.focus?.();
    } else if (focusKey) {
      const buttons = Array.from(rows.querySelectorAll('button'));
      (buttons.find(button => button.dataset.key === focusKey) || buttons[0] || byId('back')).focus();
    }
  });
  send('ready');
</script>
</body>
</html>`;
}
