import { execFile, spawnSync } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { scrubEnv } from './sandbox.js';
import type { SecretManager } from './secrets.js';

export type VoiceEngineKind = 'local-http' | 'local-cli' | 'custom-cmd' | 'browser';

export interface VoiceConfig {
  engine?: VoiceEngineKind;
  preset?: string;
  endpoint?: string;
  /** Must be explicitly true to allow non-loopback HTTPS endpoints for local-http voice transcription. */
  allowRemoteEndpoint?: boolean;
  model?: string;
  binaryPath?: string;
  modelPath?: string;
  commandTemplate?: string;
  language?: string;
  apiKeySecret?: string;
  autoSend?: boolean;
}

export interface DetectedVoiceBinary {
  binary: string;
  label: string;
  available: boolean;
  path?: string;
  version?: string;
}

export interface TranscribeResult {
  text: string;
  engine: VoiceEngineKind;
  model?: string;
  durationMs: number;
}

export interface TranscribeOptions {
  mimeType?: string;
  secrets?: SecretManager;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  execFileFn?: (binary: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;
}

const CONTROL_OR_META_RE = /[\x00-\x1f\x7f;&|`$<>]/;
const ALLOWED_LOCAL_CLI_BASENAMES = new Set([
  'parakeet-mlx',
  'whisper-cli',
  'whisper-cpp',
  'mlx_whisper',
  'whisper',
  'parakeet-mlx.exe',
  'whisper-cli.exe',
  'whisper-cpp.exe',
  'mlx_whisper.exe',
  'whisper.exe',
]);

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1';
}

function ipv4FromMappedIpv6(clean: string): string | null {
  const dotted = clean.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return dotted[1]!;
  // Node URL normalizes [::ffff:169.254.169.254] to [::ffff:a9fe:a9fe]
  const hex = clean.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isPrivateOrMetadataIpv4(ip: string): boolean {
  if (ip === '0.0.0.0') return true;
  if (/^127\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true; // CGNAT 100.64.0.0/10
  return false;
}

function isPrivateOrMetadataHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (clean === '::' || clean === '::1') return true;
  if (clean === 'metadata.google.internal' || clean === 'metadata.goog' || clean === 'metadata' || clean === 'instance-data') return true;
  if (isPrivateOrMetadataIpv4(clean)) return true;
  const mappedV4 = ipv4FromMappedIpv6(clean);
  if (mappedV4 && isPrivateOrMetadataIpv4(mappedV4)) return true;
  if (/^fc|^fd|^fe80:|^fe[89ab]/i.test(clean)) return true;
  return false;
}

const MAX_VOICE_RESPONSE_BYTES = 2 * 1024 * 1024;

async function readBoundedVoiceText(res: Response, maxBytes = MAX_VOICE_RESPONSE_BYTES): Promise<string> {
  const contentLen = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error(`VOICE_RESPONSE_TOO_LARGE: response exceeded ${maxBytes} bytes`);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`VOICE_RESPONSE_TOO_LARGE: response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

/** Validate a voice transcription HTTP endpoint URL. */
export function validateVoiceEndpoint(endpoint: string, allowRemoteEndpoint = false): { url: URL; isLoopback: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error('VOICE_INVALID_ENDPOINT: endpoint must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('VOICE_INVALID_ENDPOINT: only http:// and https:// endpoints are allowed');
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (!loopback) {
    if (!allowRemoteEndpoint) {
      throw new Error('VOICE_REMOTE_ENDPOINT_BLOCKED: local-http endpoints are restricted to loopback (127.0.0.1/localhost/[::1]) unless allowRemoteEndpoint is enabled');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('VOICE_INSECURE_REMOTE_ENDPOINT: remote voice endpoints must use https://');
    }
    if (isPrivateOrMetadataHost(parsed.hostname)) {
      throw new Error('VOICE_PRIVATE_ENDPOINT_BLOCKED: remote voice endpoints cannot target private or link-local IP addresses');
    }
  }
  return { url: parsed, isLoopback: loopback };
}

const FORBIDDEN_CUSTOM_CMD_BASENAMES = new Set([
  'sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'csh', 'tcsh',
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'node', 'node.exe', 'deno', 'bun', 'python', 'python3', 'python.exe', 'python3.exe',
  'perl', 'ruby', 'php', 'lua', 'awk', 'gawk', 'osascript',
  'curl', 'wget', 'nc', 'ncat', 'netcat', 'ssh', 'scp', 'sftp', 'rsync',
  'env', 'exec', 'xargs', 'find', 'sudo', 'su', 'doas', 'open', 'xdg-open',
]);

/** Validate a voice CLI binary path (blocks shell metacharacters, control chars, traversal, shells/interpreters for custom-cmd, and non-voice binaries for local-cli). */
export function validateVoiceBinaryPath(binaryPath: string, mode: 'local-cli' | 'custom-cmd'): string {
  const trimmed = binaryPath.trim();
  if (!trimmed || CONTROL_OR_META_RE.test(trimmed)) {
    throw new Error('VOICE_INVALID_BINARY: binary path contains forbidden characters');
  }
  const segments = trimmed.split(/[\\/]/);
  if (segments.includes('..')) {
    throw new Error('VOICE_INVALID_BINARY: path traversal segments are not allowed');
  }
  const base = basename(trimmed).toLowerCase();
  if (mode === 'local-cli') {
    if (!ALLOWED_LOCAL_CLI_BASENAMES.has(base)) {
      throw new Error(`VOICE_BINARY_NOT_ALLOWLISTED: "${base}" is not an allowed local-cli speech binary`);
    }
  } else if (FORBIDDEN_CUSTOM_CMD_BASENAMES.has(base)) {
    throw new Error(`VOICE_BINARY_FORBIDDEN: "${base}" cannot be used as a custom-cmd voice transcription binary`);
  }
  return trimmed;
}

export function voiceDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.GRANTBOUND_CONFIG_DIR
    || (env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, 'grantbound') : join(homedir(), '.config', 'grantbound'));
  return join(base, 'voice');
}

export function voiceModelsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(voiceDataDir(env), 'models');
}

