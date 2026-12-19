// webview/src/main.tsx
// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import ReactDOM from 'react-dom/client';
import { SessionView } from './components/SessionView';
import { setL10nBundle } from './lib/i18n';
import type { ExtensionMessage } from './protocol';
import { initProtocol, on } from './protocol';
import type { ChatReferenceWire } from './state/session';
import { createNewSession, getActiveSession } from './state/sessions';
import './styles/webview.css';
import { injectTokens, PANEL_CSS } from './vendored/chat-ui';

// Initialize protocol and session
injectTokens(document);
const sharedStyle = document.createElement('style');
sharedStyle.textContent = PANEL_CSS;
document.head.append(sharedStyle);
initProtocol();
createNewSession();

function handleMessageUpdate(msg: ExtensionMessage): void {
  const session = getActiveSession();
  if (session && typeof msg.text === 'string') {
    session.appendAssistantText(msg.text);
  }
}

function handleToolStart(msg: ExtensionMessage): void {
  const session = getActiveSession();
  if (session && typeof msg.toolName === 'string' && typeof msg.toolCallId === 'string') {
    session.addToolStart(msg.toolName, msg.toolCallId, msg.args);
  }
}

function handleToolEnd(msg: ExtensionMessage): void {
  const session = getActiveSession();
  if (session && typeof msg.toolCallId === 'string') {
    session.endToolUse(msg.toolCallId, msg.result, msg.isError === true);
  }
}

function handleTurnEnd(): void {
  const session = getActiveSession();
  if (session) {
    session.endTurn();
  }
}

function handleReferences(msg: ExtensionMessage): void {
  const session = getActiveSession();
  if (session && Array.isArray(msg.references)) {
    session.setReferences(msg.references as ChatReferenceWire[]);
  }
}

function handleL10nBundle(msg: ExtensionMessage): void {
  if (msg.strings && typeof msg.strings === 'object') {
    setL10nBundle(msg.strings as Record<string, string>);
  }
}

on('worker_disconnected', () => {
  createNewSession();
});
on('message_update', handleMessageUpdate);
on('tool_execution_start', handleToolStart);
on('tool_execution_end', handleToolEnd);
on('turn_end', handleTurnEnd);
on('references', handleReferences);
on('l10n_bundle', handleL10nBundle);

const rootEl = document.getElementById('root');
if (rootEl) {
  ReactDOM.createRoot(rootEl).render(<SessionView />);
}
