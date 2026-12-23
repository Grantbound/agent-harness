import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import type { ChatMessage, ToolCall } from './context.js';
import type { AssistantTurn, LanguageModel, StreamOptions, TokenUsage, ToolSpec } from './provider.js';
import { scrubEnv } from './sandbox.js';
import { claudeCliEffortFlag, codexCliEffortConfig } from './thinking.js';

export type CliProviderKind = 'claude-cli' | 'codex-cli';

export interface DetectedCliProvider {
  id: CliProviderKind;
  label: string;
  binary: string;
  available: boolean;
  version?: string;
}

export interface CliModelOptions {
  provider: CliProviderKind;
  model?: string;
  binaryPath?: string;
  cwd?: string;
  timeoutMs?: number;
  reasoningEffort?: string;
  /** Optional explicit tool-call fence nonce (real CLI spawns always generate a fresh cryptographic per-turn nonce). */
  fenceNonce?: string;
  /** Injectable runner for deterministic unit tests. */
  runner?: (req: {
    binary: string;
    args: string[];
    stdin: string;
    cwd?: string;
    signal?: AbortSignal;
    onStdoutLine?: (line: string) => void;
  }) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

const DEFAULT_BINARY: Record<CliProviderKind, string> = {
  'claude-cli': 'claude',
  'codex-cli': 'codex',
};

const CLI_LABEL: Record<CliProviderKind, string> = {
  'claude-cli': 'Claude Code CLI',
  'codex-cli': 'Codex CLI',
};

const CLI_PATH_FORBIDDEN_RE = /[\x00-\x1f\x7f;&|`$<>%^!()]/;
const SAFE_CLI_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$/;
const KNOWN_CLI_BASENAMES = new Set(['claude', 'claude.exe', 'claude.cmd', 'codex', 'codex.exe', 'codex.cmd']);

export function validateCliModelName(raw: string): string {
  const trimmed = raw.trim();
  if (!SAFE_CLI_MODEL_RE.test(trimmed)) {
    throw new Error('INVALID_CLI_MODEL: model name contains disallowed characters');
  }
  return trimmed;
}

/** Validate a custom CLI provider binary path (rejects control chars, shell metacharacters, traversal, and unknown executables). */
export function validateCliBinaryPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('INVALID_CLI_PATH: cliPath cannot be empty');
  }
  if (CLI_PATH_FORBIDDEN_RE.test(trimmed)) {
    throw new Error('INVALID_CLI_PATH: cliPath contains forbidden characters');
  }
  if (trimmed.split(/[\\/]/).includes('..')) {
    throw new Error('INVALID_CLI_PATH: path traversal segments are not allowed');
  }
  const base = basename(trimmed).toLowerCase();
  if (!KNOWN_CLI_BASENAMES.has(base)) {
    throw new Error(`INVALID_CLI_PATH: "${base}" must be a known Claude or Codex CLI executable`);
  }
  if ((trimmed.includes('/') || trimmed.includes('\\')) && !isAbsolute(trimmed)) {
    throw new Error('INVALID_CLI_PATH: custom CLI paths with separators must be absolute');
  }
  return trimmed;
}

function sanitizeCliProviderEnv(env: NodeJS.ProcessEnv = process.env, provider?: CliProviderKind): NodeJS.ProcessEnv {
  // Scrub all ambient credentials (AWS, GITHUB, DATABASE_URL, etc.) and only pass through the specific CLI's own auth vars.
  const clean: NodeJS.ProcessEnv = { ...scrubEnv(env) };
  if (!provider || provider === 'claude-cli') {
    if (env.ANTHROPIC_API_KEY) clean.ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY;
    if (env.CLAUDE_CODE_USE_BEDROCK) clean.CLAUDE_CODE_USE_BEDROCK = env.CLAUDE_CODE_USE_BEDROCK;
    if (env.CLAUDE_CODE_USE_VERTEX) clean.CLAUDE_CODE_USE_VERTEX = env.CLAUDE_CODE_USE_VERTEX;
  }
  if (!provider || provider === 'codex-cli') {
    if (env.OPENAI_API_KEY) clean.OPENAI_API_KEY = env.OPENAI_API_KEY;
    if (env.OPENAI_BASE_URL) clean.OPENAI_BASE_URL = env.OPENAI_BASE_URL;
  }
  return clean;
}

/** Probe whether `claude` and `codex` CLIs are installed and callable on PATH. */
export function detectLocalCliProviders(customBinaries?: Partial<Record<CliProviderKind, string>>): DetectedCliProvider[] {
  const providers: CliProviderKind[] = ['claude-cli', 'codex-cli'];
  const cleanEnv = sanitizeCliProviderEnv(process.env);
  return providers.map(id => {
    const rawBin = customBinaries?.[id]?.trim();
    let binary = DEFAULT_BINARY[id];
    if (rawBin) {
      try {
        binary = validateCliBinaryPath(rawBin);
      } catch {
        return { id, label: CLI_LABEL[id], binary: rawBin, available: false };
      }
    }
    try {
      const useWinCmdShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
      const res = spawnSync(binary, ['--version'], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(useWinCmdShell ? { shell: true } : {}),
        env: cleanEnv,
      });
      if (!res.error && res.status === 0) {
        const versionLine = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
          .split('\n')
          .map(l => l.trim())
          .find(Boolean);
        return { id, label: CLI_LABEL[id], binary, available: true, version: versionLine };
      }
    } catch {
      // binary not available
    }
    return { id, label: CLI_LABEL[id], binary, available: false };
  });
}

function toolFenceTag(fenceNonce?: string): string {
  const clean = fenceNonce?.replace(/[^a-zA-Z0-9_-]/g, '');
  return clean ? `grantbound_tool_call_${clean}` : 'grantbound_tool_call';
}

function escapePromptBoundaryText(text: string): string {
  return text
    .replace(/<\/?system_instructions>/gi, m => m.replace('<', '&lt;').replace('>', '&gt;'))
    .replace(/^\s*---\s*$/gm, '--- (data)');
}

/**
 * Format conversation history and Grantbound AuthorizedView tools into a single
 * deterministic prompt so the local CLI acts purely as a reasoning model while
 * Grantbound retains sole execution & authorization control over every tool.
 */
export function buildCliPrompt(
  messages: ChatMessage[],
  tools: ToolSpec[],
  fenceNonce?: string,
): { system: string; prompt: string } {
  const systemParts: string[] = [];
  const transcript: string[] = [];
  const fenceTag = toolFenceTag(fenceNonce);

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content.trim()) systemParts.push(msg.content.trim());
    } else if (msg.role === 'user') {
      const imageNote = msg.images?.length
        ? `\n[Attached image(s): ${msg.images.map(img => img.name ?? img.mimeType).join(', ')}]`
        : '';
      transcript.push(`User:\n${escapePromptBoundaryText(msg.content)}${imageNote}`);
    } else if (msg.role === 'assistant') {
      let body = escapePromptBoundaryText(msg.content || '');
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const callsBlock = msg.toolCalls
          .map(tc => `\`\`\`${fenceTag}\n${JSON.stringify({ name: tc.name, arguments: safeParseJson(tc.arguments) })}\n\`\`\``)
          .join('\n');
        body = body ? `${body}\n${callsBlock}` : callsBlock;
      }
      transcript.push(`Assistant:\n${body}`);
    } else if (msg.role === 'tool') {
      transcript.push(`Tool Result (${msg.toolCallId ?? 'call'}):\n${escapePromptBoundaryText(msg.content)}`);
    }
  }

  if (tools.length > 0) {
    const toolDocs = tools
      .map(t => `- ${t.name}: ${t.description}\n  Schema: ${JSON.stringify(t.inputSchema)}`)
      .join('\n');
    systemParts.push(
      [
        'IMPORTANT — Grantbound Tool Execution Protocol:',
        'Your native CLI tools are disabled because Grantbound governs all file, shell, and connector capabilities.',
        `To invoke a Grantbound capability, emit one or more fenced blocks with language \`${fenceTag}\` containing a single JSON object \`{"name": "<capability_id>", "arguments": { ... }}\`.`,
        `Wait for the Tool Result before proceeding. When you have the final answer for the user, respond in normal markdown with no \`${fenceTag}\` block.`,
        '',
        'Authorized Capabilities:',
        toolDocs,
      ].join('\n'),
    );
  }

  return {
    system: systemParts.join('\n\n'),
    prompt: transcript.join('\n\n---\n\n'),
  };
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Extract structured `grantbound_tool_call` (or per-turn nonce-tagged) fenced blocks from CLI model text output
 * and return the cleaned user-facing text plus validated ToolCall objects.
 */
