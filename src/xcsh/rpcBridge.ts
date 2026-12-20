// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as crypto from 'node:crypto';
import * as readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import * as vscode from 'vscode';
import { getLogger } from '../utils/logger';
import type {
  IntegrationsResponse,
  MessageUpdate,
  ModelInfo,
  RpcCommand,
  RpcEvent,
  RpcResponse,
  RpcSessionState,
  SkillInfo,
} from './types';

const COMMAND_TIMEOUT_MS = 30_000;

type EventHandler<T extends RpcEvent = RpcEvent> = (event: T) => void;

interface PendingCommand {
  resolve: (response: RpcResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * JSONL protocol bridge for xcsh RPC communication.
 *
 * Commands are written to stdin as JSON followed by newline.
 * Responses and events are read from stdout line by line.
 * Responses have `type: 'response'` and correlate by `id`.
 * All other JSON objects are events dispatched to registered handlers.
 */
export class XcshRpcBridge implements vscode.Disposable {
  private readonly logger = getLogger();
  private stdin?: Writable;
  private stdout?: Readable;
  private rl: readline.Interface | null = null;

  private readonly pendingCommands = new Map<string, PendingCommand>();
  private readonly eventListeners = new Map<string, Set<EventHandler>>();

  constructor(stdin?: Writable, stdout?: Readable) {
    this.stdin = stdin;
    this.stdout = stdout;
  }

  /**
   * Initialize the readline interface for parsing JSONL from stdout.
   */
  init(): void {
    if (this.rl || !this.stdout) {
      return;
    }

    this.rl = readline.createInterface({
      input: this.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    });

    this.rl.on('line', (line) => {
      this.handleLine(line);
    });

    this.rl.on('close', () => {
      // Reject all pending commands on stream close
      for (const [id, pending] of this.pendingCommands) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Stream closed'));
        this.pendingCommands.delete(id);
      }
    });
  }

  /**
   * Send a command and wait for the correlated response.
   */
  async sendCommand(cmd: RpcCommand): Promise<RpcResponse> {
    const stdin = this.stdin;
    if (!stdin || stdin.destroyed) {
      throw new Error('The xcsh worker is unavailable');
    }
    const id = cmd.id ?? crypto.randomUUID();
    const toSend: RpcCommand = { ...cmd, id };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(id);
        reject(new Error(`Command ${cmd.type} timed out`));
      }, COMMAND_TIMEOUT_MS);

      this.pendingCommands.set(id, { resolve, reject, timer });

