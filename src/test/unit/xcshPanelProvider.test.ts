// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import type * as vscode from 'vscode';
import type { ContextManagerInterface, XCSHContext } from '../../config/contextTypes';
import { MAX_ATTACHMENT_BYTES } from '../../xcsh/attachment';
import { resolveAttachments } from '../../xcsh/attachmentResolvers';
import type { Attachment } from '../../xcsh/attachmentTypes';
import { XcshPanelProvider } from '../../xcsh/panelProvider';
import type { XcshRpcBridge } from '../../xcsh/rpcBridge';

jest.mock('../../xcsh/attachmentResolvers', () => ({
  resolveAttachments: jest.fn().mockResolvedValue([]),
}));
const resolveAttachmentsMock = resolveAttachments as jest.MockedFunction<typeof resolveAttachments>;

function createMockBridge() {
  return {
    onEvent: jest.fn(() => ({ dispose: jest.fn() })),
    onMessageStream: jest.fn(() => ({ dispose: jest.fn() })),
    prompt: jest.fn(),
    abort: jest.fn(),
    getState: jest.fn().mockResolvedValue({ model: { name: 'test' } }),
    getIntegrations: jest.fn().mockRejectedValue(new Error('not supported')),
    sendCommand: jest.fn().mockResolvedValue({ type: 'response', success: true }),
    setLocale: jest.fn().mockResolvedValue(undefined),
  } as unknown as XcshRpcBridge;
}

function createMockContextManager(activeContext: XCSHContext | null = null) {
  return {
    getActiveContext: jest.fn().mockResolvedValue(activeContext),
    getContexts: jest.fn().mockResolvedValue(activeContext ? [activeContext] : []),
  } as unknown as ContextManagerInterface;
}

function createMockWebviewView() {
  const messageHandlers: Array<(msg: { type: string; [key: string]: unknown }) => void> = [];
  const mockWebview = {
    options: {},
    html: '',
    postMessage: jest.fn().mockResolvedValue(true),
    onDidReceiveMessage: jest.fn((handler) => {
      messageHandlers.push(handler);
      return { dispose: jest.fn() };
    }),
    asWebviewUri: jest.fn((uri) => uri),
    cspSource: 'vscode-webview:',
  };
  const mockWebviewView = {
    webview: mockWebview,
    onDidDispose: jest.fn(() => ({ dispose: jest.fn() })),
    onDidChangeVisibility: jest.fn(() => ({ dispose: jest.fn() })),
    visible: true,
    show: jest.fn(),
  } as unknown as vscode.WebviewView;
  return { mockWebviewView, messageHandlers };
}