export function parseCliToolCalls(
  rawText: string,
  tools: ToolSpec[],
  fenceNonce?: string,
): { text: string; toolCalls: ToolCall[] } {
  const allowedNames = new Set(tools.map(t => t.name));
  const toolCalls: ToolCall[] = [];
  const fenceTag = toolFenceTag(fenceNonce);
  const fenceRe = new RegExp(`\`\`\`${fenceTag}\\s*\\n([\\s\\S]*?)\`\`\``, 'gi');

  const pushCall = (entry: unknown) => {
    if (!entry || typeof entry !== 'object') return;
    const rec = entry as { name?: unknown; arguments?: unknown; id?: unknown };
    if (typeof rec.name !== 'string' || !rec.name.trim()) return;
    const name = rec.name.trim();
    if (allowedNames.size > 0 && !allowedNames.has(name)) return;
    const argsStr =
      typeof rec.arguments === 'string'
        ? rec.arguments
        : JSON.stringify(rec.arguments ?? {});
    toolCalls.push({
      id: typeof rec.id === 'string' && rec.id ? rec.id : `cli_${randomUUID().slice(0, 8)}`,
      name,
      arguments: argsStr,
    });
  };

  const cleaned = rawText.replace(fenceRe, (_match, inner: string) => {
    try {
      const parsed = JSON.parse(inner.trim()) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) pushCall(item);
      } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { tool_calls?: unknown }).tool_calls)) {
        for (const item of (parsed as { tool_calls: unknown[] }).tool_calls) pushCall(item);
      } else {
        pushCall(parsed);
      }
      return '';
    } catch {
      return _match;
    }
  });

  return { text: cleaned.trim(), toolCalls };
}

