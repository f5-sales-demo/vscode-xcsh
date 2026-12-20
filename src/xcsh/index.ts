// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import type { ContextManagerInterface } from '../config/contextTypes';
import { getLogger } from '../utils/logger';
import { registerChatParticipant } from './chatParticipant';
import {
  contextLaunchEnvironment,
  offerContextHandoffUpgrade,
  supportsContextHandoff,
  verifiedLaunchHandoff,
} from './contextHandoff';
import { HerdrBinding } from './herdrBinding';
import { HOST_TOOL_DEFINITIONS, handleHostToolCall } from './hostTools';
import { registerKiroChatCommands } from './kiroNativeChat';
import { registerLanguageModelProvider } from './languageModelProvider';
import { registerLanguageModelTools } from './languageModelTools';
import { XcshPanelProvider } from './panelProvider';
import { XcshProcessManager } from './processManager';
import { XcshRpcBridge } from './rpcBridge';
import { createXcshStatusBar } from './statusBar';
import { registerTerminalIntegration } from './terminalIntegration';
import type { RpcCommand, RpcHostToolCall } from './types';

function registerHostToolsOnBridge(bridge: XcshRpcBridge): void {
  const logger = getLogger();

  bridge
    .sendCommand({
      type: 'set_host_tools',
      tools: HOST_TOOL_DEFINITIONS,
    })
    .then(() => {
      logger.info('integration.activation.completed');
    })
    .catch(() => {
      logger.warn('integration.activation.failed');
    });
}

/**
 * Activate the xcsh subsystem.
 *
 * This is the single entry point called from `extension.ts`.
 * It orchestrates process management, RPC bridging, host tools,
 * and all UI integrations (chat participant, language model,
 * chat panel, terminal).
 */
