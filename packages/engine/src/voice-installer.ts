import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { scrubEnv } from './sandbox.js';
import {
  resolveVoiceBinary,
  voiceDataDir,
  voiceModelsDir,
  voiceVenvBinDir,
  voiceVenvDir,
  type VoiceConfig,
} from './voice.js';

export type VoiceInstallPhase =
  | 'idle'
  | 'preparing'
  | 'installing-runtime'
  | 'downloading-model'
  | 'configuring'
  | 'done'
  | 'error';

export interface VoiceInstallProgress {
  modelId: string;
  phase: VoiceInstallPhase;
  percent: number;
  downloadedBytes?: number;
  totalBytes?: number;
  message: string;
  error?: string;
  startedAt: string;
  updatedAt: string;
}

export interface VoicePrerequisites {
  platform: NodeJS.Platform;
  arch: string;
  brew: string | null;
  uv: string | null;
  python3: string | null;
  whisperCli: string | null;
  parakeetMlx: string | null;
  mlxWhisper: string | null;
}

export interface VoiceModelDefinition {
  id: string;
  name: string;
  provider: 'Parakeet' | 'Whisper.cpp' | 'MLX Whisper' | 'Faster-Whisper' | 'Browser';
  kind: 'whisper-cpp' | 'parakeet-mlx' | 'mlx-whisper' | 'faster-whisper' | 'browser';
  sizeLabel: string;
  description: string;
  appleSiliconOnly?: boolean;
  /** Direct GGML download URL for whisper.cpp models */
  downloadUrl?: string;
  /** Optional expected SHA-256 hex digest for direct downloads. */
  sha256?: string;
  /** Target filename inside voiceModelsDir() */
  modelFilename?: string;
  /** HuggingFace / model identifier for Python runtimes */
  hfModelId?: string;
  /** Default whisper model size for faster-whisper */
  fasterWhisperSize?: string;
}

export interface VoiceModelStatus {
  id: string;
  name: string;
  provider: VoiceModelDefinition['provider'];
  kind: VoiceModelDefinition['kind'];
  sizeLabel: string;
  description: string;
  recommended: boolean;
  supported: boolean;
  unsupportedReason?: string;
  installed: boolean;
  active: boolean;
  canDelete: boolean;
  installedBytes?: number;
  modelPath?: string;
  binaryPath?: string;
}

export interface VoiceInstallerOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchFn?: typeof fetch;
  execFileFn?: (binary: string, args: string[], options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal }) => Promise<{ stdout: string; stderr: string }>;
  onProgress?: (progress: VoiceInstallProgress) => void;
  signal?: AbortSignal;
}