export function voiceVenvDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(voiceDataDir(env), 'venv');
}

export function voiceVenvBinDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return join(voiceVenvDir(env), platform === 'win32' ? 'Scripts' : 'bin');
}

function isExecutableRegularFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      accessSync(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a CLI binary across Grantbound's managed voice venv, standard macOS/Linux
 * Homebrew/local bin directories (which Electron apps launched from Finder miss in PATH),
 * and the current process PATH.
 */
export function resolveVoiceBinary(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const trimmed = binary.trim();
  if (!trimmed) return null;
  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return isExecutableRegularFile(trimmed, platform) ? trimmed : null;
  }

  const exts = platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  const searchDirs: string[] = [
    voiceVenvBinDir(env, platform),
    join(homedir(), '.local', 'bin'),
  ];
  if (platform === 'darwin') {
    searchDirs.push('/opt/homebrew/bin', '/usr/local/bin');
  } else if (platform !== 'win32') {
    searchDirs.push('/usr/local/bin', '/usr/bin');
  }
  const pathSep = platform === 'win32' ? ';' : ':';
  for (const dir of (env.PATH ?? '').split(pathSep)) {
    if (dir && !searchDirs.includes(dir)) searchDirs.push(dir);
  }

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${trimmed}${ext}`);
      if (existsSync(candidate) && isExecutableRegularFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

const KNOWN_VOICE_BINARIES: Array<{ binary: string; label: string }> = [
  { binary: 'parakeet-mlx', label: 'Parakeet MLX (Apple Silicon)' },
  { binary: 'whisper-cli', label: 'whisper.cpp CLI' },
  { binary: 'mlx_whisper', label: 'MLX Whisper' },
  { binary: 'whisper', label: 'OpenAI Whisper CLI' },
];

/** Probe managed venv, Homebrew/local paths, and PATH for locally installed speech-to-text CLIs. */
export function detectLocalVoiceBinaries(env: NodeJS.ProcessEnv = process.env): DetectedVoiceBinary[] {
  const cleanEnv = scrubEnv(env);
  return KNOWN_VOICE_BINARIES.map(item => {
    const resolved = resolveVoiceBinary(item.binary, env);
    if (resolved) {
      return { binary: item.binary, label: item.label, available: true, path: resolved };
    }
    try {
      const res = spawnSync(item.binary, ['--help'], {
        encoding: 'utf8',
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cleanEnv,
      });
      if (!res.error) {
        return { binary: item.binary, label: item.label, available: true };
      }
    } catch {
      // not installed
    }
    return { binary: item.binary, label: item.label, available: false };
  });
}

/** Parse a command template into argv tokens without invoking a shell (supports single & double quotes). */
export function tokenizeCommandTemplate(template: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < template.length; i++) {
    const ch = template[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function defaultExecFile(binary: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        env: scrubEnv(process.env),
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            reject(new Error(`VOICE_CLI_NOT_FOUND: "${binary}" was not found on PATH. Install it or configure a local HTTP endpoint in Settings → Voice & Dictation.`));
            return;
          }
          const detail = (stderr || stdout || err.message).trim().slice(0, 400);
          reject(new Error(`VOICE_CLI_FAILED: ${detail}`));
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });
}

function extensionForMime(mimeType?: string): string {
  const m = (mimeType ?? '').toLowerCase();
  if (m.includes('wav')) return '.wav';
  if (m.includes('webm')) return '.webm';
  if (m.includes('ogg')) return '.ogg';
  if (m.includes('mp4') || m.includes('m4a')) return '.m4a';
  if (m.includes('mpeg') || m.includes('mp3')) return '.mp3';
  return '.wav';
}

function cleanTranscriptText(raw: string): string {
  return raw
    .replace(/\[\d{2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{2}:\d{2}(?::\d{2})?[.,]\d{3}\]\s*/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
}

/**
 * Transcribe recorded microphone audio using a local HTTP transcription server
 * (Parakeet, Cohere, Whisper.cpp, Faster-Whisper / Speaches, MLX-Audio) or a
 * local CLI binary (`parakeet-mlx`, `whisper-cli`, `mlx_whisper`, `whisper`, or custom command).
 */
export async function transcribeAudio(
  audio: Buffer,
  config: VoiceConfig,
  options: TranscribeOptions = {},
): Promise<TranscribeResult> {
  if (!audio || audio.length === 0) {
    throw new Error('EMPTY_AUDIO: No audio bytes received');
  }
  const start = Date.now();
  const engine: VoiceEngineKind = config.engine ?? 'local-http';
  const timeoutMs = options.timeoutMs ?? 60_000;
  const ext = extensionForMime(options.mimeType);

  if (engine === 'browser') {
    throw new Error('BROWSER_VOICE_MODE: Browser speech recognition runs client-side; choose a local HTTP server or local CLI to transcribe on the backend.');
  }

  if (engine === 'local-http') {
    const endpoint = config.endpoint?.trim() || 'http://127.0.0.1:8000/v1/audio/transcriptions';
    const { url: parsedEndpoint, isLoopback } = validateVoiceEndpoint(endpoint, Boolean(config.allowRemoteEndpoint));
    const model = config.model?.trim() || 'nvidia/parakeet-tdt-0.6b-v2';
    const form = new FormData();
    const blob = new Blob([new Uint8Array(audio)], { type: options.mimeType || 'audio/wav' });
    form.append('file', blob, `recording${ext}`);
    form.append('model', model);
    form.append('response_format', 'json');
    if (config.language && config.language !== 'auto') {
      form.append('language', config.language);
    }

    const headers: Record<string, string> = {};
    if (config.apiKeySecret && options.secrets) {
      if (!isLoopback && parsedEndpoint.protocol !== 'https:') {
        throw new Error('VOICE_SECRET_INSECURE_TRANSPORT: refusing to send API secret over non-loopback HTTP');
      }
      const secretVal = options.secrets.getSecretForTarget(config.apiKeySecret, 'voice:transcribe');
      if (secretVal) headers.Authorization = `Bearer ${secretVal}`;
    }

    if (!isLoopback) {
      const host = parsedEndpoint.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
      if (host && !/^[\d.]+$/.test(host) && !host.includes(':')) {
        const { lookup } = await import('node:dns/promises');
        let records: Array<{ address: string }>;
        try {
          records = await lookup(host, { all: true });
        } catch (err) {
          if (!options.fetchFn) {
            throw new Error(`VOICE_DNS_FAILED: could not resolve "${host}": ${err instanceof Error ? err.message : String(err)}`);
          }
          records = [];
        }
        if (!options.fetchFn && records.length === 0) {
          throw new Error(`VOICE_DNS_FAILED: no DNS records found for "${host}"`);
        }
        for (const rec of records) {
          if (isPrivateOrMetadataHost(rec.address)) {
            throw new Error('VOICE_PRIVATE_ENDPOINT_BLOCKED: remote voice endpoint resolved to a private or metadata IP');
          }
        }
      }
    }

    const fetchImpl = options.fetchFn ?? fetch;
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const detail = await readBoundedVoiceText(res, 16_384).catch(() => '');
      throw new Error(`VOICE_HTTP_${res.status}: ${detail.slice(0, 400) || endpoint}`);
    }
    const contentType = res.headers.get('content-type') ?? '';
    let text = '';
    const raw = await readBoundedVoiceText(res, MAX_VOICE_RESPONSE_BYTES);
    if (contentType.includes('application/json')) {
      const json = JSON.parse(raw) as { text?: string; transcript?: string; result?: string };
      text = String(json.text ?? json.transcript ?? json.result ?? '');
    } else {
      try {
        const json = JSON.parse(raw) as { text?: string; transcript?: string };
        text = String(json.text ?? json.transcript ?? raw);
      } catch {
        text = raw;
      }
    }
    return {
      text: cleanTranscriptText(text),
      engine,
      model,
      durationMs: Date.now() - start,
    };
  }

  // Write audio to a private temporary directory for local CLI / custom command transcription
  const tmpDir = await mkdtemp(join(tmpdir(), 'gb-voice-'));
  const wavPath = join(tmpDir, `input${ext}`);
  const execImpl = options.execFileFn ?? defaultExecFile;

  try {
    await writeFile(wavPath, audio, { mode: 0o600 });

    let binary = '';
    let args: string[] = [];

    if (engine === 'custom-cmd') {
      const template = config.commandTemplate?.trim();
      if (!template) {
        throw new Error('VOICE_CMD_MISSING: Configure a command template with {file} in Settings → Voice & Dictation.');
      }
      const tokens = tokenizeCommandTemplate(template).map(tok =>
        tok.replace(/\{file\}/g, wavPath).replace(/\{dir\}/g, tmpDir),
      );
      if (tokens.length === 0) {
        throw new Error('VOICE_CMD_EMPTY: Command template is empty.');
      }
      binary = validateVoiceBinaryPath(tokens[0]!, 'custom-cmd');
      args = tokens.slice(1);
      for (const arg of args) {
        if (CONTROL_OR_META_RE.test(arg)) {
          throw new Error('VOICE_INVALID_ARG: custom-cmd arguments cannot contain control or shell metacharacters');
        }
      }
      if (!template.includes('{file}')) {
        args.push(wavPath);
      }
    } else {
      // local-cli
      binary = validateVoiceBinaryPath(config.binaryPath?.trim() || 'whisper-cli', 'local-cli');
      const base = binary.split(/[\\/]/).pop()?.toLowerCase() ?? binary.toLowerCase();
      if (base.includes('parakeet')) {
        args = [wavPath, '--output-format', 'txt', '--output-dir', tmpDir];
        if (config.model?.trim()) args.push('--model', config.model.trim());
      } else if (base.includes('mlx_whisper')) {
        args = [wavPath, '--output-format', 'txt', '--output-dir', tmpDir];
        if (config.model?.trim()) args.push('--model', config.model.trim());
        if (config.language && config.language !== 'auto') args.push('--language', config.language);
      } else if (base === 'whisper' || base === 'whisper.exe') {
        args = [wavPath, '--output_format', 'txt', '--output_dir', tmpDir];
        if (config.model?.trim()) args.push('--model', config.model.trim());
        if (config.language && config.language !== 'auto') args.push('--language', config.language);
      } else {
        // whisper.cpp (`whisper-cli` / `whisper-cpp`)
        args = ['-f', wavPath, '-nt'];
        if (config.modelPath?.trim()) args.push('-m', config.modelPath.trim());
        if (config.language && config.language !== 'auto') args.push('-l', config.language);
      }
    }

    const execBinary = options.execFileFn ? binary : (resolveVoiceBinary(binary) ?? binary);
    const { stdout } = await execImpl(execBinary, args, timeoutMs);
    let transcript = cleanTranscriptText(stdout);

    // Many CLIs (parakeet-mlx, mlx_whisper, whisper) write a `.txt` sidecar in tmpDir
    if (!transcript) {
      const files = await readdir(tmpDir).catch(() => []);
      const txtFile = files.find(f => f.endsWith('.txt'));
      if (txtFile) {
        const content = await readFile(join(tmpDir, txtFile), 'utf8').catch(() => '');
        transcript = cleanTranscriptText(content);
      }
    }

    return {
      text: transcript,
      engine,
      model: config.model?.trim() || binary,
      durationMs: Date.now() - start,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
