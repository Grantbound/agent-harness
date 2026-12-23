import { constants as fsConstants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { userConfigDir } from './user-config.js';

function canonicalSync(p: string): string {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

function isInsideOrEqual(candidate: string, base: string): boolean {
  const normCandidate = CASE_INSENSITIVE_FS ? candidate.toLowerCase() : candidate;
  const normBase = CASE_INSENSITIVE_FS ? base.toLowerCase() : base;
  const rel = relative(normBase, normCandidate);
  return rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..');
}

const sensitiveDirsCache = new Map<string, string[]>();

/** Sensitive host directories that agent workspace operations must never read or write. */
export function getSensitiveHostDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir();
  const cfgDir = userConfigDir(env);
  const cacheKey = `${home}\0${cfgDir}`;
  const cached = sensitiveDirsCache.get(cacheKey);
  if (cached) return cached;

  const dirs = [
    cfgDir,
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.gnupg'),
    join(home, '.kube'),
    join(home, '.docker'),
    join(home, '.npmrc'),
    join(home, '.netrc'),
    join(home, '.git-credentials'),
    join(home, '.pgpass'),
    join(home, '.my.cnf'),
    join(home, '.vault-token'),
    join(home, '.bash_history'),
    join(home, '.zsh_history'),
    join(home, '.config', 'gh'),
    join(home, '.config', 'gcloud'),
    join(home, '.config', 'op'),
    join(home, '.config', 'stripe'),
    join(home, '.config', 'vercel'),
    join(home, '.azure'),
    join(home, '.pypirc'),
    join(home, '.claude'),
    join(home, '.codex'),
    join(home, 'Library', 'Keychains'),
  ];
  const out = new Set<string>();
  for (const d of dirs) {
    out.add(resolve(d));
    out.add(canonicalSync(d));
  }
  const result = [...out];
  if (sensitiveDirsCache.size > 32) sensitiveDirsCache.clear();
  sensitiveDirsCache.set(cacheKey, result);
  return result;
}

export function isSensitiveHostPath(absPath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const resolved = resolve(absPath);
  const sensitiveDirs = getSensitiveHostDirs(env);
  for (const dir of sensitiveDirs) {
    if (isInsideOrEqual(resolved, dir)) {
      return true;
    }
  }
  const canon = canonicalSync(resolved);
  if (canon !== resolved) {
    for (const dir of sensitiveDirs) {
      if (isInsideOrEqual(canon, dir)) {
        return true;
      }
    }
  }
  return false;
}

export class Workspace {
  readonly root: string;
  private cachedCanonicalRoot?: string;
  private cachedCanonicalRootSync?: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  async ensureRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    this.cachedCanonicalRoot = undefined;
    this.cachedCanonicalRootSync = undefined;
  }

  resolvePath(input: string): string {
    if (!input || input.trim() === '') throw new Error('PATH_REQUIRED');
    const abs = resolve(this.root, input);
    this.assertInside(abs);
    if (isSensitiveHostPath(abs)) {
      throw new Error('PATH_SENSITIVE_HOST_DENIED');
    }
    return abs;
  }

  assertInside(abs: string, baseRoot = this.root): void {
    if (isInsideOrEqual(abs, baseRoot)) return;
    if (baseRoot === this.root) {
      const canonRoot = this.cachedCanonicalRootSync ?? (this.cachedCanonicalRootSync = canonicalSync(this.root));
      if (canonRoot !== this.root && isInsideOrEqual(abs, canonRoot)) return;
    }
    throw new Error('PATH_OUTSIDE_WORKSPACE');
  }

  async getCanonicalRoot(): Promise<string> {
    if (this.cachedCanonicalRoot) return this.cachedCanonicalRoot;
    try {
      const resolved = await realpath(this.root);
      this.cachedCanonicalRoot = resolved;
      this.cachedCanonicalRootSync = resolved;
      return resolved;
    } catch {
      return this.root;
    }
  }

  async resolveExisting(input: string): Promise<string> {
    const abs = this.resolvePath(input);
    const rootReal = await this.getCanonicalRoot();
    const real = await realpath(abs);
    this.assertInside(real, rootReal);
    if (isSensitiveHostPath(real)) {
      throw new Error('PATH_SENSITIVE_HOST_DENIED');
    }
    return real;
  }

  /** Verify every existing ancestor of `abs` and `abs` itself (if symlink) stay inside canonical workspace root. */
  private async assertWriteTargetInside(abs: string): Promise<void> {
    const rootReal = await this.getCanonicalRoot();
    // Walk up until we find an existing ancestor and verify its realpath is inside rootReal
    let probe = dirname(abs);
    while (true) {
      try {
        const realParent = await realpath(probe);
        this.assertInside(realParent, rootReal);
        if (isSensitiveHostPath(realParent)) {
          throw new Error('PATH_SENSITIVE_HOST_DENIED');
        }
        break;
      } catch (err) {
        if (err instanceof Error && (err.message === 'PATH_OUTSIDE_WORKSPACE' || err.message === 'PATH_SENSITIVE_HOST_DENIED')) {
          throw err;
        }
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT') {
          throw err;
        }
        const parent = dirname(probe);
        if (parent === probe) throw new Error('PATH_OUTSIDE_WORKSPACE');
        probe = parent;
      }
    }
    // Check if the target itself already exists as a symlink
    try {
      const linkInfo = await lstat(abs);
      if (linkInfo.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = await realpath(abs);
        } catch {
          // Broken symlink: do not allow writing through an unresolved symlink
          throw new Error('PATH_OUTSIDE_WORKSPACE');
        }
        this.assertInside(targetReal, rootReal);
        if (isSensitiveHostPath(targetReal)) {
          throw new Error('PATH_SENSITIVE_HOST_DENIED');
        }
      }
    } catch (err) {
      if (err instanceof Error && (err.message === 'PATH_OUTSIDE_WORKSPACE' || err.message === 'PATH_SENSITIVE_HOST_DENIED')) {
        throw err;
      }
      // ENOENT is normal when creating a new file
    }
  }

  async readText(input: string): Promise<string> {
    const abs = await this.resolveExisting(input);
    const info = await stat(abs);
    if (!info.isFile()) throw new Error('NOT_A_FILE');
    return readFile(abs, 'utf8');
  }

  async writeText(input: string, content: string): Promise<{ path: string; bytes: number }> {
    const abs = this.resolvePath(input);
    await this.assertWriteTargetInside(abs);
    await mkdir(dirname(abs), { recursive: true });
    // Re-verify parent realpath after mkdir and open leaf with O_NOFOLLOW to prevent symlink TOCTOU
    const rootReal = await this.getCanonicalRoot();
    const realParent = await realpath(dirname(abs));
    this.assertInside(realParent, rootReal);
    if (isSensitiveHostPath(realParent)) {
      throw new Error('PATH_SENSITIVE_HOST_DENIED');
    }
    const targetInRealParent = join(realParent, basename(abs));
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
    const fh = await open(targetInRealParent, flags, 0o644);
    try {
      await fh.writeFile(content, 'utf8');
    } finally {
      await fh.close();
    }
    return { path: relative(this.root, abs) || '.', bytes: Buffer.byteLength(content) };
  }

  async editText(
    input: string,
    oldString: string,
    newString: string,
  ): Promise<{ path: string; replacements: number; content: string }> {
    if (oldString === '') throw new Error('OLD_STRING_REQUIRED');
    const current = await this.readText(input);
    const parts = current.split(oldString);
    const replacements = parts.length - 1;
    if (replacements === 0) throw new Error('OLD_STRING_NOT_FOUND');
    if (replacements > 1) throw new Error(`OLD_STRING_NOT_UNIQUE:${replacements}`);
    const next = parts.join(newString);
    await this.writeText(input, next);
    return { path: input, replacements, content: next };
  }

  async editTextBatch(
    input: string,
    edits: Array<{ oldString: string; newString: string }>,
  ): Promise<{ path: string; replacements: number; content: string }> {
    if (!Array.isArray(edits) || edits.length === 0) throw new Error('EDITS_REQUIRED');
    let next = await this.readText(input);
    let totalReplacements = 0;
    for (let idx = 0; idx < edits.length; idx++) {
      const { oldString, newString } = edits[idx]!;
      if (oldString === '') throw new Error(`OLD_STRING_REQUIRED:${idx}`);
      const parts = next.split(oldString);
      const count = parts.length - 1;
      if (count === 0) throw new Error(`OLD_STRING_NOT_FOUND:${idx}`);
      if (count > 1) throw new Error(`OLD_STRING_NOT_UNIQUE:${count}:${idx}`);
      next = parts.join(newString);
      totalReplacements += count;
    }
    await this.writeText(input, next);
    return { path: input, replacements: totalReplacements, content: next };
  }

  rel(abs: string): string {
    const rel = relative(this.root, abs);
    return rel === '' ? '.' : rel;
  }

  join(...parts: string[]): string {
    return join(this.root, ...parts);
  }
}
