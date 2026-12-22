import { spawn } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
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

export async function walkFiles(root: string, acc: string[] = [], dir = root): Promise<string[]> {
  let entries: string[] = [];
  try {
    entries = await readdir(dir);
  } catch {
    return acc;
  }
  for (const name of entries) {
    if (SKIP_DIR.has(name)) continue;
    const abs = join(dir, name);
    let info;
    try {
      info = await lstat(abs);
    } catch {
      continue;
    }
    // Skip symbolic links to prevent broken-link crashes, infinite cycles, and jail escapes
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) await walkFiles(root, acc, abs);
    else if (info.isFile()) acc.push(abs);
  }
  return acc;
}

export async function globWorkspace(workspace: Workspace, pattern: string): Promise<string[]> {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`GLOB_PATTERN_TOO_LONG: max ${MAX_PATTERN_LENGTH} chars`);
  }
  const matches = compileGlobMatcher(pattern);
  const files = await walkFiles(workspace.root);
  const hits: string[] = [];
  for (const abs of files) {
    const rel = relative(workspace.root, abs).replace(/\\/g, '/');
    if (matches(rel)) {
      hits.push(rel);
      if (hits.length >= 200) break;
    }
  }
  return hits;
}

function isSafeGrepRegex(pattern: string): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) return false;
  // Reject backreferences, nested quantifiers, and huge repetition bounds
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
  let inClass = false;
  let prevQuant = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') { i++; prevQuant = false; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; prevQuant = false; continue; }
    if (ch === '(') { depth++; groupHasQuantifier.push(false); prevQuant = false; continue; }
    if (ch === ')') {
      const hadInnerQuant = groupHasQuantifier.pop() ?? false;
      depth = Math.max(0, depth - 1);
      const next = pattern[i + 1];
      if (hadInnerQuant && (next === '*' || next === '+' || next === '{')) return false;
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
  if (normalizedPrefix && (normalizedPrefix === '.harness' || normalizedPrefix.startsWith('.harness/'))) {
    throw new Error('HARNESS_INTERNAL_PATH_DENIED: cannot grep inside .harness/');
  }
  let files: string[];
  if (normalizedPrefix) {
    // Fast path: if pathPrefix resolves to a specific directory or file inside workspace, walk only that subtree
    let prefixAbs: string | undefined;
    try {
      prefixAbs = workspace.resolvePath(normalizedPrefix);
    } catch {
      prefixAbs = undefined;
    }
    if (prefixAbs) {
      const relPrefix = relative(workspace.root, prefixAbs).replace(/\\/g, '/');
      if (relPrefix === '.harness' || relPrefix.startsWith('.harness/')) {
        throw new Error('HARNESS_INTERNAL_PATH_DENIED: cannot grep inside .harness/');
      }
      const info = await lstat(prefixAbs).catch(() => undefined);
      if (info && !info.isSymbolicLink() && info.isFile()) {
        files = [prefixAbs];
      } else if (info && !info.isSymbolicLink() && info.isDirectory()) {
        files = await walkFiles(workspace.root, [], prefixAbs);
      } else {
        files = await walkFiles(workspace.root);
      }
    } else {
      files = await walkFiles(workspace.root);
    }
  } else {
    files = await walkFiles(workspace.root);
  }

  const lines: string[] = [];
  for (const abs of files) {
    const rel = relative(workspace.root, abs).replace(/\\/g, '/');
    if (rel === '.harness' || rel.startsWith('.harness/')) continue;
    if (normalizedPrefix && !rel.startsWith(normalizedPrefix)) continue;
    const info = await lstat(abs).catch(() => undefined);
    if (!info || info.size > MAX_GREP_FILE_BYTES) continue;
    let text: string;
    try {
      text = await workspace.readText(rel);
    } catch {
      continue;
    }
    // Skip binary files (NUL byte in first 4 KiB)
    if (text.slice(0, 4096).includes('\0')) continue;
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
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const result: BashResult = {
        stdout,
        stderr,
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
