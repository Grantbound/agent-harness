import { spawn } from 'node:child_process';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { BASH_TIMEOUT_MS } from './constants.js';
import { capObservationSync } from './observations.js';
import { scrubEnv } from './sandbox.js';
import type { Workspace } from './workspace.js';

const SKIP_DIR = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'target',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  '.harness',
]);
const MAX_PATTERN_LENGTH = 256;
const MAX_GREP_FILE_BYTES = 1024 * 1024; // 1 MiB
const MAX_BASH_BUFFER_BYTES = 2 * 1024 * 1024;

function isHarnessRelativePath(rel: string): boolean {
  const lower = rel.toLowerCase();
  return lower === '.harness' || lower.startsWith('.harness/');
}

function compileGlobStar(pattern: string): RegExp {
  return new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '::DOUBLE::')
      .replace(/\*/g, '[^/]*')
      .replace(/::DOUBLE::/g, '.*')}$`,
  );
}

function compileGlobMatcher(pattern: string): (relPath: string) => boolean {
  const normalized = pattern.replace(/\\/g, '/');
  if (normalized.startsWith('**/')) {
    const restMatcher = compileGlobMatcher(normalized.slice(3));
    const fullRegex = compileGlobStar(normalized);
    return (relPath: string) => restMatcher(relPath) || fullRegex.test(relPath);
  }
  const regex = compileGlobStar(normalized);
  return (relPath: string) => regex.test(relPath);
}

export async function walkFiles(
  root: string,
  acc: string[] = [],
  dir = root,
  visitor?: (absPath: string) => boolean | void,
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const name = entry.name;
    if (SKIP_DIR.has(name.toLowerCase())) continue;
    // Skip symbolic links to prevent broken-link crashes, infinite cycles, and jail escapes
    if (entry.isSymbolicLink()) continue;
    const abs = join(dir, name);
    if (entry.isDirectory()) {
      await walkFiles(root, acc, abs, visitor);
      if (visitor && visitor('') === false) return acc;
    } else if (entry.isFile()) {
      if (visitor) {
        if (visitor(abs) === false) return acc;
      } else {
        acc.push(abs);
      }
    }
  }
  return acc;
}

async function staticGlobStartDir(workspace: Workspace, normalizedPattern: string): Promise<string | undefined> {
  const segments = normalizedPattern.split('/');
  const staticPrefix: string[] = [];
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (!seg || seg.includes('*') || seg.includes('?') || seg.includes('[')) break;
    staticPrefix.push(seg);
  }
  if (staticPrefix.length === 0) return workspace.root;
  const prefixRel = staticPrefix.join('/');
  if (isHarnessRelativePath(prefixRel)) return undefined;
  try {
    // Verify no symlink in the static prefix escapes the canonical workspace root or points into .harness/
    const resolved = await workspace.resolveExisting(prefixRel);
    const canonRoot = await workspace.getCanonicalRoot();
    const canonRel = relative(canonRoot, resolved).replace(/\\/g, '/');
    if (isHarnessRelativePath(canonRel)) return undefined;
    // Also reject if any static prefix component itself is a symlink
    let cursor = workspace.root;
    for (const seg of staticPrefix) {
      cursor = join(cursor, seg);
      const st = await lstat(cursor);
      if (st.isSymbolicLink()) return undefined;
    }
    return workspace.resolvePath(prefixRel);
  } catch {
    return undefined;
  }
}

export async function globWorkspace(workspace: Workspace, pattern: string): Promise<string[]> {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`GLOB_PATTERN_TOO_LONG: max ${MAX_PATTERN_LENGTH} chars`);
  }
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const startDir = await staticGlobStartDir(workspace, normalized);
  if (!startDir) return [];
  const matches = compileGlobMatcher(normalized);
  const hits: string[] = [];
  await walkFiles(workspace.root, [], startDir, (abs) => {
    if (hits.length >= 200) return false;
    if (!abs) return true;
    const rel = relative(workspace.root, abs).replace(/\\/g, '/');
    if (isHarnessRelativePath(rel)) return true;
    if (matches(rel)) {
      hits.push(rel);
      if (hits.length >= 200) return false;
    }
    return true;
  });
  return hits;
}

function isSafeGrepRegex(pattern: string): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) return false;
  // Reject backreferences, nested quantifiers, quantified alternations (ReDoS), and huge repetition bounds
  if (/\\[1-9]/.test(pattern)) return false;
  if (/\{(\d+)(?:,(\d*))?\}/.test(pattern)) {
    for (const m of pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/g)) {
      const lo = Number(m[1]);
      const hi = m[2] ? Number(m[2]) : lo;
      if (lo > 1000 || hi > 1000) return false;
    }
  }
  let depth = 0;
  const groupHasQuantifier: boolean[] = [];
  const groupHasAlternation: boolean[] = [];
  let inClass = false;
  let prevQuant = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') { i++; prevQuant = false; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; prevQuant = false; continue; }
    if (ch === '(') {
      depth++;
      groupHasQuantifier.push(false);
      groupHasAlternation.push(false);
      prevQuant = false;
      continue;
    }
    if (ch === '|') {
      if (groupHasAlternation.length > 0) groupHasAlternation[groupHasAlternation.length - 1] = true;
      prevQuant = false;
      continue;
    }
    if (ch === ')') {
      const hadInnerQuant = groupHasQuantifier.pop() ?? false;
      const hadInnerAlt = groupHasAlternation.pop() ?? false;
      depth = Math.max(0, depth - 1);
      const next = pattern[i + 1];
      if ((hadInnerQuant || hadInnerAlt) && (next === '*' || next === '+' || next === '{')) return false;
      if (hadInnerQuant && groupHasQuantifier.length > 0) groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      prevQuant = false;
      continue;
    }
    if (ch === '*' || ch === '+' || ch === '{') {
      if (prevQuant) return false;
      prevQuant = true;
      if (groupHasQuantifier.length > 0) groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      continue;
    }
    if (ch === '?') continue;
    prevQuant = false;
  }
  return true;
}

export async function grepWorkspace(workspace: Workspace, pattern: string, pathPrefix?: string): Promise<string[]> {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`GREP_PATTERN_TOO_LONG: max ${MAX_PATTERN_LENGTH} chars`);
  }
  if (!isSafeGrepRegex(pattern)) {
    throw new Error('UNSAFE_GREP_PATTERN');
  }
  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch {
    throw new Error('INVALID_GREP_PATTERN');
  }
  const normalizedPrefix = pathPrefix?.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalizedPrefix && isHarnessRelativePath(normalizedPrefix)) {
    throw new Error('HARNESS_INTERNAL_PATH_DENIED: cannot grep inside .harness/');
  }
  const hasSymlinkSegment = async (relPath: string): Promise<boolean> => {
    const segs = relPath.split('/').filter(Boolean);
    let cursor = workspace.root;
    for (const seg of segs) {
      cursor = join(cursor, seg);
      const st = await lstat(cursor).catch(() => undefined);
      if (!st || st.isSymbolicLink()) return true;
    }
    return false;
  };
  let files: string[];
  if (normalizedPrefix) {
    // Fast path: if pathPrefix resolves to a specific directory or file inside workspace, walk only that subtree
    let prefixAbs: string | undefined;
    try {
      prefixAbs = workspace.resolvePath(normalizedPrefix);
    } catch {
      return [];
    }
    const relPrefix = relative(workspace.root, prefixAbs).replace(/\\/g, '/');
    if (isHarnessRelativePath(relPrefix)) {
      throw new Error('HARNESS_INTERNAL_PATH_DENIED: cannot grep inside .harness/');
    }
    const info = await lstat(prefixAbs).catch(() => undefined);
    if (info && !info.isSymbolicLink() && info.isFile()) {
      if (await hasSymlinkSegment(relPrefix)) return [];
      try {
        await workspace.resolveExisting(relPrefix);
      } catch {
        return [];
      }
      files = [prefixAbs];
    } else if (info && !info.isSymbolicLink() && info.isDirectory()) {
      if (await hasSymlinkSegment(relPrefix)) return [];
      try {
        const real = await workspace.resolveExisting(relPrefix);
        const canonRoot = await workspace.getCanonicalRoot();
        if (isHarnessRelativePath(relative(canonRoot, real).replace(/\\/g, '/'))) {
          throw new Error('HARNESS_INTERNAL_PATH_DENIED: cannot grep inside .harness/');
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('HARNESS_INTERNAL_PATH_DENIED')) throw err;
        return [];
      }
      files = await walkFiles(workspace.root, [], prefixAbs);
    } else {
      // Prefix may be a partial filename prefix (e.g. "src/foo" matching "src/foobar.ts"): walk only its parent dir if present
      const parentDir = dirname(prefixAbs);
      const parentRel = relative(workspace.root, parentDir).replace(/\\/g, '/');
      if (parentRel && isHarnessRelativePath(parentRel)) {
        throw new Error('HARNESS_INTERNAL_PATH_DENIED: cannot grep inside .harness/');
      }
      if (parentRel && (await hasSymlinkSegment(parentRel))) return [];
      const parentInfo = await lstat(parentDir).catch(() => undefined);
      if (parentInfo && !parentInfo.isSymbolicLink() && parentInfo.isDirectory()) {
        if (parentRel) {
          try {
            await workspace.resolveExisting(parentRel);
          } catch {
            return [];
          }
        }
        files = await walkFiles(workspace.root, [], parentDir);
      } else {
        return [];
      }
    }
  } else {
    files = await walkFiles(workspace.root);
  }

  const lines: string[] = [];
  for (const abs of files) {
    const rel = relative(workspace.root, abs).replace(/\\/g, '/');
    if (isHarnessRelativePath(rel)) continue;
    if (normalizedPrefix && !rel.startsWith(normalizedPrefix)) continue;
    const info = await lstat(abs).catch(() => undefined);
    if (!info || info.isSymbolicLink() || !info.isFile() || info.size > MAX_GREP_FILE_BYTES) continue;
    let buf: Buffer;
    try {
      const resolved = await workspace.resolveExisting(rel);
      buf = await readFile(resolved);
    } catch {
      continue;
    }
    // Skip binary files (NUL byte in first 4 KiB) before UTF-8 decoding
    const probeLen = Math.min(buf.length, 4096);
    let isBinary = false;
    for (let b = 0; b < probeLen; b++) {
      if (buf[b] === 0) {
        isBinary = true;
        break;
      }
    }
    if (isBinary) continue;
    const text = buf.toString('utf8');
    const fileLines = text.split('\n');
    for (let i = 0; i < fileLines.length; i++) {
      const line = fileLines[i];
      if (line !== undefined && regex.test(line)) {
        lines.push(`${rel}:${i + 1}:${line}`);
        if (lines.length >= 200) return lines;
      }
    }
  }
  return lines;
}

export interface BashResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  signal: NodeJS.Signals | null;
  timeoutMs: number;
  reason?: string;
}

export async function runBash(
  workspace: Workspace,
  command: string,
  timeoutMs = BASH_TIMEOUT_MS,
): Promise<BashResult> {
  if (!command.trim()) throw new Error('COMMAND_REQUIRED');
  return new Promise((resolvePromise, reject) => {
    const child = spawn('bash', ['--noprofile', '--norc', '-c', command], {
      cwd: workspace.root,
      env: scrubEnv(process.env),
    });
    const stdoutDecoder = new TextDecoder('utf-8', { fatal: false });
    const stderrDecoder = new TextDecoder('utf-8', { fatal: false });
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : stdoutDecoder.decode(chunk, { stream: true });
      if (stdout.length < MAX_BASH_BUFFER_BYTES) {
        stdout += text.slice(0, MAX_BASH_BUFFER_BYTES - stdout.length);
      } else {
        stdoutTruncated = true;
      }
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : stderrDecoder.decode(chunk, { stream: true });
      if (stderr.length < MAX_BASH_BUFFER_BYTES) {
        stderr += text.slice(0, MAX_BASH_BUFFER_BYTES - stderr.length);
      } else {
        stderrTruncated = true;
      }
    });
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const tailOut = stdoutDecoder.decode();
      if (tailOut && stdout.length < MAX_BASH_BUFFER_BYTES) {
        stdout += tailOut.slice(0, MAX_BASH_BUFFER_BYTES - stdout.length);
      }
      const tailErr = stderrDecoder.decode();
      if (tailErr && stderr.length < MAX_BASH_BUFFER_BYTES) {
        stderr += tailErr.slice(0, MAX_BASH_BUFFER_BYTES - stderr.length);
      }
      const result: BashResult = {
        stdout: stdoutTruncated ? `${stdout}\n[stdout truncated at ${MAX_BASH_BUFFER_BYTES} bytes]` : stdout,
        stderr: stderrTruncated ? `${stderr}\n[stderr truncated at ${MAX_BASH_BUFFER_BYTES} bytes]` : stderr,
        exitCode: timedOut ? 124 : (code ?? 1),
        timedOut,
        signal: signal ?? null,
        timeoutMs,
      };
      if (timedOut) result.reason = 'BASH_TIMEOUT';
      else if (signal) result.reason = `SIGNAL_${signal}`;
      resolvePromise(result);
    });
  });
}

const PASSING_TEST_COMPACT_CHARS = 2_400;
const PASSING_TEST_COMPACT_LINES = 50;

function looksLikePassingTestOutput(stdout: string): boolean {
  return (
    stdout.includes('TAP version')
    || /\n# tests \d+\n/.test(stdout)
    || /\n# pass \d+\n/.test(stdout)
    || /(?:^|\n)(?:ok \d+ - |PASS |✓ |✔ )/m.test(stdout)
    || /\d+ passed(?:,|\s+in\s+)/i.test(stdout)
  );
}

export async function formatBashObservation(workspace: Workspace, result: BashResult, label: string): Promise<string> {
  const timeoutLine = result.timedOut
    ? `timedOut=true reason=${result.reason ?? 'BASH_TIMEOUT'} timeoutMs=${result.timeoutMs}\n`
    : result.reason
      ? `reason=${result.reason}\n`
      : '';
  let stdout = result.stdout;
  if (
    result.exitCode === 0
    && !result.timedOut
    && (stdout.length > PASSING_TEST_COMPACT_CHARS || stdout.split('\n').length > PASSING_TEST_COMPACT_LINES)
    && looksLikePassingTestOutput(stdout)
  ) {
    const lines = stdout.split('\n');
    if (lines.length > 32) {
      const fullRaw = `${timeoutLine}exit ${result.exitCode}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
      const artifactRel = join('.harness', 'artifacts', `${label}.txt`);
      const { mkdir, writeFile } = await import('node:fs/promises');
      await mkdir(workspace.join('.harness', 'artifacts'), { recursive: true });
      await writeFile(workspace.join(artifactRel), fullRaw, 'utf8');
      const head = lines.slice(0, 6).join('\n');
      const tail = lines.slice(-20).join('\n');
      const omitted = lines.length - 26;
      stdout = `${head}\n... [${omitted} verbose passing test lines compacted; full output at ${artifactRel}] ...\n${tail}`;
    }
  }
  const raw = `${timeoutLine}exit ${result.exitCode}\nstdout:\n${stdout}\nstderr:\n${result.stderr}`;
  return capObservationSync(raw, workspace, label);
}