export const VOICE_MODEL_CATALOG: VoiceModelDefinition[] = [
  {
    id: 'parakeet-mlx-v2',
    name: 'NVIDIA Parakeet TDT 0.6B v2',
    provider: 'Parakeet',
    kind: 'parakeet-mlx',
    sizeLabel: '~600 MB',
    description: 'Ultra-fast, top-accuracy English speech recognition natively accelerated on Apple Silicon (MLX).',
    appleSiliconOnly: true,
    hfModelId: 'mlx-community/parakeet-tdt-0.6b-v2',
  },
  {
    id: 'whisper-cpp-base-en',
    name: 'Whisper.cpp Base (English)',
    provider: 'Whisper.cpp',
    kind: 'whisper-cpp',
    sizeLabel: '~142 MB',
    description: 'Lightweight, fast native C++ transcription with Metal/CPU acceleration. Great everyday default.',
    downloadUrl: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin',
    modelFilename: 'ggml-base.en.bin',
  },
  {
    id: 'whisper-cpp-large-v3-turbo',
    name: 'Whisper.cpp Large v3 Turbo',
    provider: 'Whisper.cpp',
    kind: 'whisper-cpp',
    sizeLabel: '~574 MB',
    description: 'Quantized (Q5_0) multilingual Whisper Large v3 Turbo for highest accuracy across 90+ languages.',
    downloadUrl: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin',
    modelFilename: 'ggml-large-v3-turbo-q5_0.bin',
  },
  {
    id: 'mlx-whisper-turbo',
    name: 'MLX Whisper Large v3 Turbo',
    provider: 'MLX Whisper',
    kind: 'mlx-whisper',
    sizeLabel: '~800 MB',
    description: 'Multilingual Whisper Large v3 Turbo running natively on Apple Silicon GPU via MLX.',
    appleSiliconOnly: true,
    hfModelId: 'mlx-community/whisper-large-v3-turbo',
  },
  {
    id: 'faster-whisper-base',
    name: 'Faster-Whisper Base (Cross-Platform)',
    provider: 'Faster-Whisper',
    kind: 'faster-whisper',
    sizeLabel: '~145 MB',
    description: 'CTranslate2 Whisper running inside an isolated Grantbound Python venv. Works on macOS, Linux, and Windows.',
    fasterWhisperSize: 'base',
  },
  {
    id: 'browser',
    name: 'Browser Speech Recognition',
    provider: 'Browser',
    kind: 'browser',
    sizeLabel: '0 MB',
    description: 'Instant zero-download dictation using your browser / OS built-in speech API.',
  },
];

const FASTER_WHISPER_SCRIPT = `#!/usr/bin/env python3
import argparse
import sys
from faster_whisper import WhisperModel

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="base")
    parser.add_argument("--download-only", action="store_true")
    parser.add_argument("audio", nargs="?")
    args = parser.parse_args()

    model = WhisperModel(args.model, device="auto", compute_type="int8")
    if args.download_only:
        print("OK")
        return
    if not args.audio:
        sys.exit("No audio file provided")
    segments, _ = model.transcribe(args.audio, beam_size=5)
    text = " ".join(seg.text.strip() for seg in segments if seg.text.strip())
    print(text)

if __name__ == "__main__":
    main()
`;

function markerPathFor(modelId: string, env: NodeJS.ProcessEnv): string {
  return join(voiceModelsDir(env), `${modelId}.installed.json`);
}

function fasterWhisperScriptPath(env: NodeJS.ProcessEnv): string {
  return join(voiceDataDir(env), 'scripts', 'transcribe_faster_whisper.py');
}

function venvPythonPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  return join(voiceVenvBinDir(env, platform), platform === 'win32' ? 'python.exe' : 'python');
}

function defaultExec(
  binary: string,
  args: string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(new Error(`${binary} cancelled`));
      return;
    }
    const child = execFile(
      binary,
      args,
      {
        encoding: 'utf8',
        timeout: options?.timeoutMs ?? 600_000,
        maxBuffer: 20 * 1024 * 1024,
        env: scrubEnv(options?.env ?? process.env),
        signal: options?.signal,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message).trim().slice(0, 600);
          reject(new Error(`${binary} failed: ${detail}`));
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
    child.stdin?.end();
  });
}

function buildAugmentedEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const pathSep = platform === 'win32' ? ';' : ':';
  const extra = [voiceVenvBinDir(env, platform)];
  if (platform === 'darwin') {
    extra.push('/opt/homebrew/bin', '/usr/local/bin');
  } else if (platform !== 'win32') {
    extra.push('/usr/local/bin');
  }
  const current = env.PATH ?? '';
  const merged = [...extra, ...current.split(pathSep).filter(Boolean)].join(pathSep);
  return { ...scrubEnv(env), PATH: merged };
}

export function detectVoicePrerequisites(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): VoicePrerequisites {
  return {
    platform,
    arch,
    brew: platform === 'darwin' ? resolveVoiceBinary('brew', env, platform) : null,
    uv: resolveVoiceBinary('uv', env, platform),
    python3: resolveVoiceBinary('python3', env, platform) ?? resolveVoiceBinary('python', env, platform),
    whisperCli: resolveVoiceBinary('whisper-cli', env, platform),
    parakeetMlx: resolveVoiceBinary('parakeet-mlx', env, platform),
    mlxWhisper: resolveVoiceBinary('mlx_whisper', env, platform),
  };
}