      const line = `${JSON.stringify(toSend)}\n`;
      stdin.write(line, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingCommands.delete(id);
          reject(new Error('Command write failed'));
        }
      });
    });
  }

  /**
   * Fire-and-forget: send a prompt to xcsh.
   */
  prompt(text: string, options?: Record<string, unknown>): boolean {
    if (!this.stdin || this.stdin.destroyed) {
      return false;
    }
    const cmd: RpcCommand = { type: 'prompt', message: text, ...options };
    this.stdin.write(`${JSON.stringify(cmd)}\n`);
    return true;
  }

  /**
   * Send an abort command to cancel current operation.
   */
  abort(): void {
    const cmd: RpcCommand = { type: 'abort' };
    this.stdin?.write(`${JSON.stringify(cmd)}\n`);
  }

  // ───────── convenience methods ─────────

  async getState(): Promise<RpcSessionState> {
    const response = await this.sendCommand({ type: 'get_state' });
    if (!response.success) {
      throw new Error('Failed to get state');
    }
    return response.data as RpcSessionState;
  }

  async setModel(provider: string, modelId: string): Promise<void> {
    const response = await this.sendCommand({ type: 'set_model', provider, modelId });
    if (!response.success) {
      throw new Error('Failed to set model');
    }
  }

  async getAvailableModels(): Promise<ModelInfo[]> {
    const response = await this.sendCommand({ type: 'get_available_models' });
    if (!response.success) {
      throw new Error('Failed to get available models');
    }
    return (response.data as { models: ModelInfo[] }).models;
  }

  /** The session's loaded skills, for the composer's Skills submenu (xcsh #2407).
   *  Enumeration only — invoking one is just a prompt beginning `/name`. */
  async listSkills(): Promise<SkillInfo[]> {
    const response = await this.sendCommand({ type: 'list_skills' });
    if (!response.success) {
      throw new Error('Failed to list skills');
    }
    return (response.data as { skills: SkillInfo[] }).skills;
  }

  async getIntegrations(): Promise<IntegrationsResponse> {
    const response = await this.sendCommand({ type: 'get_integrations' });
    if (!response.success) {
      throw new Error('Failed to get integrations');
    }
    return response.data as IntegrationsResponse;
  }

  async setPermissionMode(mode: string): Promise<void> {
    const response = await this.sendCommand({ type: 'set_permission_mode', mode });
    if (!response.success) {
      throw new Error('Failed to set permission mode');
    }
  }

  async setThinkingLevel(level: string): Promise<void> {
    const response = await this.sendCommand({ type: 'set_thinking_level', level });
    if (!response.success) {
      throw new Error('Failed to set thinking level');
    }
  }

  async setLocale(locale: string): Promise<void> {
    const response = await this.sendCommand({ type: 'set_locale', locale });
    if (!response.success) {
      throw new Error('Failed to set locale');
    }
  }

  // ───────── event handling ─────────

  /**
   * Register an event listener. Returns a Disposable to unregister.
   */
  onEvent<T extends RpcEvent>(type: string, handler: EventHandler<T>): vscode.Disposable {
    let handlers = this.eventListeners.get(type);
    if (!handlers) {
      handlers = new Set();
      this.eventListeners.set(type, handlers);
    }
    handlers.add(handler as EventHandler);

    return new vscode.Disposable(() => {
      handlers?.delete(handler as EventHandler);
    });
  }

  /**
   * Convenience: listen for assistant text deltas from message_update events.
   *
   * xcsh message_update events may arrive in several formats:
   *   1. Nested: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "chunk" } }
   *   2. Direct: { type: "message_update", text: "chunk" }
   *   3. Delta:  { type: "message_update", delta: "chunk" }
   *   4. Content: { type: "message_update", content: "chunk" }
   * This method normalises all variants into a simplified { text } object.
   */
  onMessageStream(handler: (event: MessageUpdate) => void): vscode.Disposable {
    return this.onEvent('message_update', (raw) => {
      const obj = raw as Record<string, unknown>;

      const assistantEvent = obj.assistantMessageEvent as { type: string; delta?: string } | undefined;
      if (assistantEvent?.type === 'text_delta' && typeof assistantEvent.delta === 'string') {
        handler({ type: 'message_update', text: assistantEvent.delta });
        return;
      }

      if (typeof obj.text === 'string') {
        handler({ type: 'message_update', text: obj.text });
        return;
      }

      if (typeof obj.delta === 'string') {
        handler({ type: 'message_update', text: obj.delta });
        return;
      }

      if (typeof obj.content === 'string') {
        handler({ type: 'message_update', text: obj.content });
        return;
      }

      this.logger.debug('rpc.message.invalid');
    });
  }

  // ───────── internal line processing ─────────

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.logger.debug('rpc.message.invalid');
      return;
    }

    if (typeof parsed !== 'object' || parsed === null) {
      return;
    }

    const obj = parsed as Record<string, unknown>;

    // Check if this is a response to a pending command
    if (obj.type === 'response' && typeof obj.id === 'string') {
      const pending = this.pendingCommands.get(obj.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingCommands.delete(obj.id);
        pending.resolve(obj as unknown as RpcResponse);
        return;
      }
    }

    // Otherwise, treat as an event
    const eventType = obj.type as string | undefined;
    if (eventType) {
      this.dispatchEvent(eventType, obj as RpcEvent);
    }
  }

  private dispatchEvent(type: string, event: RpcEvent): void {
    const handlers = this.eventListeners.get(type);
    if (handlers) {
      for (const handler of handlers) {
        try {
          handler(event);
        } catch {
          this.logger.error('rpc.handler.failed');
        }
      }
    }
  }

  // ───────── reconnection ─────────

  disconnect(): void {
    for (const [, pending] of this.pendingCommands) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Bridge reconnecting'));
    }
    this.pendingCommands.clear();
    this.rl?.close();
    this.rl = null;
    this.stdin = undefined;
    this.stdout = undefined;
    this.dispatchEvent('worker_disconnected', { type: 'worker_disconnected' });
  }

  reconnect(newStdin: Writable, newStdout: Readable): void {
    if (this.stdin) {
      this.disconnect();
    }
    this.stdin = newStdin;
    this.stdout = newStdout;
    this.init();
  }

  // ───────── disposal ─────────

  dispose(): void {
    for (const [, pending] of this.pendingCommands) {
      clearTimeout(pending.timer);
    }
    this.pendingCommands.clear();
    this.eventListeners.clear();
    this.rl?.close();
  }
}