const MAX_CLI_BUFFER_BYTES = 4 * 1024 * 1024;

function killCliProcessGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const args = sig === 'SIGKILL' ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/T'];
      const res = spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true, timeout: 5000 });
      if (res.status === 0) return;
    } catch { /* fall back */ }
  } else {
    try {
      process.kill(-pid, sig);
      return;
    } catch { /* fall back */ }
  }
  try { process.kill(pid, sig); } catch { /* already exited */ }
}

function defaultRunProcess(req: {
  binary: string;
  args: string[];
  stdin: string;
  cwd?: string;
  provider?: CliProviderKind;
  signal?: AbortSignal;
  timeoutMs?: number;
  onStdoutLine?: (line: string) => void;
}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    if (req.signal?.aborted) {
      reject(new Error('CLI_PROVIDER_ABORTED'));
      return;
    }
    const useWinCmdShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(req.binary);
    const child = spawn(req.binary, req.args, {
      cwd: req.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      ...(useWinCmdShell ? { shell: true } : {}),
      env: sanitizeCliProviderEnv(process.env, req.provider),
    });

    const stdoutDecoder = new TextDecoder('utf-8', { fatal: false });
    const stderrDecoder = new TextDecoder('utf-8', { fatal: false });
    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let settled = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const terminate = () => {
      if (settled) return;
      killCliProcessGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        if (!settled) killCliProcessGroup(child.pid, 'SIGKILL');
      }, 3000);
      killTimer.unref?.();
    };

    const timer = req.timeoutMs
      ? setTimeout(terminate, req.timeoutMs)
      : undefined;

    const onAbort = () => {
      aborted = true;
      terminate();
    };
    req.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      const str = stdoutDecoder.decode(chunk, { stream: true });
      if (stdout.length < MAX_CLI_BUFFER_BYTES) {
        stdout += str.slice(0, MAX_CLI_BUFFER_BYTES - stdout.length);
      }
      if (req.onStdoutLine) {
        lineBuf += str;
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) req.onStdoutLine(line);
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const str = stderrDecoder.decode(chunk, { stream: true });
      if (stderr.length < MAX_CLI_BUFFER_BYTES) {
        stderr += str.slice(0, MAX_CLI_BUFFER_BYTES - stderr.length);
      }
    });

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      req.signal?.removeEventListener('abort', onAbort);
    };

    child.on('error', err => {
      if (settled) return;
      settled = true;
      cleanup();
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        reject(new Error(`CLI_NOT_FOUND: "${req.binary}" was not found on PATH. Install it or set a custom binary path in Settings → General & Models.`));
      } else {
        reject(err);
      }
    });

    child.on('close', code => {
      if (settled) return;
      settled = true;
      cleanup();
      const tailOut = stdoutDecoder.decode();
      if (tailOut && stdout.length < MAX_CLI_BUFFER_BYTES) {
        stdout += tailOut.slice(0, MAX_CLI_BUFFER_BYTES - stdout.length);
      }
      const tailErr = stderrDecoder.decode();
      if (tailErr && stderr.length < MAX_CLI_BUFFER_BYTES) {
        stderr += tailErr.slice(0, MAX_CLI_BUFFER_BYTES - stderr.length);
      }
      if (aborted || req.signal?.aborted) {
        reject(new Error('CLI_PROVIDER_ABORTED'));
        return;
      }
      if (req.onStdoutLine && lineBuf.trim()) {
        req.onStdoutLine(lineBuf);
      }
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });

    child.stdin.write(req.stdin);
    child.stdin.end();
  });
}