export function getVoiceConfigForModel(
  modelId: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): VoiceConfig {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const def = VOICE_MODEL_CATALOG.find(m => m.id === modelId);
  if (!def) {
    throw new Error(`Unknown voice model: ${modelId}`);
  }

  if (def.kind === 'browser') {
    return {
      engine: 'browser',
      preset: 'browser',
      language: 'auto',
    };
  }

  if (def.kind === 'whisper-cpp') {
    const bin = resolveVoiceBinary('whisper-cli', env, platform) ?? 'whisper-cli';
    const modelPath = join(voiceModelsDir(env), def.modelFilename!);
    return {
      engine: 'local-cli',
      preset: def.id,
      binaryPath: bin,
      modelPath,
      model: def.id,
      language: def.id.endsWith('-en') ? 'en' : 'auto',
    };
  }

  if (def.kind === 'parakeet-mlx') {
    const bin = resolveVoiceBinary('parakeet-mlx', env, platform) ?? join(voiceVenvBinDir(env, platform), 'parakeet-mlx');
    return {
      engine: 'local-cli',
      preset: def.id,
      binaryPath: bin,
      model: def.hfModelId,
      language: 'en',
    };
  }

  if (def.kind === 'mlx-whisper') {
    const bin = resolveVoiceBinary('mlx_whisper', env, platform) ?? join(voiceVenvBinDir(env, platform), 'mlx_whisper');
    return {
      engine: 'local-cli',
      preset: def.id,
      binaryPath: bin,
      model: def.hfModelId,
      language: 'auto',
    };
  }

  // faster-whisper via Grantbound managed venv python script
  const py = venvPythonPath(env, platform);
  const script = fasterWhisperScriptPath(env);
  return {
    engine: 'custom-cmd',
    preset: def.id,
    model: `faster-whisper-${def.fasterWhisperSize ?? 'base'}`,
    commandTemplate: `"${py}" "${script}" --model ${def.fasterWhisperSize ?? 'base'} "{file}"`,
    language: 'auto',
  };
}

