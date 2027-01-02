// src/xcsh/panelProvider.ts
// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ContextManagerInterface } from '../config/contextTypes';
import { getLogger } from '../utils/logger';
import { MAX_ATTACHMENT_BYTES } from './attachment';
import { resolveAttachments } from './attachmentResolvers';
import type { Attachment, FileAttachment, HostAttachmentCategory } from './attachmentTypes';
import { findContextProfile, formatContextList, formatContextShow, formatStatusResponse } from './chatParticipant';
import { HOST_TOOL_DEFINITIONS } from './hostTools';
import { isInteractionCommand } from './interactions/transport';
import type { XcshRpcBridge } from './rpcBridge';
import type { MessageUpdate, ReferencesEvent, ToolExecutionEnd, ToolExecutionStart } from './types';

export class XcshPanelProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'xcsh.xcshPanel';
  static readonly viewTypeSecondary = 'xcsh.xcshPanelSecondary';

  private readonly logger = getLogger();
  private readonly disposables: vscode.Disposable[] = [];
  private webviewView: vscode.WebviewView | null = null;
  /** True once the React app has mounted and registered its message listeners. */
  private webviewReady = false;
  /**
   * Attachments awaiting delivery to the chat input. Buffered until the webview
   * signals `webview_ready`, so an attachment injected while the panel is
   * opening (focus → resolve → mount) is not lost to the load race.
   */
  private pendingAttachments: Attachment[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly rpcBridge: XcshRpcBridge,
    private readonly contextManager: ContextManagerInterface,
  ) {}

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this.disposables.push(
      this.rpcBridge.onEvent<{ type: string; event: unknown }>('interaction', ({ event }) => {
        const revision = (event as { revision?: number }).revision;
        void webviewView.webview.postMessage({
          type: 'from-extension',
          message: { type: 'interaction_event', revision, event },
        });
      }),
      this.rpcBridge.onEvent('interaction_snapshot', (event) => {
        void webviewView.webview.postMessage({ type: 'from-extension', message: event });
      }),
      this.rpcBridge.onEvent('plan_available', (event) => {
        void webviewView.webview.postMessage({ type: 'from-extension', message: event });
      }),
      this.rpcBridge.onEvent('plan_resolved', (event) => {
        void webviewView.webview.postMessage({ type: 'from-extension', message: event });
      }),
    );
    this.webviewView = webviewView;
    this.webviewReady = false;
    const distPath = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [distPath],
    };

    webviewView.webview.html = this.getHtmlContent(webviewView.webview, distPath);

    this.disposables.push(
      webviewView.webview.onDidReceiveMessage((msg: { type: string; [key: string]: unknown }) => {
        this.handleWebviewMessage(msg);
      }),
    );

    this.disposables.push(
      this.rpcBridge.onMessageStream((event: MessageUpdate) => {
        void webviewView.webview.postMessage({
          type: 'from-extension',
          message: { type: 'message_update', text: event.text },
        });
      }),
    );

    this.disposables.push(
      this.rpcBridge.onEvent<ToolExecutionStart>('tool_execution_start', (event) => {
        void webviewView.webview.postMessage({
          type: 'from-extension',
          message: {
            type: 'tool_execution_start',
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            args: event.args,
          },
        });
      }),
    );

    this.disposables.push(
      this.rpcBridge.onEvent<ToolExecutionEnd>('tool_execution_end', (event) => {
        void webviewView.webview.postMessage({
          type: 'from-extension',
          message: {
            type: 'tool_execution_end',
            toolCallId: event.toolCallId,
            result: event.result,
            isError: event.isError,
          },
        });
      }),
    );

    this.disposables.push(
      this.rpcBridge.onEvent<ReferencesEvent>('references', (event) => {
        // Citations for a SETTLED turn (xcsh #2420). Derived engine-side so this host
        // never reimplements the extractor or the turn-boundary rule.
        void webviewView.webview.postMessage({
          type: 'from-extension',
          message: { type: 'references', references: event.references },
        });
      }),
    );

    this.disposables.push(
      this.rpcBridge.onEvent('worker_disconnected', () => {
        this.pendingAttachments = [];
        void webviewView.webview.postMessage({
          type: 'from-extension',
          message: { type: 'worker_disconnected' },
        });
      }),
      this.rpcBridge.onEvent('turn_end', () => {
        void webviewView.webview.postMessage({
          type: 'from-extension',
          message: { type: 'turn_end' },
        });
      }),
    );

    this.sendL10nBundle();
    this.sendLocale();

    webviewView.onDidDispose(() => {
      this.webviewView = null;
      this.webviewReady = false;
      for (const d of this.disposables) {
        d.dispose();
      }
      this.disposables.length = 0;
    });

    this.logger.info('webview.resolved');
  }

  private sendLocale(): void {
    this.rpcBridge.setLocale(vscode.env.language).catch(() => {
      this.logger.warn('webview.locale.failed');
    });
  }

  /** Ask the engine for its loaded skills and hand them to the composer. Best-effort:
   *  a session with none (or an older engine without the command) simply shows no
   *  Skills category rather than surfacing an error the user cannot act on. */
  private async sendSkills(): Promise<void> {
    const view = this.webviewView;
    if (!view) {
      return;
    }
    try {
      const skills = await this.rpcBridge.listSkills();
      if (skills.length === 0) {
        return;
      }
      void view.webview.postMessage({
        type: 'from-extension',
        message: { type: 'skills', skills },
      });
    } catch {
      /* no skills available — the menu stays absent */
    }
  }

  private sendL10nBundle(): void {
    const view = this.webviewView;
    if (!view) {
      return;
    }
    const bundlePath = path.join(this.extensionUri.fsPath, 'l10n', `bundle.l10n.${vscode.env.language}.json`);
    let strings: Record<string, string> = {};
    try {
      if (fs.existsSync(bundlePath)) {
        strings = JSON.parse(fs.readFileSync(bundlePath, 'utf-8')) as Record<string, string>;
      }
    } catch {
      this.logger.warn('webview.bundle.failed');
    }
    void view.webview.postMessage({
      type: 'from-extension',
      message: { type: 'l10n_bundle', strings },
    });
  }

  /** Send the referenceable host tools to the webview for the Tools picker. */
  private sendToolsAvailable(): void {
    const view = this.webviewView;
    if (!view) {
      return;
    }
    const tools = HOST_TOOL_DEFINITIONS.filter((t) => !t.hidden).map((t) => ({
      name: t.name,
      label: t.label ?? t.name,
      description: t.description,
    }));
    void view.webview.postMessage({
      type: 'from-extension',
      message: { type: 'tools_available', tools },
    });
  }

  private handleWebviewMessage(msg: { type: string; [key: string]: unknown }): void {
    if (isInteractionCommand(msg)) {
      void this.forwardInteraction(msg);
      return;
    }
    switch (msg.type) {
      case 'prompt': {
        const text = msg.text as string | undefined;
        if (text) {
          const slashCommand = this.parseSlashCommand(text);
          if (slashCommand) {
            void this.handleSlashCommand(slashCommand);
          } else if (/^\/context(?:\s|$)/i.test(text.trim())) {
            void vscode.window.showWarningMessage(vscode.l10n.t('Unknown slash command.'));
          } else {
            if (!this.rpcBridge.prompt(text, { locale: vscode.env.language })) {
              void vscode.window.showWarningMessage(vscode.l10n.t('The xcsh chat worker is unavailable.'));
            }
          }
        }
        break;
      }
      case 'abort':
        this.rpcBridge.abort();
        break;
      case 'set_mode': {
        const mode = msg.mode as string | undefined;
        if (mode) {
          this.rpcBridge.sendCommand({ type: 'set_permission_mode', mode }).catch(() => {});
        }
        break;
      }
      case 'set_thinking': {
        const level = msg.level as string | undefined;
        if (level) {
          this.rpcBridge.sendCommand({ type: 'set_thinking_level', level }).catch(() => {});
        }
        break;
      }
      case 'request_attachment': {
        const category = msg.category as HostAttachmentCategory | undefined;
        if (category) {
          void this.handleAttachmentRequest(category);
        }
        break;
      }
      case 'webview_ready': {
        // The React app has mounted and its listeners are live. Flush anything
        // buffered while the panel was opening, and re-send the l10n bundle
        // (posted during resolve, it can race the listener registration).
        this.webviewReady = true;
        this.sendL10nBundle();
        this.sendToolsAvailable();
        void this.sendSkills();
        this.flushPendingAttachments();
        break;
      }
      default:
        break;
    }
  }

  private async forwardInteraction(msg: import('./types').RpcCommand): Promise<void> {
    const post = (message: unknown) => this.webviewView?.webview.postMessage({ type: 'from-extension', message });
    try {
      const reply = await this.rpcBridge.sendCommand({ ...msg });
      if (msg.type === 'interaction_snapshot' && reply.success) {
        const data = reply.data as {
          sessionId: string;
          snapshot: { revision: number; pending: unknown[] };
          plan?: unknown;
        };
        await post({
          type: 'interaction_snapshot',
          sessionId: data.sessionId,
          ...data.snapshot,
          plan: data.plan,
        });
      } else if ('responseId' in msg) {
        await post({
          type: 'interaction_receipt',
          responseId: String(msg.responseId),
          accepted: reply.success && (reply.data as { accepted?: boolean } | undefined)?.accepted === true,
        });
      }
    } catch {
      if ('responseId' in msg) {
        await post({
          type: 'interaction_receipt',
          responseId: String(msg.responseId),
          accepted: false,
        });
      }
    }
  }

  /**
   * Match the local commands advertised by the webview composer. Arguments are
   * accepted so prompts such as `/login list` retain the same local semantics
   * instead of being sent to the model as an open-ended agent request.
   */
  private parseSlashCommand(text: string): { command: 'status' | 'login' | 'resources'; args: string } | null {
    const match = /^\/(status|login|resources)(?:\s+(.*))?$/i.exec(text.trim());
    const command = match?.[1]?.toLowerCase();
    if (command === 'status' || command === 'login' || command === 'resources') {
      return { command, args: match?.[2]?.trim() ?? '' };
    }
    return null;
  }

  /** Resolve a sidebar slash command locally and always settle its UI turn. */
  private async handleSlashCommand(input: { command: 'status' | 'login' | 'resources'; args: string }): Promise<void> {
    let response: string;
    const { command, args } = input;

    if (command === 'status') {
      try {
        response = formatStatusResponse(await this.rpcBridge.getIntegrations());
      } catch {
        response = vscode.l10n.t('Unable to fetch integration status. Is xcsh running?');
      }
    } else {
      try {
        const activeContext = await this.contextManager.getActiveContext();
        if (command === 'login') {
          const [subcommand, ...selectorParts] = args.split(/\s+/);
          if (!args) {
            await vscode.commands.executeCommand('xcsh.openLoginPicker');
            response = vscode.l10n.t('Opened the native profile picker.');
          } else if (subcommand?.toLowerCase() === 'list') {
            response = formatContextList(await this.contextManager.getContexts(), activeContext);
          } else if (subcommand?.toLowerCase() === 'show') {
            const selector = selectorParts.join(' ');
            response = formatContextShow(
              selector ? findContextProfile(await this.contextManager.getContexts(), selector) : activeContext,
            );
          } else {
            await vscode.commands.executeCommand('xcsh.openLoginPicker');
            response = vscode.l10n.t('Profile changes use the native profile picker.');
          }
        } else if (!activeContext) {
          response = vscode.l10n.t(
            'No active F5 login profile. Use the **xcsh: Create F5 Login Profile** command to configure one.',
          );
        } else {
          response = [
            `**${vscode.l10n.t('Resources')}:** ${vscode.l10n.t('F5 login profile active')}`,
            '',
            vscode.l10n.t(
              'Browse resources in the **xcsh** sidebar (Explorer tree view) for full resource listing, viewing, and editing.',
            ),
          ].join('\n\n');
        }
      } catch {
        response = vscode.l10n.t('Unable to read the F5 login profile.');
      }
    }

    const view = this.webviewView;
    if (!view) {
      return;
    }
    await view.webview.postMessage({
      type: 'from-extension',
      message: { type: 'message_update', text: response },
    });
    await view.webview.postMessage({
      type: 'from-extension',
      message: { type: 'turn_end' },
    });
  }

  /**
   * Inject content into the chat input as a context attachment (a removable
   * chip folded into the next prompt). Used by the resource webview button and
   * the tree "Add to xcsh chat" command. Callers should focus the panel first
   * so the webview resolves; delivery is buffered until the webview is ready.
   */
  attachContext(name: string, content: string): void {
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_ATTACHMENT_BYTES) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t(
          'Content too large to attach ({0}KB). Maximum is {1}KB.',
          Math.round(bytes / 1024),
          Math.round(MAX_ATTACHMENT_BYTES / 1024),
        ),
      );
      return;
    }
    const attachment: FileAttachment = {
      id: randomUUID(),
      kind: 'file',
      label: name,
      dedupKey: `file:${name}`,
      content,
      path: name,
    };
    this.postAttachment(attachment);
  }

  /** Buffer an attachment and flush it to the webview once it is ready. */
  private postAttachment(attachment: Attachment): void {
    this.pendingAttachments.push(attachment);
    this.flushPendingAttachments();
  }

  /** Post any buffered attachments to the webview once it is live and ready. */
  private flushPendingAttachments(): void {
    const view = this.webviewView;
    if (!view || !this.webviewReady || this.pendingAttachments.length === 0) {
      return;
    }
    const pending = this.pendingAttachments;
    this.pendingAttachments = [];
    for (const attachment of pending) {
      void view.webview.postMessage({
        type: 'from-extension',
        message: { type: 'attachment_added', attachment },
      });
    }
  }

  /** Run the picker for a category and deliver each resolved attachment. */
  private async handleAttachmentRequest(category: HostAttachmentCategory): Promise<void> {
    try {
      const attachments = await resolveAttachments(category);
      for (const attachment of attachments) {
        this.postAttachment(attachment);
      }
    } catch {
      this.logger.error('webview.attachment.failed');
    }
  }

  private getHtmlContent(webview: vscode.Webview, distPath: vscode.Uri): string {
    const indexPath = path.join(distPath.fsPath, 'index.html');

    try {
      let html = fs.readFileSync(indexPath, 'utf-8');

      const assetUri = webview.asWebviewUri(vscode.Uri.joinPath(distPath, 'assets'));
      html = html.replace(/\/assets\//g, `${assetUri.toString()}/`);
      html = html.replace(
        /<head>/,
        `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource}; img-src ${webview.cspSource} data:; font-src ${webview.cspSource} data:;">`,
      );

      return html;
    } catch {
      return '<!DOCTYPE html><html><body><p>xcsh webview not built. Run <code>npm run build:webview</code>.</p></body></html>';
    }
  }
}
