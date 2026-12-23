import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Grantbound } from '@grantbound/core';
import { HARNESS_DIR } from './constants.js';
import { userConfigDir } from './user-config.js';

export type SecretScope = 'global' | 'workspace';

export interface SecretMetadata {
  name: string;
  scope: SecretScope;
  /** Capabilities or MCP targets allowed to receive this secret (e.g. "workspace.bash", "workspace.exec", "mcp:github", "*"). */
  allow: string[];
  updatedAt: string;
  /** Non-reversible hint showing only length (never raw secret bytes). */
  hint: string;
}

interface EncryptedSecretRecord {
  name: string;
  allow: string[];
  updatedAt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

interface SecretVaultFile {
  version: 1;
  secrets: Record<string, EncryptedSecretRecord>;
}

const VALID_ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

export const BLOCKED_VAR_NAMES = new Set<string>([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_EXTRA_CA_CERTS',
  'BASH_ENV',
  'ENV',
  'IFS',
  'PATH',
  'SHELLOPTS',
  'PS4',
  'ZDOTDIR',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'PYTHONUSERBASE',
  'PYTHONHOME',
  'PERL5OPT',
  'RUBYOPT',
  'GIT_SSH_COMMAND',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GRANTBOUND_MASTER_KEY',
  'GRANTBOUND_SERVER_TOKEN',
]);

export function assertValidVarName(name: string): string {
  const trimmed = name.trim();
  if (!VALID_ENV_NAME.test(trimmed)) {
    throw new Error(`INVALID_NAME:${trimmed} (use uppercase letters, digits, underscores, e.g. GITHUB_TOKEN)`);
  }
  return trimmed;
}

export function assertSafeVarName(name: string): string {
  const valid = assertValidVarName(name);
  if (BLOCKED_VAR_NAMES.has(valid) || valid.startsWith('BASH_FUNC_')) {
    throw new Error(`BLOCKED_VAR_NAME:${valid} (loader, interpreter, and internal security variables are forbidden)`);
  }
  return valid;
}

function workspaceHash(workspaceRoot: string): string {
  return createHash('sha256').update(resolve(workspaceRoot)).digest('hex').slice(0, 16);
}

/** Secrets are ALWAYS stored under userConfigDir (~/.config/grantbound/), NEVER inside the git workspace. */
export function secretVaultPath(scope: SecretScope, workspaceRoot?: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = userConfigDir(env);
  if (scope === 'workspace' && workspaceRoot) {
    return join(base, 'workspaces', workspaceHash(workspaceRoot), 'secrets.enc.json');
  }
  return join(base, 'secrets.enc.json');
}

export function varStorePath(scope: SecretScope, workspaceRoot?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (scope === 'workspace' && workspaceRoot) {
    return join(resolve(workspaceRoot), HARNESS_DIR, 'vars.json');
  }
  return join(userConfigDir(env), 'vars.json');
}

function masterKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(userConfigDir(env), 'master.key');
}

function decodeMasterKey(raw: string): Buffer {
  const clean = raw.trim();
  if (/^[0-9a-f]{64}$/i.test(clean)) return Buffer.from(clean, 'hex');
  return createHash('sha256').update(clean).digest();
}