function parseClaudeStreamLine(line: string): { delta?: string; finalText?: string; usage?: TokenUsage } {
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    // Anthropic stream_event wrapper from `--include-partial-messages`
    if (obj.type === 'stream_event' && obj.event && typeof obj.event === 'object') {
      const ev = obj.event as { type?: string; delta?: { type?: string; text?: string } };
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
        return { delta: ev.delta.text };
      }
    }
    // Assistant message block
    if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as { content?: Array<{ type?: string; text?: string }> };
      const text = (msg.content ?? [])
        .filter(b => b.type === 'text' && typeof b.text === 'string')
        .map(b => b.text!)
        .join('');
      if (text) return { finalText: text };
    }
    // Final result summary
    if (obj.type === 'result') {
      const resText = typeof obj.result === 'string' ? obj.result : undefined;
      const u = obj.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number } | undefined;
      const usage = u
        ? {
            inputTokens: u.input_tokens ?? 0,
            outputTokens: u.output_tokens ?? 0,
            cachedTokens: u.cache_read_input_tokens ?? 0,
          }
        : undefined;
      return { finalText: resText, usage };
    }
  } catch {
    // plain text fallback
  }
  return {};
}

function parseCodexStreamLine(line: string): { delta?: string; finalText?: string; usage?: TokenUsage } {
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    if (obj.type === 'item.completed' && obj.item && typeof obj.item === 'object') {
      const item = obj.item as { type?: string; text?: string; content?: Array<{ text?: string }> };
      if (item.type === 'agent_message' || item.type === 'message') {
        if (typeof item.text === 'string') return { finalText: item.text };
        if (Array.isArray(item.content)) {
          const joined = item.content.map(c => c.text ?? '').join('');
          if (joined) return { finalText: joined };
        }
      }
    }
    if (obj.type === 'agent_message_delta' && typeof obj.delta === 'string') {
      return { delta: obj.delta };
    }
    if (obj.type === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
      const u = obj.usage as { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number };
      return {
        usage: {
          inputTokens: u.input_tokens ?? 0,
          outputTokens: u.output_tokens ?? 0,
          cachedTokens: u.cached_input_tokens ?? 0,
        },
      };
    }
  } catch {
    // plain text fallback
  }
  return {};
}

/**
 * Local CLI LanguageModel provider wrapping Claude Code CLI (`claude`) or
 * OpenAI Codex CLI (`codex`). Native CLI tools are disabled/isolated so
 * Grantbound remains the sole authorization and execution boundary.
 */
export class CliModel implements LanguageModel {
  readonly provider: CliProviderKind;
  readonly binary: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  private readonly cwd?: string;
  private readonly timeoutMs: number;
  private readonly explicitFenceNonce?: string;
  private readonly customRunner: boolean;
  private readonly runner: NonNullable<CliModelOptions['runner']>;

  constructor(options: CliModelOptions) {
    this.provider = options.provider;
    const rawBin = options.binaryPath?.trim();
    this.binary = rawBin
      ? (options.runner ? rawBin : validateCliBinaryPath(rawBin))
      : DEFAULT_BINARY[options.provider];
    this.model = options.model?.trim() || undefined;
    this.reasoningEffort = options.reasoningEffort?.trim() || undefined;
    this.cwd = options.cwd;
    this.timeoutMs = options.timeoutMs ?? 180_000;
    this.explicitFenceNonce = options.fenceNonce?.trim() || undefined;
    this.customRunner = Boolean(options.runner);
    this.runner = options.runner ?? (req => defaultRunProcess({ ...req, provider: this.provider, timeoutMs: this.timeoutMs }));
  }

  withReasoningEffort(effort: string): LanguageModel {
    return new CliModel({
      provider: this.provider,
      model: this.model,
      binaryPath: this.binary,
      cwd: this.cwd,
      timeoutMs: this.timeoutMs,
      reasoningEffort: effort,
      ...(this.explicitFenceNonce ? { fenceNonce: this.explicitFenceNonce } : {}),
      ...(this.customRunner ? { runner: this.runner } : {}),
    });
  }