export function listVoiceModels(
  activeConfig?: VoiceConfig,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; arch?: string; prereqs?: VoicePrerequisites } = {},
): VoiceModelStatus[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const prereqs = options.prereqs ?? detectVoicePrerequisites(env, platform, arch);
  const isAppleSilicon = platform === 'darwin' && arch === 'arm64';

  return VOICE_MODEL_CATALOG.map(def => {
    const supported = !def.appleSiliconOnly || isAppleSilicon;
    const unsupportedReason = def.appleSiliconOnly && !isAppleSilicon
      ? 'Requires Apple Silicon (M1–M4 Mac)'
      : undefined;

    const recommended = isAppleSilicon
      ? def.id === 'parakeet-mlx-v2' || def.id === 'whisper-cpp-base-en'
      : def.id === 'whisper-cpp-base-en' || def.id === 'faster-whisper-base';

    let installed = false;
    let installedBytes: number | undefined;
    let modelPath: string | undefined;
    let binaryPath: string | undefined;
    let canDelete = false;

    if (def.kind === 'browser') {
      installed = true;
    } else if (def.kind === 'whisper-cpp' && def.modelFilename) {
      modelPath = join(voiceModelsDir(env), def.modelFilename);
      binaryPath = prereqs.whisperCli ?? undefined;
      if (existsSync(modelPath)) {
        try {
          const st = statSync(modelPath);
          if (st.size > 1024) {
            installedBytes = st.size;
            canDelete = true;
            installed = Boolean(prereqs.whisperCli);
          }
        } catch {
          // ignore
        }
      }
    } else if (def.kind === 'parakeet-mlx') {
      binaryPath = prereqs.parakeetMlx ?? undefined;
      const marker = markerPathFor(def.id, env);
      installed = Boolean(prereqs.parakeetMlx) && existsSync(marker);
      canDelete = existsSync(marker);
    } else if (def.kind === 'mlx-whisper') {
      binaryPath = prereqs.mlxWhisper ?? undefined;
      const marker = markerPathFor(def.id, env);
      installed = Boolean(prereqs.mlxWhisper) && existsSync(marker);
      canDelete = existsSync(marker);
    } else if (def.kind === 'faster-whisper') {
      const py = venvPythonPath(env, platform);
      const script = fasterWhisperScriptPath(env);
      const marker = markerPathFor(def.id, env);
      binaryPath = existsSync(py) ? py : undefined;
      modelPath = existsSync(script) ? script : undefined;
      installed = existsSync(py) && existsSync(script) && existsSync(marker);
      canDelete = existsSync(marker);
    }

    const active = Boolean(
      installed && activeConfig && (
        activeConfig.preset === def.id
        || (def.kind === 'browser' && activeConfig.engine === 'browser')
        || (def.kind === 'whisper-cpp' && modelPath && activeConfig.modelPath === modelPath)
        || (def.hfModelId && activeConfig.model === def.hfModelId && activeConfig.engine === 'local-cli')
      ),
    );

    return {
      id: def.id,
      name: def.name,
      provider: def.provider,
      kind: def.kind,
      sizeLabel: def.sizeLabel,
      description: def.description,
      recommended,
      supported,
      unsupportedReason,
      installed,
      active,
      canDelete,
      installedBytes,
      modelPath,
      binaryPath,
    };
  });
}

async function ensureManagedVenv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  execImpl: NonNullable<VoiceInstallerOptions['execFileFn']>,
  signal?: AbortSignal,
): Promise<string> {
  const py = venvPythonPath(env, platform);
  if (existsSync(py)) return py;

  const venvDir = voiceVenvDir(env);
  await mkdir(dirname(venvDir), { recursive: true });
  const augEnv = buildAugmentedEnv(env, platform);

  const uv = resolveVoiceBinary('uv', env, platform);
  if (uv) {
    await execImpl(uv, ['venv', venvDir], { timeoutMs: 120_000, env: augEnv, signal });
    return py;
  }

  const sysPy = resolveVoiceBinary('python3', env, platform) ?? resolveVoiceBinary('python', env, platform);
  if (!sysPy) {
    throw new Error('Python 3 (or uv) is required to install this speech runtime. Install Python 3 or try Whisper.cpp / Browser Dictation.');
  }
  await execImpl(sysPy, ['-m', 'venv', venvDir], { timeoutMs: 120_000, env: augEnv, signal });
  return py;
}

async function installPythonPackage(
  pkgName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  execImpl: NonNullable<VoiceInstallerOptions['execFileFn']>,
  signal?: AbortSignal,
): Promise<string> {
  const py = await ensureManagedVenv(env, platform, execImpl, signal);
  const augEnv = buildAugmentedEnv(env, platform);
  const uv = resolveVoiceBinary('uv', env, platform);
  if (uv) {
    await execImpl(uv, ['pip', 'install', '--python', py, '--upgrade', pkgName], { timeoutMs: 600_000, env: augEnv, signal });
    return py;
  }
  await execImpl(py, ['-m', 'pip', 'install', '--upgrade', pkgName], { timeoutMs: 600_000, env: augEnv, signal });
  return py;
}

const MAX_VOICE_MODEL_DOWNLOAD_BYTES = Math.floor(3.5 * 1024 * 1024 * 1024);

function assertSafeModelDownloadUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid model download URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS model download URL: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const allowed =
    host === 'huggingface.co'
    || host.endsWith('.huggingface.co')
    || host.endsWith('.hf.co');
  if (!allowed) {
    throw new Error(`Refusing model download from untrusted host: ${host}`);
  }
  return parsed;
}