function loadMasterKeySync(env: NodeJS.ProcessEnv = process.env): Buffer | undefined {
  if (env.GRANTBOUND_MASTER_KEY) return decodeMasterKey(env.GRANTBOUND_MASTER_KEY);
  const path = masterKeyPath(env);
  if (!existsSync(path)) return undefined;
  try {
    return decodeMasterKey(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

async function ensureMasterKey(env: NodeJS.ProcessEnv = process.env): Promise<Buffer> {
  if (env.GRANTBOUND_MASTER_KEY) return decodeMasterKey(env.GRANTBOUND_MASTER_KEY);
  const path = masterKeyPath(env);
  if (existsSync(path)) {
    return decodeMasterKey(await readFile(path, 'utf8'));
  }
  const key = randomBytes(32);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(path, `${key.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { await chmod(path, 0o600); } catch { /* ignore */ }
    return key;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      return decodeMasterKey(await readFile(path, 'utf8'));
    }
    throw err;
  }
}

function encryptSecret(key: Buffer, plaintext: string): { iv: string; tag: string; ciphertext: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: enc.toString('base64'),
  };
}

function decryptSecret(key: Buffer, rec: EncryptedSecretRecord): string {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(rec.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(rec.tag, 'base64'));
  const dec = Buffer.concat([decipher.update(Buffer.from(rec.ciphertext, 'base64')), decipher.final()]);
  return dec.toString('utf8');
}

function readVaultSync(path: string, options: { strict?: boolean } = {}): SecretVaultFile {
  if (!existsSync(path)) return { version: 1, secrets: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as SecretVaultFile;
    if (parsed && parsed.version === 1 && parsed.secrets && typeof parsed.secrets === 'object') {
      return parsed;
    }
    if (options.strict) {
      throw new Error(`CORRUPT_SECRET_VAULT:${path}`);
    }
  } catch (err) {
    if (options.strict) {
      throw err instanceof Error && err.message.startsWith('CORRUPT_SECRET_VAULT:')
        ? err
        : new Error(`CORRUPT_SECRET_VAULT:${path}`);
    }
  }
  return { version: 1, secrets: {} };
}

async function atomicWriteFile(path: string, content: string, mode?: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true, ...(mode !== undefined ? { mode: 0o700 } : {}) });
  const tmpPath = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined) {
      try { await chmod(tmpPath, mode); } catch { /* ignore */ }
    }
    await rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function writeVault(path: string, vault: SecretVaultFile): Promise<void> {
  await atomicWriteFile(path, `${JSON.stringify(vault, null, 2)}\n`, 0o600);
}

function readVarsSync(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== 'string') continue;
      if (!VALID_ENV_NAME.test(k) || BLOCKED_VAR_NAMES.has(k)) continue;
      out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

async function writeVars(path: string, vars: Record<string, string>): Promise<void> {
  await atomicWriteFile(path, `${JSON.stringify(vars, null, 2)}\n`);
}

function secretAllowsTarget(allow: string[], target: string): boolean {
  if (allow.includes('*')) return true;
  if (allow.includes(target)) return true;
  for (const pat of allow) {
    if (pat.endsWith(':*') && target.startsWith(pat.slice(0, -1))) return true;
    if (pat.endsWith('.*') && target.startsWith(pat.slice(0, -1))) return true;
  }
  return false;
}

const DEDICATED_PROVIDER_SECRET_NAMES = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
]);

export function isDedicatedProviderSecretName(name: string): boolean {
  return DEDICATED_PROVIDER_SECRET_NAMES.has(name) || name.startsWith('MODEL_API_KEY_') || name.startsWith('MODEL_KEY_');
}

const BUILTIN_SECRET_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'PRIVATE_KEY', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { label: 'ANTHROPIC_KEY', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { label: 'OPENAI_KEY', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/g },
  { label: 'GITHUB_TOKEN', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { label: 'GITHUB_PAT', regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { label: 'AWS_ACCESS_KEY', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { label: 'SLACK_TOKEN', regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { label: 'GOOGLE_KEY', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
];

export function redactSecretPatterns(text: string): string {
  if (!text) return text;
  let output = text;
  for (const { label, regex } of BUILTIN_SECRET_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(output)) {
      regex.lastIndex = 0;
      output = output.replace(regex, `[REDACTED:PATTERN:${label}]`);
    }
  }
  return output;
}

function applyRedactionEntries(text: string, entries: Array<{ name: string; value: string }>): string {
  if (!text) return text;
  let output = text;
  for (const { name, value } of entries) {
    if (output.includes(value)) {
      output = output.split(value).join(`[REDACTED:SECRET:${name}]`);
    }
  }
  return redactSecretPatterns(output);
}

export class SecretManager {
  private redactionCache?: {
    signature: string;
    entries: Array<{ name: string; value: string }>;
    maxLen: number;
  };
  private registeredCup?: Grantbound;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly workspaceRoot?: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn);
    this.writeQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  private invalidateRedactionCache(): void {
    this.redactionCache = undefined;
  }

  private vaultCacheSignature(): string {
    const scopes: SecretScope[] = this.workspaceRoot ? ['workspace', 'global'] : ['global'];
    const keySig = this.env.GRANTBOUND_MASTER_KEY
      ? `env:${createHash('sha256').update(this.env.GRANTBOUND_MASTER_KEY).digest('hex').slice(0, 12)}`
      : (() => {
          const kp = masterKeyPath(this.env);
          try {
            const st = statSync(kp);
            return `key:${st.mtimeMs}:${st.size}`;
          } catch {
            return 'key:missing';
          }
        })();
    return [
      keySig,
      ...scopes.map(scope => {
        const p = secretVaultPath(scope, this.workspaceRoot, this.env);
        try {
          const st = statSync(p);
          return `${p}:${st.mtimeMs}:${st.size}`;
        } catch {
          return `${p}:missing`;
        }
      }),
    ].join('|');
  }

  async setSecret(
    name: string,
    value: string,
    options: { scope?: SecretScope; allow?: string[] } = {},
  ): Promise<SecretMetadata> {
    return this.enqueueWrite(async () => {
      const validName = assertSafeVarName(name);
      const scope: SecretScope = options.scope ?? (this.workspaceRoot ? 'workspace' : 'global');
      const path = secretVaultPath(scope, this.workspaceRoot, this.env);
      const key = await ensureMasterKey(this.env);
      const vault = readVaultSync(path, { strict: true });
      const prevAllow = vault.secrets[validName]?.allow ?? [];
      const allow = options.allow ?? prevAllow;
      const encrypted = encryptSecret(key, value);
      const updatedAt = new Date().toISOString();
      vault.secrets[validName] = {
        name: validName,
        allow,
        updatedAt,
        ...encrypted,
      };
      await writeVault(path, vault);
      this.invalidateRedactionCache();
      if (this.registeredCup) {
        this.registerSecretResources(this.registeredCup);
      }
      return {
        name: validName,
        scope,
        allow,
        updatedAt,
        hint: `encrypted (${value.length} chars)`,
      };
    });
  }

  async updateSecretTargets(
    name: string,
    allow: string[],
    scope: SecretScope = this.workspaceRoot ? 'workspace' : 'global',
  ): Promise<SecretMetadata | null> {
    return this.enqueueWrite(async () => {
      const validName = assertSafeVarName(name);
      const path = secretVaultPath(scope, this.workspaceRoot, this.env);
      const vault = readVaultSync(path, { strict: true });
      const existing = vault.secrets[validName];
      if (!existing) return null;
      const cleanAllow = allow.map(s => s.trim()).filter(Boolean);
      const updatedAt = new Date().toISOString();
      vault.secrets[validName] = {
        ...existing,
        allow: cleanAllow,
        updatedAt,
      };
      await writeVault(path, vault);
      this.invalidateRedactionCache();
      if (this.registeredCup) {
        this.registerSecretResources(this.registeredCup);
      }
      return {
        name: validName,
        scope,
        allow: cleanAllow,
        updatedAt,
        hint: 'encrypted (AES-256-GCM)',
      };
    });
  }

  async deleteSecret(name: string, scope: SecretScope = this.workspaceRoot ? 'workspace' : 'global'): Promise<boolean> {
    return this.enqueueWrite(async () => {
      const validName = assertValidVarName(name);
      const path = secretVaultPath(scope, this.workspaceRoot, this.env);
      const vault = readVaultSync(path, { strict: true });
      if (!(validName in vault.secrets)) return false;
      delete vault.secrets[validName];
      await writeVault(path, vault);
      this.invalidateRedactionCache();
      if (this.registeredCup && !this.listSecrets().some(s => s.name === validName)) {
        this.registeredCup.unregister(`secret:${validName}`);
      }
      return true;
    });
  }

  listSecrets(): SecretMetadata[] {
    const merged = new Map<string, SecretMetadata>();
    const addFrom = (scope: SecretScope) => {
      const vault = readVaultSync(secretVaultPath(scope, this.workspaceRoot, this.env));
      for (const rec of Object.values(vault.secrets)) {
        merged.set(rec.name, {
          name: rec.name,
          scope,
          allow: rec.allow ?? [],
          updatedAt: rec.updatedAt,
          hint: 'encrypted (AES-256-GCM)',
        });
      }
    };
    addFrom('global');
    if (this.workspaceRoot) addFrom('workspace');
    return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Resolve a secret value ONLY if its allow-list permits `target`.
   * For `internal:provider`, allows secrets explicitly targeting `internal:provider` / `provider:*`,
   * OR dedicated LLM key secrets (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `MODEL_KEY_*`) whose `allow` list is empty.
   * Non-provider secrets (e.g. `AWS_SECRET_ACCESS_KEY`, `DATABASE_URL`) or secrets scoped to other targets are NEVER returned.
   */
  getSecretForTarget(name: string, target: string): string | undefined {
    const key = loadMasterKeySync(this.env);
    if (!key) return undefined;
    const scopes: SecretScope[] = this.workspaceRoot ? ['workspace', 'global'] : ['global'];
    for (const scope of scopes) {
      const vault = readVaultSync(secretVaultPath(scope, this.workspaceRoot, this.env));
      const rec = vault.secrets[name];
      if (!rec) continue;
      const allow = rec.allow ?? [];
      if (target === 'internal:provider') {
        const permitted =
          secretAllowsTarget(allow, 'internal:provider')
          || secretAllowsTarget(allow, 'provider:*')
          || (allow.length === 0 && isDedicatedProviderSecretName(rec.name));
        if (!permitted) return undefined;
      } else if (!secretAllowsTarget(allow, target)) {
        return undefined;
      }
      try {
        return decryptSecret(key, rec);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  /**
   * Resolve a secret for a specific normalized provider origin (e.g. `https://api.openai.com`).
   * Permits dedicated provider keys only for trusted/matching origins unless explicitly allowlisted for `provider:<origin>`.
   */
  getSecretForProviderOrigin(
    name: string,
    origin: string,
    options: { allowDedicatedDefault?: boolean } = {},
  ): string | undefined {
    const key = loadMasterKeySync(this.env);
    if (!key) return undefined;
    const normalizedOrigin = origin.replace(/\/+$/, '');
    const providerTarget = `provider:${normalizedOrigin}`;
    const scopes: SecretScope[] = this.workspaceRoot ? ['workspace', 'global'] : ['global'];
    for (const scope of scopes) {
      const vault = readVaultSync(secretVaultPath(scope, this.workspaceRoot, this.env));
      const rec = vault.secrets[name];
      if (!rec) continue;
      const allow = rec.allow ?? [];
      const permitted =
        secretAllowsTarget(allow, providerTarget)
        || (options.allowDedicatedDefault && (
          secretAllowsTarget(allow, 'internal:provider')
          || secretAllowsTarget(allow, 'provider:*')
          || (allow.length === 0 && isDedicatedProviderSecretName(rec.name))
        ));
      if (!permitted) return undefined;
      try {
        return decryptSecret(key, rec);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  /** Return all decrypted secret values mapped by name for a specific target (e.g. "workspace.bash"). */
  resolveSecretsForTarget(target: string): Record<string, string> {
    const key = loadMasterKeySync(this.env);
    if (!key) return {};
    const out: Record<string, string> = {};
    const scopes: SecretScope[] = this.workspaceRoot ? ['global', 'workspace'] : ['global'];
    for (const scope of scopes) {
      const vault = readVaultSync(secretVaultPath(scope, this.workspaceRoot, this.env));
      for (const rec of Object.values(vault.secrets)) {
        if (BLOCKED_VAR_NAMES.has(rec.name) || rec.name.startsWith('BASH_FUNC_')) continue;
        if (!secretAllowsTarget(rec.allow ?? [], target)) continue;
        try {
          out[rec.name] = decryptSecret(key, rec);
        } catch { /* skip unreadable */ }
      }
    }
    return out;
  }

  /** Return all distinct decrypted secret values across both scopes solely for output redaction (never exposed to LLM). */
  allSecretValuesForRedaction(): Array<{ name: string; value: string }> {
    const signature = this.vaultCacheSignature();
    if (this.redactionCache && this.redactionCache.signature === signature) {
      return this.redactionCache.entries;
    }
    const key = loadMasterKeySync(this.env);
    if (!key) {
      this.redactionCache = { signature, entries: [], maxLen: 0 };
      return [];
    }
    const seenValues = new Set<string>();
    const out: Array<{ name: string; value: string }> = [];
    const scopes: SecretScope[] = this.workspaceRoot ? ['workspace', 'global'] : ['global'];
    for (const scope of scopes) {
      const vault = readVaultSync(secretVaultPath(scope, this.workspaceRoot, this.env));
      for (const rec of Object.values(vault.secrets)) {
        try {
          const val = decryptSecret(key, rec);
          if (val.length >= 6 && !seenValues.has(val)) {
            seenValues.add(val);
            out.push({ name: rec.name, value: val });
          }
        } catch { /* skip */ }
      }
    }
    // Redact longest secrets first so overlapping substrings cannot leak
    out.sort((a, b) => b.value.length - a.value.length);
    const maxLen = out[0]?.value.length ?? 0;
    this.redactionCache = { signature, entries: out, maxLen };
    return out;
  }

  /** Maximum length of any stored secret (used for streaming redaction overlap buffering). */
  maxSecretLength(): number {
    this.allSecretValuesForRedaction();
    return Math.max(this.redactionCache?.maxLen ?? 0, 128);
  }

  /** Dynamic streaming redactor (always reflects updated vault secrets and built-in credential patterns). */
  createRedactor(): { redact: (text: string) => string; maxLen: number } {
    this.allSecretValuesForRedaction();
    const maxLen = Math.max(this.redactionCache?.maxLen ?? 0, 128);
    return {
      redact: (text: string) => this.redactText(text),
      maxLen,
    };
  }

  /** Scrub any stored secret value and built-in high-confidence credential patterns out of observations/logs. */
  redactText(text: string): string {
    if (!text) return text;
    return applyRedactionEntries(text, this.allSecretValuesForRedaction());
  }

  // ---- Plain (non-secret) variables ----

  async setVar(name: string, value: string, scope: SecretScope = this.workspaceRoot ? 'workspace' : 'global'): Promise<void> {
    return this.enqueueWrite(async () => {
      const validName = assertSafeVarName(name);
      const path = varStorePath(scope, this.workspaceRoot, this.env);
      const vars = readVarsSync(path);
      vars[validName] = value;
      await writeVars(path, vars);
    });
  }

  async deleteVar(name: string, scope: SecretScope = this.workspaceRoot ? 'workspace' : 'global'): Promise<boolean> {
    return this.enqueueWrite(async () => {
      const validName = assertValidVarName(name);
      const path = varStorePath(scope, this.workspaceRoot, this.env);
      const vars = readVarsSync(path);
      if (!(validName in vars)) return false;
      delete vars[validName];
      await writeVars(path, vars);
      return true;
    });
  }

  listVars(): Array<{ name: string; value: string; scope: SecretScope }> {
    const merged = new Map<string, { name: string; value: string; scope: SecretScope }>();
    for (const [name, value] of Object.entries(readVarsSync(varStorePath('global', this.workspaceRoot, this.env)))) {
      merged.set(name, { name, value, scope: 'global' });
    }
    if (this.workspaceRoot) {
      for (const [name, value] of Object.entries(readVarsSync(varStorePath('workspace', this.workspaceRoot, this.env)))) {
        merged.set(name, { name, value, scope: 'workspace' });
      }
    }
    return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  resolveVars(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const entry of this.listVars()) out[entry.name] = entry.value;
    return out;
  }

  /**
   * Interpolate `${secret:NAME}` and `${var:NAME}` placeholders in config strings (e.g. `.harness/mcp.json` headers).
   * Throws `SECRET_NOT_AUTHORIZED` if a `${secret:NAME}` placeholder is referenced without allowing `target`.
   */
  interpolate(template: string, target: string): string {
    const vars = this.resolveVars();
    return template.replace(/\$\{(secret|var):([A-Z_][A-Z0-9_]*)\}/g, (_match, kind: string, name: string) => {
      if (kind === 'var') {
        return vars[name] ?? '';
      }
      const val = this.getSecretForTarget(name, target);
      if (val === undefined) {
        throw new Error(`SECRET_NOT_AUTHORIZED:${name} for target ${target}`);
      }
      return val;
    });
  }

  /** Parse a dotenv (.env) string into key-value pairs. */
  static parseDotenv(raw: string): Array<{ name: string; value: string }> {
    const entries: Array<{ name: string; value: string }> = [];
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
      const eq = cleaned.indexOf('=');
      if (eq <= 0) continue;
      const name = cleaned.slice(0, eq).trim();
      let value = cleaned.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (VALID_ENV_NAME.test(name)) {
        entries.push({ name, value });
      }
    }
    return entries;
  }

  /** Register stored secrets as restricted Grantbound resources (metadata only, unreadable by agents). */
  registerSecretResources(grantbound: Grantbound): void {
    this.registeredCup = grantbound;
    for (const meta of this.listSecrets()) {
      grantbound.register({
        id: `secret:${meta.name}`,
        type: 'data',
        version: '1.0',
        sensitivity: 'restricted',
        description: `Encrypted secret (${meta.scope}; allowed targets: ${meta.allow.join(', ') || 'none'})`,
        provenanceTags: ['secret_value'],
        schema: { type: 'object' },
        metadata: { scope: meta.scope, allow: meta.allow, updatedAt: meta.updatedAt },
      });
    }
  }
}