  private buildCommand(messages: ChatMessage[], tools: ToolSpec[], fenceNonce?: string): { args: string[]; stdin: string } {
    const { system, prompt } = buildCliPrompt(messages, tools, fenceNonce);

    if (this.provider === 'claude-cli') {
      // Pass system instructions via stdin (never argv) to prevent ps disclosure and OS ARG_MAX / E2BIG failures.
      const args = [
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--tools',
        '',
        '--max-turns',
        '1',
      ];
      if (this.model) {
        args.push('--model', validateCliModelName(this.model));
      }
      const claudeEffort = claudeCliEffortFlag(this.reasoningEffort);
      if (claudeEffort) {
        args.push('--effort', claudeEffort);
      }
      const combined = system ? `<system_instructions>\n${system}\n</system_instructions>\n\n---\n\n${prompt}` : prompt;
      return { args, stdin: combined };
    }

    // codex-cli: run in an isolated empty temp directory with read-only sandbox so Codex cannot natively inspect workspace files
    const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '-c', 'sandbox_workspace_write.writable_roots=[]'];
    if (this.model) {
      args.push('--model', validateCliModelName(this.model));
    }
    const codexEffort = codexCliEffortConfig(this.reasoningEffort);
    if (codexEffort) {
      args.push('-c', `model_reasoning_effort=${codexEffort}`);
    }
    args.push('-');
    const combined = system ? `${system}\n\n---\n\n${prompt}` : prompt;
    return { args, stdin: combined };
  }

  async complete(messages: ChatMessage[], tools: ToolSpec[], signal?: AbortSignal): Promise<AssistantTurn> {
    return this.stream(messages, tools, signal ? { signal } : undefined);
  }

  async stream(messages: ChatMessage[], tools: ToolSpec[], options?: StreamOptions): Promise<AssistantTurn> {
    // Generate a fresh cryptographic per-turn fence nonce on real CLI invocations so untrusted text cannot forge tool calls
    const turnFenceNonce = this.explicitFenceNonce ?? (this.customRunner ? undefined : randomBytes(8).toString('hex'));
    const activeFencePrefix = `\`\`\`${toolFenceTag(turnFenceNonce)}`;
    const { args, stdin } = this.buildCommand(messages, tools, turnFenceNonce);
    let streamedText = '';
    let finalText = '';
    let usage: TokenUsage | undefined;
    let sawStructuredJson = false;

    const handleLine = (line: string) => {
      const parsed = this.provider === 'claude-cli'
        ? parseClaudeStreamLine(line)
        : parseCodexStreamLine(line);
      if (parsed.delta) {
        sawStructuredJson = true;
        streamedText += parsed.delta;
        if (!streamedText.includes(activeFencePrefix)) {
          options?.onTextDelta?.(parsed.delta);
        }
      }
      if (parsed.finalText) {
        sawStructuredJson = true;
        finalText = parsed.finalText;
      }
      if (parsed.usage) {
        usage = parsed.usage;
      }
    };

    // Isolate real CLI executions (both claude-cli and codex-cli) into an empty scratch directory so native reads or project hooks cannot bypass Grantbound
    let isolatedDir: string | undefined;
    let effectiveCwd = this.cwd;
    if (!this.customRunner) {
      isolatedDir = mkdtempSync(join(tmpdir(), `gb-${this.provider}-iso-`));
      effectiveCwd = isolatedDir;
    }

    let res: { stdout: string; stderr: string; exitCode: number };
    try {
      res = await this.runner({
        binary: this.binary,
        args,
        stdin,
        cwd: effectiveCwd,
        signal: options?.signal,
        onStdoutLine: handleLine,
      });
    } finally {
      if (isolatedDir) {
        try { rmSync(isolatedDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }

    if (res.exitCode !== 0 && !finalText && !streamedText) {
      const detail = (res.stderr || res.stdout).trim().slice(0, 500);
      throw new Error(`${CLI_LABEL[this.provider]} exited with code ${res.exitCode}${detail ? `: ${detail}` : ''}`);
    }

    const rawText = finalText || streamedText || (!sawStructuredJson ? res.stdout.trim() : '');
    const { text, toolCalls } = parseCliToolCalls(rawText, tools, turnFenceNonce);
    if (!streamedText && text) {
      options?.onTextDelta?.(text);
    }
    return { text, toolCalls, usage };
  }
}