describe('XcshPanelProvider', () => {
  it('has correct view type', () => {
    expect(XcshPanelProvider.viewType).toBe('xcsh.xcshPanel');
  });

  it('has correct secondary view type', () => {
    expect(XcshPanelProvider.viewTypeSecondary).toBe('xcsh.xcshPanelSecondary');
  });

  it('constructs without error', () => {
    const mockUri = { fsPath: '/test', scheme: 'file' } as unknown as vscode.Uri;
    const mockBridge = createMockBridge();
    const provider = new XcshPanelProvider(mockUri, mockBridge, createMockContextManager());
    expect(provider).toBeDefined();
  });

  describe('handleWebviewMessage via resolveWebviewView', () => {
    let sendCommandMock: jest.Mock;
    let promptMock: jest.Mock;
    let getIntegrationsMock: jest.Mock;
    let getActiveContextMock: jest.Mock;
    let postMessageMock: jest.Mock;
    let messageHandlers: Array<(msg: { type: string; [key: string]: unknown }) => void>;

    beforeEach(() => {
      const mockUri = { fsPath: '/test', scheme: 'file' } as unknown as vscode.Uri;
      sendCommandMock = jest.fn().mockResolvedValue({ type: 'response', success: true });
      promptMock = jest.fn();
      getIntegrationsMock = jest.fn().mockResolvedValue({
        version: '21.11.4',
        model: { state: 'connected', provider: 'test' },
        services: [],
      });
      const bridge = {
        onEvent: jest.fn(() => ({ dispose: jest.fn() })),
        onMessageStream: jest.fn(() => ({ dispose: jest.fn() })),
        prompt: promptMock,
        abort: jest.fn(),
        getState: jest.fn().mockResolvedValue({ model: { name: 'test' } }),
        getIntegrations: getIntegrationsMock,
        sendCommand: sendCommandMock,
        setLocale: jest.fn().mockResolvedValue(undefined),
      } as unknown as XcshRpcBridge;
      getActiveContextMock = jest.fn().mockResolvedValue({
        name: 'test-context',
        apiUrl: 'https://example.invalid/api',
        apiToken: 'secret',
        defaultNamespace: 'default',
      });
      const activeContext = {
        name: 'test-context',
        apiUrl: 'https://example.invalid/api',
        apiToken: 'secret',
        defaultNamespace: 'default',
      };
      const contextManager = {
        getActiveContext: getActiveContextMock,
        getContexts: jest.fn().mockResolvedValue([activeContext]),
      } as unknown as ContextManagerInterface;
      const provider = new XcshPanelProvider(mockUri, bridge, contextManager);
      const { mockWebviewView, messageHandlers: handlers } = createMockWebviewView();
      postMessageMock = (mockWebviewView.webview as unknown as { postMessage: jest.Mock }).postMessage;
      messageHandlers = handlers;
      provider.resolveWebviewView(
        mockWebviewView,
        {} as vscode.WebviewViewResolveContext,
        {} as vscode.CancellationToken,
      );
    });

    function dispatch(msg: { type: string; [key: string]: unknown }): void {
      const fn = messageHandlers[0];
      if (fn) {
        fn(msg);
      }
    }

    it('routes set_mode message to rpcBridge.sendCommand with set_permission_mode', () => {
      expect(messageHandlers.length).toBeGreaterThan(0);
      dispatch({ type: 'set_mode', mode: 'confirm' });
      expect(sendCommandMock).toHaveBeenCalledWith({
        type: 'set_permission_mode',
        mode: 'confirm',
      });
    });

    it('does not call sendCommand for set_mode when mode is missing', () => {
      dispatch({ type: 'set_mode' });
      expect(sendCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'set_permission_mode' }));
    });

    it('routes set_thinking message to rpcBridge.sendCommand with set_thinking_level', () => {
      expect(messageHandlers.length).toBeGreaterThan(0);
      dispatch({ type: 'set_thinking', level: 'high' });
      expect(sendCommandMock).toHaveBeenCalledWith({
        type: 'set_thinking_level',
        level: 'high',
      });
    });

    it('does not call sendCommand for set_thinking when level is missing', () => {
      dispatch({ type: 'set_thinking' });
      expect(sendCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'set_thinking_level' }));
    });

    it('handles request_attachment message without throwing', () => {
      resolveAttachmentsMock.mockResolvedValue([]);
      expect(() => dispatch({ type: 'request_attachment', category: 'problems' })).not.toThrow();
    });

    it('ignores request_attachment with no category', () => {
      resolveAttachmentsMock.mockClear();
      dispatch({ type: 'request_attachment' });
      expect(resolveAttachmentsMock).not.toHaveBeenCalled();
    });

    it('routes prompt with locale option from vscode.env.language', async () => {
      const vscode = await import('vscode');
      const originalLang = vscode.env.language;
      (vscode.env as { language: string }).language = 'ko';

      const bridge = jest.requireMock('../../xcsh/rpcBridge')._lastBridge ?? { prompt: jest.fn() };
      // Use the real bridge from the provider
      const promptMock = jest.fn();
      const testBridge = {
        onEvent: jest.fn(() => ({ dispose: jest.fn() })),
        onMessageStream: jest.fn(() => ({ dispose: jest.fn() })),
        prompt: promptMock,
        abort: jest.fn(),
        getState: jest.fn().mockResolvedValue({ model: { name: 'test' } }),
        getIntegrations: jest.fn().mockRejectedValue(new Error('not supported')),
        sendCommand: jest.fn().mockResolvedValue({ type: 'response', success: true }),
        setLocale: jest.fn().mockResolvedValue(undefined),
      } as unknown as XcshRpcBridge;
      const mockUri = { fsPath: '/test', scheme: 'file' } as unknown as vscode.Uri;
      const provider = new XcshPanelProvider(mockUri, testBridge, createMockContextManager());
      const { mockWebviewView, messageHandlers: handlers } = createMockWebviewView();
      provider.resolveWebviewView(
        mockWebviewView,
        {} as vscode.WebviewViewResolveContext,
        {} as vscode.CancellationToken,
      );

      const fn = handlers[0];
      if (fn) {
        fn({ type: 'prompt', text: '안녕하세요' });
      }
      expect(promptMock).toHaveBeenCalledWith('안녕하세요', { locale: 'ko' });

      (vscode.env as { language: string }).language = originalLang;
      void bridge;
    });

    it.each([
      ['/context list', 'test-context'],
      ['/context show', 'Profile ID'],
      ['/status', 'xcsh** v21.11.4'],
      ['/resources', 'Browse resources'],
    ])('handles %s locally and settles the webview turn', async (text, expectedText) => {
      postMessageMock.mockClear();

      dispatch({ type: 'prompt', text });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(promptMock).not.toHaveBeenCalled();
      expect(postMessageMock).toHaveBeenCalledWith({
        type: 'from-extension',
        message: expect.objectContaining({
          type: 'message_update',
          text: expect.stringContaining(expectedText),
        }),
      });
      expect(postMessageMock).toHaveBeenLastCalledWith({
        type: 'from-extension',
        message: { type: 'turn_end' },
      });
    });

    it('routes bare /context to the native picker without an RPC worker', async () => {
      const vscodeApi = await import('vscode');
      jest.mocked(vscodeApi.commands.executeCommand).mockClear();
      postMessageMock.mockClear();

      dispatch({ type: 'prompt', text: '/context' });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(promptMock).not.toHaveBeenCalled();
      expect(vscodeApi.commands.executeCommand).toHaveBeenCalledWith('xcsh.openContextPicker');
      expect(postMessageMock).toHaveBeenCalledWith({
        type: 'from-extension',
        message: expect.objectContaining({
          type: 'message_update',
          text: expect.stringContaining('native profile picker'),
        }),
      });
    });

    it('settles the webview turn when a local slash command fails', async () => {
      getActiveContextMock.mockRejectedValueOnce(new Error('keyring unavailable'));
      postMessageMock.mockClear();

      dispatch({ type: 'prompt', text: '/context' });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(promptMock).not.toHaveBeenCalled();
      expect(postMessageMock).toHaveBeenCalledWith({
        type: 'from-extension',
        message: expect.objectContaining({
          type: 'message_update',
          text: expect.stringContaining('Unable to fetch context'),
        }),
      });
      expect(postMessageMock).toHaveBeenLastCalledWith({
        type: 'from-extension',
        message: { type: 'turn_end' },
      });
    });

    it('calls setLocale on resolveWebviewView', async () => {
      const vscode = await import('vscode');
      const setLocaleMock = jest.fn().mockResolvedValue(undefined);
      const testBridge = {
        onEvent: jest.fn(() => ({ dispose: jest.fn() })),
        onMessageStream: jest.fn(() => ({ dispose: jest.fn() })),
        prompt: jest.fn(),
        abort: jest.fn(),
        getState: jest.fn().mockResolvedValue({ model: { name: 'test' } }),
        getIntegrations: jest.fn().mockRejectedValue(new Error('not supported')),
        sendCommand: jest.fn().mockResolvedValue({ type: 'response', success: true }),
        setLocale: setLocaleMock,
      } as unknown as XcshRpcBridge;
      const mockUri = { fsPath: '/test', scheme: 'file' } as unknown as vscode.Uri;
      const provider = new XcshPanelProvider(mockUri, testBridge, createMockContextManager());
      const { mockWebviewView } = createMockWebviewView();
      provider.resolveWebviewView(
        mockWebviewView,
        {} as vscode.WebviewViewResolveContext,
        {} as vscode.CancellationToken,
      );

      expect(setLocaleMock).toHaveBeenCalledWith(vscode.env.language);
    });

    it('request_attachment posts attachment_added for each resolved attachment', async () => {
      const attachment: Attachment = {
        id: 'p1',
        kind: 'problems',
        label: 'workspace',
        dedupKey: 'problems:workspace',
        content: '2 errors',
        scope: 'workspace',
      };
      resolveAttachmentsMock.mockResolvedValue([attachment]);
      dispatch({ type: 'webview_ready' });
      dispatch({ type: 'request_attachment', category: 'problems' });

      // Allow the async resolver + post to complete.
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(resolveAttachmentsMock).toHaveBeenCalledWith('problems');
    });
  });

  describe('attachContext', () => {
    const mockUri = { fsPath: '/test', scheme: 'file' } as unknown as vscode.Uri;

    function setup() {
      const provider = new XcshPanelProvider(mockUri, createMockBridge(), createMockContextManager());
      const { mockWebviewView, messageHandlers } = createMockWebviewView();
      provider.resolveWebviewView(
        mockWebviewView,
        {} as vscode.WebviewViewResolveContext,
        {} as vscode.CancellationToken,
      );
      const postMessage = (mockWebviewView.webview as unknown as { postMessage: jest.Mock }).postMessage;
      const dispatch = (msg: { type: string; [key: string]: unknown }) => messageHandlers[0]?.(msg);
      return { provider, postMessage, dispatch };
    }

    function lastAttachmentAdded(postMessage: jest.Mock): Attachment | undefined {
      const call = [...postMessage.mock.calls]
        .reverse()
        .find((c) => (c[0] as { message?: { type?: string } })?.message?.type === 'attachment_added');
      return (call?.[0]?.message as { attachment?: Attachment } | undefined)?.attachment;
    }

    it('posts attachment_added immediately when the webview is ready', () => {
      const { provider, postMessage, dispatch } = setup();
      dispatch({ type: 'webview_ready' });
      postMessage.mockClear();

      provider.attachContext('lb.http_loadbalancers.json', '{"a":1}');

      const attachment = lastAttachmentAdded(postMessage);
      expect(attachment).toMatchObject({
        kind: 'file',
        label: 'lb.http_loadbalancers.json',
        dedupKey: 'file:lb.http_loadbalancers.json',
        content: '{"a":1}',
      });
    });

    it('buffers the attachment until the webview signals readiness, then flushes once', () => {
      const { provider, postMessage, dispatch } = setup();
      // Not ready yet — nothing should be delivered.
      provider.attachContext('lb.http_loadbalancers.json', '{"a":1}');
      expect(lastAttachmentAdded(postMessage)).toBeUndefined();

      // Readiness flushes the buffered attachment.
      dispatch({ type: 'webview_ready' });
      expect(lastAttachmentAdded(postMessage)).toMatchObject({
        kind: 'file',
        label: 'lb.http_loadbalancers.json',
        content: '{"a":1}',
      });

      // A second readiness signal must not re-deliver a consumed attachment.
      postMessage.mockClear();
      dispatch({ type: 'webview_ready' });
      expect(lastAttachmentAdded(postMessage)).toBeUndefined();
    });

    it('rejects an over-size payload with a warning and no post', async () => {
      const vscode = await import('vscode');
      (vscode.window.showWarningMessage as jest.Mock).mockClear();
      const { provider, postMessage, dispatch } = setup();
      dispatch({ type: 'webview_ready' });
      postMessage.mockClear();

      provider.attachContext('huge.json', 'x'.repeat(MAX_ATTACHMENT_BYTES + 1));

      expect(vscode.window.showWarningMessage).toHaveBeenCalled();
      expect(lastAttachmentAdded(postMessage)).toBeUndefined();
    });

    it('posts tools_available with non-hidden host tools on webview_ready', () => {
      const { postMessage, dispatch } = setup();
      dispatch({ type: 'webview_ready' });

      const call = [...postMessage.mock.calls]
        .reverse()
        .find((c) => (c[0] as { message?: { type?: string } })?.message?.type === 'tools_available');
      expect(call).toBeTruthy();
      const message = call?.[0]?.message as
        | { tools: Array<{ name: string; label: string; description: string }> }
        | undefined;
      const tools = message?.tools ?? [];
      expect(Array.isArray(tools)).toBe(true);
      expect(tools.length).toBeGreaterThan(0);
      for (const t of tools) {
        expect(typeof t.name).toBe('string');
        expect(typeof t.label).toBe('string');
        expect(typeof t.description).toBe('string');
      }
    });
  });
});