async function downloadFileWithProgress(
  url: string,
  destPath: string,
  options: {
    fetchFn: typeof fetch;
    signal?: AbortSignal;
    maxBytes?: number;
    expectedSha256?: string;
    onChunk: (downloadedBytes: number, totalBytes?: number) => void;
  },
): Promise<number> {
  await mkdir(dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.part`;
  const maxBytes = options.maxBytes ?? MAX_VOICE_MODEL_DOWNLOAD_BYTES;

  let currentUrl = assertSafeModelDownloadUrl(url).toString();
  let res: Response | undefined;
  for (let hop = 0; hop < 6; hop++) {
    res = await options.fetchFn(currentUrl, {
      redirect: 'manual',
      signal: options.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!loc) throw new Error(`Redirect missing Location header from ${currentUrl}`);
      currentUrl = assertSafeModelDownloadUrl(new URL(loc, currentUrl).toString()).toString();
      continue;
    }
    break;
  }
  if (!res || !res.ok || !res.body) {
    throw new Error(`Download failed (HTTP ${res?.status ?? 0}) from ${currentUrl}`);
  }
  const contentLenHeader = res.headers.get('content-length');
  const totalBytes = contentLenHeader ? Number(contentLenHeader) : undefined;
  if (totalBytes && Number.isFinite(totalBytes) && totalBytes > maxBytes) {
    await res.body.cancel().catch(() => {});
    throw new Error(`Model download size (${totalBytes} bytes) exceeds safety cap (${maxBytes} bytes)`);
  }
  const reader = res.body.getReader();
  const out = createWriteStream(tmpPath);
  const sha256 = options.expectedSha256 ? createHash('sha256') : undefined;
  let streamError: Error | null = null;
  out.on('error', err => {
    streamError = err;
  });

  const waitForDrain = () =>
    new Promise<void>((resolve, reject) => {
      if (streamError) {
        reject(streamError);
        return;
      }
      if (options.signal?.aborted) {
        reject(new Error('Download cancelled'));
        return;
      }
      const cleanup = () => {
        out.off('drain', onDrain);
        out.off('error', onError);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('Download cancelled'));
      };
      out.once('drain', onDrain);
      out.once('error', onError);
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });

  let downloaded = 0;
  try {
    for (;;) {
      if (streamError) throw streamError;
      if (options.signal?.aborted) {
        throw new Error('Download cancelled');
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (streamError) throw streamError;
      if (value && value.byteLength > 0) {
        downloaded += value.byteLength;
        if (downloaded > maxBytes) {
          throw new Error(`Model download exceeded maximum allowed size (${maxBytes} bytes)`);
        }
        const chunkBuf = Buffer.from(value);
        sha256?.update(chunkBuf);
        if (!out.write(chunkBuf)) {
          await waitForDrain();
        }
        options.onChunk(downloaded, Number.isFinite(totalBytes) && totalBytes! > 0 ? totalBytes : undefined);
      }
    }
    if (streamError) throw streamError;
    await new Promise<void>((resolve, reject) => {
      if (streamError) {
        reject(streamError);
        return;
      }
      const onFinish = () => {
        out.off('error', onErr);
        resolve();
      };
      const onErr = (err: Error) => {
        out.off('finish', onFinish);
        reject(err);
      };
      out.once('finish', onFinish);
      out.once('error', onErr);
      out.end();
    });
    if (sha256 && options.expectedSha256) {
      const actual = sha256.digest('hex').toLowerCase();
      if (actual !== options.expectedSha256.trim().toLowerCase()) {
        throw new Error(`Model download SHA-256 checksum mismatch (expected ${options.expectedSha256}, got ${actual})`);
      }
    }
    await rename(tmpPath, destPath);
    return downloaded;
  } catch (err) {
    await reader.cancel().catch(() => {});
    out.destroy();
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Download and configure a local speech-to-text model (runtime + weights) directly inside Grantbound Studio.
 * Returns the ready-to-save VoiceConfig.
 */
export async function installVoiceModel(
  modelId: string,
  options: VoiceInstallerOptions = {},
): Promise<VoiceConfig> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchImpl = options.fetchFn ?? fetch;
  const execImpl = options.execFileFn ?? defaultExec;
  const signal = options.signal;
  const startedAt = new Date().toISOString();

  const def = VOICE_MODEL_CATALOG.find(m => m.id === modelId);
  if (!def) {
    throw new Error(`Unknown voice model: ${modelId}`);
  }
  if (def.appleSiliconOnly && !(platform === 'darwin' && arch === 'arm64')) {
    throw new Error(`${def.name} requires Apple Silicon (arm64 macOS). Choose Whisper.cpp or Faster-Whisper on this machine.`);
  }

  const report = (
    phase: VoiceInstallPhase,
    percent: number,
    message: string,
    extra?: { downloadedBytes?: number; totalBytes?: number; error?: string },
  ) => {
    options.onProgress?.({
      modelId,
      phase,
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      message,
      startedAt,
      updatedAt: new Date().toISOString(),
      ...extra,
    });
  };

  try {
    report('preparing', 2, `Preparing ${def.name}…`);

    if (def.kind === 'browser') {
      const cfg = getVoiceConfigForModel(modelId, { env, platform });
      report('done', 100, 'Browser speech recognition enabled.');
      return cfg;
    }

    const augEnv = buildAugmentedEnv(env, platform);

    if (def.kind === 'whisper-cpp') {
      let whisperBin = resolveVoiceBinary('whisper-cli', env, platform);
      if (!whisperBin) {
        report('installing-runtime', 10, 'Installing whisper.cpp CLI via Homebrew…');
        const brew = platform === 'darwin' ? resolveVoiceBinary('brew', env, platform) : null;
        if (!brew) {
          throw new Error(
            'whisper-cli was not found. Install whisper-cpp (e.g. `brew install whisper-cpp` on macOS) or try Faster-Whisper for zero-brew Python setup.',
          );
        }
        await execImpl(brew, ['install', 'whisper-cpp'], { timeoutMs: 600_000, env: augEnv, signal });
        whisperBin = resolveVoiceBinary('whisper-cli', env, platform);
        if (!whisperBin) {
          throw new Error('Homebrew finished installing whisper-cpp, but `whisper-cli` could not be located.');
        }
      }

      const destPath = join(voiceModelsDir(env), def.modelFilename!);
      if (!existsSync(destPath) || statSync(destPath).size < 1024) {
        report('downloading-model', 20, `Downloading ${def.modelFilename} (${def.sizeLabel})…`);
        await downloadFileWithProgress(def.downloadUrl!, destPath, {
          fetchFn: fetchImpl,
          signal,
          expectedSha256: def.sha256,
          onChunk: (downloaded, total) => {
            const pct = total ? 20 + Math.round((downloaded / total) * 75) : 50;
            const detail = total
              ? `Downloading ${def.modelFilename}: ${formatMb(downloaded)} / ${formatMb(total)} (${Math.round((downloaded / total) * 100)}%)`
              : `Downloading ${def.modelFilename}: ${formatMb(downloaded)}…`;
            report('downloading-model', pct, detail, { downloadedBytes: downloaded, totalBytes: total });
          },
        });
      }

      report('configuring', 97, 'Saving Voice & Dictation configuration…');
      const cfg = getVoiceConfigForModel(modelId, { env, platform });
      report('done', 100, `${def.name} downloaded and ready to use.`);
      return cfg;
    }

    if (def.kind === 'parakeet-mlx') {
      report('installing-runtime', 15, 'Installing parakeet-mlx in Grantbound managed Python environment…');
      const py = await installPythonPackage('parakeet-mlx', env, platform, execImpl, signal);

      report('downloading-model', 55, `Downloading ${def.hfModelId} (${def.sizeLabel})…`);
      await execImpl(
        py,
        ['-c', `from parakeet_mlx import from_pretrained; from_pretrained(${JSON.stringify(def.hfModelId)})`],
        { timeoutMs: 600_000, env: augEnv, signal },
      );

      await mkdir(voiceModelsDir(env), { recursive: true });
      await writeFile(
        markerPathFor(def.id, env),
        JSON.stringify({ id: def.id, model: def.hfModelId, installedAt: new Date().toISOString() }, null, 2),
        'utf8',
      );
      report('configuring', 97, 'Saving Voice & Dictation configuration…');
      const cfg = getVoiceConfigForModel(modelId, { env, platform });
      report('done', 100, `${def.name} downloaded and ready to use.`);
      return cfg;
    }

    if (def.kind === 'mlx-whisper') {
      report('installing-runtime', 15, 'Installing mlx-whisper in Grantbound managed Python environment…');
      const py = await installPythonPackage('mlx-whisper', env, platform, execImpl, signal);

      report('downloading-model', 55, `Downloading ${def.hfModelId} (${def.sizeLabel})…`);
      await execImpl(
        py,
        ['-c', `from huggingface_hub import snapshot_download; snapshot_download(${JSON.stringify(def.hfModelId)})`],
        { timeoutMs: 600_000, env: augEnv, signal },
      );

      await mkdir(voiceModelsDir(env), { recursive: true });
      await writeFile(
        markerPathFor(def.id, env),
        JSON.stringify({ id: def.id, model: def.hfModelId, installedAt: new Date().toISOString() }, null, 2),
        'utf8',
      );
      report('configuring', 97, 'Saving Voice & Dictation configuration…');
      const cfg = getVoiceConfigForModel(modelId, { env, platform });
      report('done', 100, `${def.name} downloaded and ready to use.`);
      return cfg;
    }

    // faster-whisper
    report('installing-runtime', 15, 'Installing faster-whisper in Grantbound managed Python environment…');
    const py = await installPythonPackage('faster-whisper', env, platform, execImpl, signal);

    const scriptPath = fasterWhisperScriptPath(env);
    await mkdir(dirname(scriptPath), { recursive: true });
    await writeFile(scriptPath, FASTER_WHISPER_SCRIPT, { mode: 0o755 });

    report('downloading-model', 55, `Downloading Faster-Whisper "${def.fasterWhisperSize ?? 'base'}" weights (${def.sizeLabel})…`);
    await execImpl(py, [scriptPath, '--model', def.fasterWhisperSize ?? 'base', '--download-only'], {
      timeoutMs: 600_000,
      env: augEnv,
      signal,
    });

    await mkdir(voiceModelsDir(env), { recursive: true });
    await writeFile(
      markerPathFor(def.id, env),
      JSON.stringify({ id: def.id, size: def.fasterWhisperSize ?? 'base', installedAt: new Date().toISOString() }, null, 2),
      'utf8',
    );
    report('configuring', 97, 'Saving Voice & Dictation configuration…');
    const cfg = getVoiceConfigForModel(modelId, { env, platform });
    report('done', 100, `${def.name} downloaded and ready to use.`);
    return cfg;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    report('error', 0, msg, { error: msg });
    throw err;
  }
}

export async function deleteVoiceModel(
  modelId: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  const def = VOICE_MODEL_CATALOG.find(m => m.id === modelId);
  if (!def || def.kind === 'browser') return false;

  let removed = false;
  if (def.modelFilename) {
    const filePath = join(voiceModelsDir(env), def.modelFilename);
    if (existsSync(filePath)) {
      await rm(filePath, { force: true });
      removed = true;
    }
  }
  const marker = markerPathFor(def.id, env);
  if (existsSync(marker)) {
    await rm(marker, { force: true });
    removed = true;
  }
  return removed;
}