export async function activateXcsh(
  extensionContext: vscode.ExtensionContext,
  contextManager: ContextManagerInterface,
): Promise<void> {
  const logger = getLogger();
  const config = vscode.workspace.getConfiguration('xcsh');

  // Check if xcsh is enabled
  if (!config.get<boolean>('xcsh.enabled', true)) {
    logger.info('integration.activation.disabled');
    return;
  }

  logger.info('integration.activation.started');
  const usesNativeChat = registerKiroChatCommands(extensionContext);

  // Detect secondary sidebar support (VS Code >= 1.106)
  const versionParts = vscode.version.split('.').map(Number);
  const major = versionParts[0] ?? 0;
  const minor = versionParts[1] ?? 0;
  const supportsSecondarySidebar = major > 1 || (major === 1 && minor >= 106);
  if (!supportsSecondarySidebar) {
    void vscode.commands.executeCommand('setContext', 'xcsh:doesNotSupportSecondarySidebar', true);
  }

  const getWorkspaceCwd = (): string | undefined => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  // Create process manager and configure env from active context
  const processManager = new XcshProcessManager();
  const herdrBinding = new HerdrBinding(extensionContext);
  processManager.setEnvironmentResolver(() => herdrBinding.resolveEnvironment());
  extensionContext.subscriptions.push(processManager);
  extensionContext.subscriptions.push(
    vscode.commands.registerCommand('xcsh.xcsh.pairHerdr', async () => {
      const payload = await vscode.window.showInputBox({
        prompt: 'Paste the one-time payload from `herdr context issue` in the target pane',
        password: true,
        ignoreFocusOut: true,
      });
      if (!payload) {
        return;
      }
      try {
        const pane = await herdrBinding.pair(payload);
        await processManager.restart();
        void vscode.window.showInformationMessage(`xcsh paired with Herdr pane ${pane.pane_id}`);
      } catch {
        void vscode.window.showErrorMessage('Unable to pair with Herdr. Generate a new pairing payload and try again.');
      }
    }),
    vscode.commands.registerCommand('xcsh.xcsh.disconnectHerdr', async () => {
      await herdrBinding.disconnect();
      await processManager.restart();
      void vscode.window.showInformationMessage('xcsh disconnected from Herdr');
    }),
  );

  const rpcBridge = new XcshRpcBridge();
  let warned = false;
  let runningScope: string | undefined;
  processManager.setLaunchEnvironment(async (binary) => {
    if (!(await supportsContextHandoff(binary))) {
      if (!warned) {
        warned = true;
        void offerContextHandoffUpgrade();
      }
      return undefined;
    }
    warned = false;
    const launch = await verifiedLaunchHandoff(contextManager);
    if (!launch) {
      return undefined;
    }
    const { handoff } = launch;
    runningScope = JSON.stringify([getWorkspaceCwd(), handoff]);
    return contextLaunchEnvironment(handoff);
  });
  extensionContext.subscriptions.push(rpcBridge);
  rpcBridge.onEvent('host_tool_call', (event) => {
    const call = event as unknown as RpcHostToolCall;
    void handleHostToolCall(call).then((result) => {
      rpcBridge.sendCommand(result as unknown as RpcCommand).catch(() => {
        logger.error('host-tool.failed');
      });
    });
  });
  extensionContext.subscriptions.push(
    processManager.onDidSpawn((child) => {
      if (!child.stdin || !child.stdout) {
        return;
      }
      rpcBridge.reconnect(child.stdin, child.stdout);
      registerHostToolsOnBridge(rpcBridge);
      rpcBridge.setLocale(vscode.env.language).catch(() => {});
    }),
    processManager.onDidChangeStatus((status) => {
      if (status !== 'running') {
        rpcBridge.disconnect();
      }
    }),
    contextManager.onDidChangeContext(async () => {
      const next = JSON.stringify([getWorkspaceCwd(), await contextManager.getHandoff?.()]);
      if (runningScope !== next) {
        runningScope = next;
        rpcBridge.disconnect();
        processManager.setCwd(getWorkspaceCwd());
        await processManager.restart();
      }
    }),
  );

  if (!usesNativeChat) {
    // Register Language Model Tools for agent mode
    registerLanguageModelTools(extensionContext);

    // Conditionally register Chat Participant
    if (config.get<boolean>('xcsh.chatParticipantEnabled', true)) {
      try {
        registerChatParticipant(extensionContext, rpcBridge, contextManager);
      } catch {
        logger.warn('integration.activation.failed');
      }
    }

    // Conditionally register Language Model Provider
    if (config.get<boolean>('xcsh.languageModelEnabled', true)) {
      try {
        registerLanguageModelProvider(extensionContext, rpcBridge);
      } catch {
        logger.warn('integration.activation.failed');
      }
    }

    // Register the xcsh panel (activity bar fallback + secondary sidebar)
    const panelProvider = new XcshPanelProvider(extensionContext.extensionUri, rpcBridge, contextManager);
    extensionContext.subscriptions.push(
      vscode.window.registerWebviewViewProvider(XcshPanelProvider.viewType, panelProvider),
    );
    extensionContext.subscriptions.push(
      vscode.window.registerWebviewViewProvider(XcshPanelProvider.viewTypeSecondary, panelProvider),
    );

    const focusPanelCommand = supportsSecondarySidebar ? 'xcsh.xcshPanelSecondary.focus' : 'xcsh.xcshPanel.focus';

    extensionContext.subscriptions.push(
      vscode.commands.registerCommand('xcsh.xcsh.openPanel', () => {
        const panelMode = vscode.workspace.getConfiguration('xcsh').get<string>('xcsh.panelMode', 'webview');
        if (panelMode === 'terminal') {
          void vscode.commands.executeCommand('xcsh.xcsh.openTerminal');
        } else {
          void vscode.commands.executeCommand(focusPanelCommand);
        }
      }),
    );

    extensionContext.subscriptions.push(
      vscode.commands.registerCommand('xcsh.xcsh.newSession', () => {
        void vscode.commands.executeCommand(focusPanelCommand);
      }),
    );

    // Inject a resource JSON payload into the chat input as a context attachment.
    // Invoked by the resource webview button and the tree "Add to xcsh chat"
    // command; both pass { name, content }. Always focus the webview panel — a
    // context chip needs the webview even when panelMode is 'terminal'.
    extensionContext.subscriptions.push(
      vscode.commands.registerCommand('xcsh.attachToChat', async (arg?: { name?: string; content?: string }) => {
        if (typeof arg?.name !== 'string' || typeof arg?.content !== 'string') {
          logger.warn('webview.attachment.failed');
          return;
        }
        await vscode.commands.executeCommand(focusPanelCommand);
        panelProvider.attachContext(arg.name, arg.content);
      }),
    );
  }

  // Register terminal integration
  registerTerminalIntegration(extensionContext, contextManager);
  createXcshStatusBar(extensionContext.subscriptions);

  // Register restart command
  extensionContext.subscriptions.push(
    vscode.commands.registerCommand('xcsh.xcsh.restart', async () => {
      processManager.setCwd(getWorkspaceCwd());
      await processManager.restart();

      void vscode.window.showInformationMessage('xcsh restarted');
      logger.info('integration.activation.completed');
    }),
  );

  // Auto-start if configured
  if (config.get<boolean>('xcsh.autoStart', true)) {
    processManager.setCwd(getWorkspaceCwd());
    await processManager.start();
    logger.info('integration.activation.completed');
  }

  logger.info('integration.activation.completed');
}