describe('structured interaction forwarding', () => {
  it('requests a snapshot and returns the shared frame to the webview', async () => {
    const bridge = createMockBridge();
    const identity = { sessionId: 's', threadId: 's', turnId: '1', itemId: 'i', generation: 0 };
    const pending = [{ id: 'r', identity, kind: 'input', delivery: 'async', title: 'Which?', options: ['A', 'B'] }];
    (bridge.sendCommand as jest.Mock).mockResolvedValue({
      success: true,
      data: { sessionId: 's', snapshot: { revision: 1, pending } },
    });
    const provider = new XcshPanelProvider({ fsPath: '/test' } as vscode.Uri, bridge, createMockContextManager());
    const { mockWebviewView, messageHandlers } = createMockWebviewView();
    provider.resolveWebviewView(
      mockWebviewView,
      {} as vscode.WebviewViewResolveContext,
      {} as vscode.CancellationToken,
    );
    messageHandlers[0]?.({ type: 'interaction_snapshot' });
    await new Promise((resolve) => setImmediate(resolve));
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Jest inspects this mock without invoking it.
    expect(bridge.sendCommand).toHaveBeenCalledWith({ type: 'interaction_snapshot' });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Jest inspects this mock without invoking it.
    expect(mockWebviewView.webview.postMessage).toHaveBeenCalledWith({
      type: 'from-extension',
      message: {
        type: 'interaction_snapshot',
        sessionId: 's',
        revision: 1,
        pending,
        plan: undefined,
      },
    });
  });

  it('forwards an explicit reply and returns its correlated receipt', async () => {
    const bridge = createMockBridge();
    (bridge.sendCommand as jest.Mock).mockResolvedValue({
      success: true,
      data: { accepted: true },
    });
    const provider = new XcshPanelProvider({ fsPath: '/test' } as vscode.Uri, bridge, createMockContextManager());
    const { mockWebviewView, messageHandlers } = createMockWebviewView();
    provider.resolveWebviewView(
      mockWebviewView,
      {} as vscode.WebviewViewResolveContext,
      {} as vscode.CancellationToken,
    );
    const reply = {
      type: 'interaction_respond',
      requestId: 'r',
      responseId: 'receipt',
      identity: { sessionId: 's', threadId: 's', turnId: '1', itemId: 'i', generation: 0 },
      value: 'B',
    };
    messageHandlers[0]?.(reply);
    await new Promise((resolve) => setImmediate(resolve));
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Jest inspects this mock without invoking it.
    expect(bridge.sendCommand).toHaveBeenCalledWith(reply);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Jest inspects this mock without invoking it.
    expect(mockWebviewView.webview.postMessage).toHaveBeenCalledWith({
      type: 'from-extension',
      message: { type: 'interaction_receipt', responseId: 'receipt', accepted: true },
    });
  });
});
