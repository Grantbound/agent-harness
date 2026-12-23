import { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';

export const ACP_PROTOCOL_VERSION = 1;

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface AcpInitializeParams {
  protocolVersion?: number;
  clientInfo?: { name?: string; version?: string };
  clientCapabilities?: Record<string, unknown>;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo: {
    name: string;
    version: string;
  };
  agentCapabilities: {
    loadSession?: boolean;
    promptCapabilities?: {
      image?: boolean;
      audio?: boolean;
      embeddedContext?: boolean;
    };
    [key: string]: unknown;
  };
  authMethods?: Array<{ id: string; name: string; description?: string }>;
}

export interface AcpNewSessionParams {
  cwd: string;
  mcpServers?: Array<Record<string, unknown>>;
  mode?: string;
  model?: string;
}

export interface AcpNewSessionResult {
  sessionId: string;
  modes?: {
    currentModeId: string;
    availableModes: Array<{ id: string; name: string; description?: string }>;
  };
  models?: {
    currentModelId: string;
    availableModels: Array<{ modelId: string; name: string; description?: string }>;
  };
}

export interface AcpContentBlock {
  type: 'text' | 'image' | 'resource' | 'resource_link' | string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  [key: string]: unknown;
}

export interface AcpPromptParams {
  sessionId: string;
  prompt: AcpContentBlock[] | string;
}

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export interface AcpPromptResult {
  stopReason: AcpStopReason;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
  [key: string]: unknown;
}

export interface AcpCancelParams {
  sessionId: string;
}

export interface AcpSetModeParams {
  sessionId: string;
  modeId: string;
}

export interface AcpSetModeResult {
  modeId: string;
}

export interface AcpSetModelParams {
  sessionId: string;
  modelId: string;
}

export interface AcpSetModelResult {
  modelId: string;
}

export type AcpSessionUpdate =
  | {
      sessionUpdate: 'agent_message_chunk';
      content: { type: 'text'; text: string };
    }
  | {
      sessionUpdate: 'agent_thought_chunk';
      content: { type: 'text'; text: string };
    }
  | {
      sessionUpdate: 'tool_call';
      toolCallId: string;
      title: string;
      kind?: string;
      status?: 'pending' | 'in_progress' | 'completed' | 'failed';
      rawInput?: unknown;
    }
  | {
      sessionUpdate: 'tool_call_update';
      toolCallId: string;
      status?: 'pending' | 'in_progress' | 'completed' | 'failed';
      content?: AcpContentBlock[];
      rawOutput?: unknown;
    }
  | {
      sessionUpdate: 'plan';
      entries: Array<{ content: string; priority?: string; status: 'pending' | 'in_progress' | 'completed' }>;
    }
  | {
      sessionUpdate: 'current_mode_update';
      currentModeId: string;
    }
  | {
      sessionUpdate: string;
      [key: string]: unknown;
    };

export interface AcpPromptContext {
  signal: AbortSignal;
  emitUpdate: (update: AcpSessionUpdate) => void;
}

export interface AcpBackend {
  initialize?(params: AcpInitializeParams): Promise<Partial<AcpInitializeResult>> | Partial<AcpInitializeResult>;
  newSession(params: AcpNewSessionParams): Promise<AcpNewSessionResult> | AcpNewSessionResult;
  prompt(params: AcpPromptParams, ctx: AcpPromptContext): Promise<AcpPromptResult> | AcpPromptResult;
  cancel?(params: AcpCancelParams): Promise<void> | void;
  setMode?(params: AcpSetModeParams): Promise<AcpSetModeResult | void> | AcpSetModeResult | void;
  setModel?(params: AcpSetModelParams): Promise<AcpSetModelResult | void> | AcpSetModelResult | void;
}

export interface AcpServerOptions {
  backend: AcpBackend;
  input?: Readable;
  output?: Writable;
  agentName?: string;
  agentVersion?: string;
}

const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;

class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

/**
 * Agent Client Protocol (ACP) JSON-RPC 2.0 newline-delimited stdio server.
 * Handles `initialize`, `session/new`, `session/prompt`, `session/cancel`,
 * `session/set_mode`, `session/set_model`, and streams `session/update` notifications.
 */
export class AcpServer extends EventEmitter {
  private readonly backend: AcpBackend;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly agentName: string;
  private readonly agentVersion: string;
  private readonly activePrompts = new Map<string, AbortController>();
  private lineBuffer = '';
  private running = false;
  private readonly onDataBound: (chunk: Buffer | string) => void;
  private readonly onEndBound: () => void;

  constructor(options: AcpServerOptions) {
    super();
    this.backend = options.backend;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.agentName = options.agentName ?? 'grantbound';
    this.agentVersion = options.agentVersion ?? '1.5.1';

    this.onDataBound = (chunk: Buffer | string) => this.handleChunk(chunk);
    this.onEndBound = () => this.stop();
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.input.on('data', this.onDataBound);
    this.input.on('end', this.onEndBound);
    this.input.on('close', this.onEndBound);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.input.off('data', this.onDataBound);
    this.input.off('end', this.onEndBound);
    this.input.off('close', this.onEndBound);
    for (const controller of this.activePrompts.values()) {
      controller.abort();
    }
    this.activePrompts.clear();
    this.emit('close');
  }

  /** Send a `session/update` JSON-RPC 2.0 notification to the ACP client. */
  notifySessionUpdate(sessionId: string, update: AcpSessionUpdate): void {
    this.sendNotification('session/update', { sessionId, update });
  }

  sendNotification(method: string, params?: Record<string, unknown>): void {
    const payload: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.writeMessage(payload);
  }

  private writeMessage(message: JsonRpcResponse | JsonRpcNotification): void {
    if (this.output.destroyed || this.output.writableEnded) return;
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private sendResult(id: JsonRpcId, result: unknown): void {
    this.writeMessage({ jsonrpc: '2.0', id, result });
  }

  private sendError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
    const error: JsonRpcError = { code, message, ...(data !== undefined ? { data } : {}) };
    this.writeMessage({ jsonrpc: '2.0', id, error });
  }

  private static readonly MAX_LINE_BUFFER_BYTES = 10 * 1024 * 1024; // 10 MiB

  private handleChunk(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    this.lineBuffer += text;

    if (Buffer.byteLength(this.lineBuffer, 'utf8') > AcpServer.MAX_LINE_BUFFER_BYTES) {
      this.lineBuffer = '';
      this.sendError(
        null,
        JSONRPC_INVALID_REQUEST,
        `ACP frame exceeded maximum size (${AcpServer.MAX_LINE_BUFFER_BYTES} bytes)`,
      );
      return;
    }

    let newlineIdx: number;
    while ((newlineIdx = this.lineBuffer.indexOf('\n')) !== -1) {
      const rawLine = this.lineBuffer.slice(0, newlineIdx).replace(/\r$/, '');
      this.lineBuffer = this.lineBuffer.slice(newlineIdx + 1);
      if (!rawLine.trim()) continue;
      void this.processLine(rawLine);
    }
  }

  private async processLine(line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      this.sendError(null, JSONRPC_PARSE_ERROR, 'Parse error', err instanceof Error ? err.message : String(err));
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.sendError(null, JSONRPC_INVALID_REQUEST, 'Invalid Request: expected JSON object');
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const id: JsonRpcId = hasId && (typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null)
      ? msg.id
      : null;

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method.trim()) {
      if (hasId) {
        this.sendError(id, JSONRPC_INVALID_REQUEST, 'Invalid Request: jsonrpc="2.0" and method are required');
      }
      return;
    }

    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      ...(hasId ? { id } : {}),
      method: msg.method,
      params: msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : undefined,
    };

    try {
      const result = await this.handleRequest(request);
      if (hasId) {
        this.sendResult(id, result ?? {});
      }
    } catch (err) {
      if (hasId) {
        if (err instanceof AcpRpcError) {
          this.sendError(id, err.code, err.message, err.data);
        } else {
          this.sendError(id, JSONRPC_INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
        }
      } else {
        this.emit('error', err);
      }
    }
  }

  /** Dispatch a single validated JSON-RPC 2.0 ACP request and return its result payload. */
  async handleRequest(request: JsonRpcRequest): Promise<unknown> {
    const params = asRecord(request.params);

    switch (request.method) {
      case 'initialize': {
        const initParams: AcpInitializeParams = {
          protocolVersion: typeof params.protocolVersion === 'number' ? params.protocolVersion : undefined,
          clientInfo: params.clientInfo && typeof params.clientInfo === 'object'
            ? (params.clientInfo as AcpInitializeParams['clientInfo'])
            : undefined,
          clientCapabilities: params.clientCapabilities && typeof params.clientCapabilities === 'object'
            ? (params.clientCapabilities as Record<string, unknown>)
            : undefined,
        };
        const backendResult = this.backend.initialize ? await this.backend.initialize(initParams) : {};
        const result: AcpInitializeResult = {
          protocolVersion: backendResult.protocolVersion ?? ACP_PROTOCOL_VERSION,
          agentInfo: backendResult.agentInfo ?? {
            name: this.agentName,
            version: this.agentVersion,
          },
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: {
              image: true,
              audio: false,
              embeddedContext: true,
            },
            ...(backendResult.agentCapabilities ?? {}),
          },
          ...(backendResult.authMethods ? { authMethods: backendResult.authMethods } : {}),
        };
        return result;
      }

      case 'session/new': {
        const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : process.cwd();
        const newParams: AcpNewSessionParams = {
          cwd,
          ...(Array.isArray(params.mcpServers) ? { mcpServers: params.mcpServers as Array<Record<string, unknown>> } : {}),
          ...(typeof params.mode === 'string' ? { mode: params.mode } : {}),
          ...(typeof params.model === 'string' ? { model: params.model } : {}),
        };
        return await this.backend.newSession(newParams);
      }

      case 'session/prompt': {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
        if (!sessionId) {
          throw new AcpRpcError(JSONRPC_INVALID_PARAMS, 'session/prompt requires params.sessionId');
        }
        const rawPrompt = params.prompt;
        if (!Array.isArray(rawPrompt) && typeof rawPrompt !== 'string') {
          throw new AcpRpcError(JSONRPC_INVALID_PARAMS, 'session/prompt requires params.prompt (array of content blocks or string)');
        }
        const promptBlocks: AcpContentBlock[] = typeof rawPrompt === 'string'
          ? [{ type: 'text', text: rawPrompt }]
          : (rawPrompt as AcpContentBlock[]);

        // Cancel any lingering controller for this session before starting a new prompt
        this.activePrompts.get(sessionId)?.abort();
        const controller = new AbortController();
        this.activePrompts.set(sessionId, controller);

        try {
          const res = await this.backend.prompt(
            { sessionId, prompt: promptBlocks },
            {
              signal: controller.signal,
              emitUpdate: (update: AcpSessionUpdate) => {
                this.notifySessionUpdate(sessionId, update);
              },
            },
          );
          return res;
        } finally {
          if (this.activePrompts.get(sessionId) === controller) {
            this.activePrompts.delete(sessionId);
          }
        }
      }

      case 'session/cancel': {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
        if (!sessionId) {
          throw new AcpRpcError(JSONRPC_INVALID_PARAMS, 'session/cancel requires params.sessionId');
        }
        const controller = this.activePrompts.get(sessionId);
        if (controller) {
          controller.abort();
        }
        if (this.backend.cancel) {
          await this.backend.cancel({ sessionId });
        }
        return { cancelled: true, sessionId };
      }

      case 'session/set_mode': {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
        const modeId = typeof params.modeId === 'string'
          ? params.modeId.trim()
          : typeof params.mode === 'string'
            ? params.mode.trim()
            : '';
        if (!sessionId || !modeId) {
          throw new AcpRpcError(JSONRPC_INVALID_PARAMS, 'session/set_mode requires params.sessionId and params.modeId');
        }
        const res = this.backend.setMode ? await this.backend.setMode({ sessionId, modeId }) : { modeId };
        this.notifySessionUpdate(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: modeId });
        return res ?? { modeId };
      }

      case 'session/set_model': {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
        const modelId = typeof params.modelId === 'string'
          ? params.modelId.trim()
          : typeof params.model === 'string'
            ? params.model.trim()
            : '';
        if (!sessionId || !modelId) {
          throw new AcpRpcError(JSONRPC_INVALID_PARAMS, 'session/set_model requires params.sessionId and params.modelId');
        }
        const res = this.backend.setModel ? await this.backend.setModel({ sessionId, modelId }) : { modelId };
        return res ?? { modelId };
      }

      default:
        throw new AcpRpcError(JSONRPC_METHOD_NOT_FOUND, `Method not found: ${request.method}`);
    }
  }
}
