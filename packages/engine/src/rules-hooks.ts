import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { defineCapability, isSafeRegexPattern, type Capability, type Grantbound } from '@grantbound/core';
import { HARNESS_DIR, SKILLS_DIR, SKILL_INDEX_DESC_CAP } from './constants.js';
import { buildBwrapArgs, buildSeatbeltProfile, detectOsSandbox, scrubEnv } from './sandbox.js';
import { redactSecretPatterns } from './secrets.js';
import { userConfigDir } from './user-config.js';
import { validatePublicWebUrl } from './web-tools.js';
import { isSensitiveHostPath } from './workspace.js';

// ---------------------------------------------------------------------------
// 1. Declarative Hooks (.harness/hooks.json)
// ---------------------------------------------------------------------------

export type DeclarativeHookEvent =
  | 'sessionStart'
  | 'preTool'
  | 'postTool'
  | 'postEdit'
  | 'preCompact'
  | 'onStop';

export const DECLARATIVE_HOOK_EVENTS: readonly DeclarativeHookEvent[] = [
  'sessionStart',
  'preTool',
  'postTool',
  'postEdit',
  'preCompact',
  'onStop',
] as const;

export interface DeclarativeHookEntry {
  id: string;
  matcher?: string;
  command?: string;
  url?: string;
  timeoutMs?: number;
  enabled?: boolean;
}

export interface DeclarativeHooksConfig {
  hooks: Partial<Record<DeclarativeHookEvent, DeclarativeHookEntry[]>>;
}

export interface HookExecutionResult {
  id: string;
  event: DeclarativeHookEvent;
  kind: 'command' | 'url';
  passed: boolean;
  blocked: boolean;
  exitCode?: number;
  statusCode?: number;
  stdout: string;
  stderr: string;
  reason?: string;
  timedOut?: boolean;
  skipped?: boolean;
}

export interface RunHookEventOptions {
  config?: DeclarativeHooksConfig;
  timeoutMs?: number;
  redact?: (text: string) => string;
  /** Allow outbound HTTP POST for `url` hooks (disabled by default for safety). */
  allowWebhook?: boolean;
  fetchImpl?: typeof fetch;
}

export interface RunHookEventResult {
  event: DeclarativeHookEvent;
  passed: boolean;
  blocked: boolean;
  reason?: string;
  results: HookExecutionResult[];
  output: string;
}

const HOOKS_FILE_NAME = 'hooks.json';
const RULES_DIR_NAME = 'rules';
const RESOURCE_SUBDIRS = ['scripts', 'references', 'assets'] as const;
const MAX_HOOK_OUTPUT_BYTES = 128 * 1024;
const MAX_SKILL_RESOURCE_BYTES = 1024 * 1024; // 1 MiB

function normalizeHookEntry(raw: unknown, index: number): DeclarativeHookEntry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `hook-${index + 1}`;
  const matcher = typeof rec.matcher === 'string' && rec.matcher.trim() ? rec.matcher.trim() : undefined;
  const command = typeof rec.command === 'string' && rec.command.trim() ? rec.command.trim() : undefined;
  const url = typeof rec.url === 'string' && rec.url.trim() ? rec.url.trim() : undefined;
  const timeoutMs =
    typeof rec.timeoutMs === 'number' && Number.isFinite(rec.timeoutMs) && rec.timeoutMs > 0
      ? Math.min(300_000, Math.floor(rec.timeoutMs))
      : undefined;
  const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : true;
  if (!command && !url) return undefined;
  return {
    id,
    ...(matcher ? { matcher } : {}),
    ...(command ? { command } : {}),
    ...(url ? { url } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    enabled,
  };
}

export function hooksConfigPath(root: string): string {
  return join(resolve(root), HARNESS_DIR, HOOKS_FILE_NAME);
}

export async function loadHooksConfig(root: string): Promise<DeclarativeHooksConfig> {
  const path = hooksConfigPath(root);
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { hooks: {} };
    }
    const rec = parsed as Record<string, unknown>;
    const rawHooks = rec.hooks;
    if (!rawHooks || typeof rawHooks !== 'object' || Array.isArray(rawHooks)) {
      return { hooks: {} };
    }
    const hooksObj = rawHooks as Record<string, unknown>;
    const hooks: Partial<Record<DeclarativeHookEvent, DeclarativeHookEntry[]>> = {};
    for (const event of DECLARATIVE_HOOK_EVENTS) {
      const list = hooksObj[event];
      if (!Array.isArray(list)) continue;
      const normalized: DeclarativeHookEntry[] = [];
      for (let i = 0; i < list.length; i++) {
        const entry = normalizeHookEntry(list[i], i);
        if (entry) normalized.push(entry);
      }
      if (normalized.length > 0) hooks[event] = normalized;
    }
    return { hooks };
  } catch {
    return { hooks: {} };
  }
}

export async function saveHooksConfig(root: string, config: DeclarativeHooksConfig): Promise<string> {
  const path = hooksConfigPath(root);
  const sanitizedHooks: Partial<Record<DeclarativeHookEvent, DeclarativeHookEntry[]>> = {};
  const rawHooks = config?.hooks ?? {};
  for (const event of DECLARATIVE_HOOK_EVENTS) {
    const list = rawHooks[event];
    if (!Array.isArray(list)) continue;
    const normalized: DeclarativeHookEntry[] = [];
    for (let i = 0; i < list.length; i++) {
      const entry = normalizeHookEntry(list[i], i);
      if (entry) normalized.push(entry);
    }
    if (normalized.length > 0) sanitizedHooks[event] = normalized;
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ hooks: sanitizedHooks }, null, 2)}\n`, 'utf8');
  return path;
}

function matchesHookMatcher(matcher: string | undefined, payload: Record<string, unknown>): boolean {
  if (!matcher || matcher === '*') return true;
  const candidates: string[] = [];
  for (const key of ['tool', 'capability', 'name', 'path', 'filePath', 'event']) {
    const v = payload[key];
    if (typeof v === 'string' && v.trim()) candidates.push(v.trim());
  }
  if (candidates.length === 0) return false;

  // Regex literal form: /pattern/flags
  if (matcher.startsWith('/') && matcher.lastIndexOf('/') > 0) {
    const lastSlash = matcher.lastIndexOf('/');
    const body = matcher.slice(1, lastSlash);
    const flags = matcher.slice(lastSlash + 1);
    if (body.length > 256 || !isSafeRegexPattern(body)) {
      return false;
    }
    try {
      const re = new RegExp(body, flags);
      return candidates.some(c => re.test(c));
    } catch {
      return false;
    }
  }

  if (matcher.includes('*') || matcher.includes('?') || matcher.includes('{')) {
    return candidates.some(c => matchGlobPattern(matcher, c));
  }

  return candidates.some(c => c === matcher);
}

function parseHookDecisionFromStdout(stdout: string): { blocked?: boolean; reason?: string } {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return {};
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.block === true || parsed.allow === false || parsed.decision === 'block' || parsed.decision === 'deny') {
      const reason =
        typeof parsed.reason === 'string'
          ? parsed.reason
          : typeof parsed.message === 'string'
            ? parsed.message
            : undefined;
      return { blocked: true, reason };
    }
    if (parsed.block === false || parsed.allow === true || parsed.decision === 'allow') {
      return { blocked: false };
    }
  } catch {
    // Non-JSON stdout is normal
  }
  return {};
}

async function runSingleCommandHook(
  root: string,
  event: DeclarativeHookEvent,
  entry: DeclarativeHookEntry,
  payload: Record<string, unknown>,
  timeoutMs: number,
  redact?: (text: string) => string,
): Promise<HookExecutionResult> {
  const absRoot = resolve(root);
  const scrub = (s: string) => redactSecretPatterns(redact ? redact(s) : s);
  const envelope = scrub(JSON.stringify({
    event,
    hookId: entry.id,
    workspace: absRoot,
    payload,
  }));
  // Keep process env payload minimal (omit raw tool results/inputs from ps-visible env; full redacted payload is on stdin)
  const envPayload = scrub(JSON.stringify({
    event,
    hookId: entry.id,
    workspace: absRoot,
    payload: {
      ...(typeof payload.tool === 'string' ? { tool: payload.tool } : {}),
      ...(typeof payload.capability === 'string' ? { capability: payload.capability } : {}),
      ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
      ...(typeof payload.callId === 'string' ? { callId: payload.callId } : {}),
      ...(typeof payload.status === 'string' ? { status: payload.status } : {}),
      ...(typeof payload.path === 'string' ? { path: payload.path } : {}),
      ...(typeof payload.filePath === 'string' ? { filePath: payload.filePath } : {}),
    },
  }));

  const env: Record<string, string> = {
    ...scrubEnv(process.env),
    GRANTBOUND_HOOK_EVENT: event,
    GRANTBOUND_HOOK_ID: entry.id,
    GRANTBOUND_WORKSPACE_ROOT: absRoot,
    GRANTBOUND_HOOK_PAYLOAD: envPayload.slice(0, 4_096),
  };

  // Run approved command hooks inside OS sandbox (network disabled) whenever available
  const sandbox = detectOsSandbox();
  const targetBin = 'bash';
  const targetArgs = ['--noprofile', '--norc', '-c', entry.command!];
  let bin = targetBin;
  let args = targetArgs;
  if (sandbox === 'bwrap') {
    bin = 'bwrap';
    args = buildBwrapArgs(absRoot, targetBin, targetArgs, false);
  } else if (sandbox === 'sandbox-exec') {
    bin = 'sandbox-exec';
    args = ['-p', buildSeatbeltProfile(absRoot, false), targetBin, ...targetArgs];
  }

  return new Promise<HookExecutionResult>(resolvePromise => {
    const child = spawn(bin, args, {
      cwd: absRoot,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const cleanOut = scrub(stdout);
      const cleanErr = scrub(stderr);
      const parsed = parseHookDecisionFromStdout(cleanOut);

      let blocked = false;
      let passed = true;
      let reason = parsed.reason;

      if (timedOut) {
        passed = false;
        blocked = true;
        reason = reason ?? `Hook "${entry.id}" timed out after ${timeoutMs}ms`;
      } else if (exitCode !== 0) {
        passed = false;
        blocked = true;
        reason = reason ?? (cleanErr.trim() || cleanOut.trim() || `Hook "${entry.id}" exited with code ${exitCode}`);
      } else if (parsed.blocked === true) {
        passed = false;
        blocked = true;
        reason = reason ?? `Hook "${entry.id}" blocked ${event}`;
      }

      resolvePromise({
        id: entry.id,
        event,
        kind: 'command',
        passed,
        blocked,
        exitCode,
        stdout: cleanOut,
        stderr: cleanErr,
        ...(reason ? { reason } : {}),
        ...(timedOut ? { timedOut: true } : {}),
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited
      }
      finish(124);
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stdout.length < MAX_HOOK_OUTPUT_BYTES) {
        stdout += text.slice(0, MAX_HOOK_OUTPUT_BYTES - stdout.length);
      }
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderr.length < MAX_HOOK_OUTPUT_BYTES) {
        stderr += text.slice(0, MAX_HOOK_OUTPUT_BYTES - stderr.length);
      }
    });

    child.on('error', err => {
      stderr += err.message;
      finish(1);
    });
    child.on('close', code => {
      finish(code ?? 1);
    });

    child.stdin.on('error', () => {
      // Child may exit before reading stdin (async EPIPE)
    });
    try {
      child.stdin.end(envelope);
    } catch {
      // Child may exit before reading stdin
    }
  });
}

export async function runHookEvent(
  root: string,
  event: DeclarativeHookEvent,
  payload: Record<string, unknown> = {},
  opts: RunHookEventOptions = {},
): Promise<RunHookEventResult> {
  const config = opts.config ?? (await loadHooksConfig(root));
  const entries = config.hooks[event] ?? [];
  const defaultTimeout = opts.timeoutMs ?? 15_000;

  const results: HookExecutionResult[] = [];
  let blocked = false;
  let passed = true;
  let firstReason: string | undefined;

  for (const entry of entries) {
    if (entry.enabled === false) continue;
    if (!matchesHookMatcher(entry.matcher, payload)) continue;

    const timeoutMs = entry.timeoutMs ?? defaultTimeout;
    if (entry.command) {
      const res = await runSingleCommandHook(root, event, entry, payload, timeoutMs, opts.redact);
      results.push(res);
      if (!res.passed) passed = false;
      if (res.blocked) {
        blocked = true;
        if (!firstReason && res.reason) firstReason = res.reason;
      }
    } else if (entry.url) {
      if (!opts.allowWebhook) {
        results.push({
          id: entry.id,
          event,
          kind: 'url',
          passed: true,
          blocked: false,
          stdout: '',
          stderr: 'Webhook hook skipped (allowWebhook not enabled)',
          skipped: true,
        });
        continue;
      }
      try {
        if (!opts.fetchImpl) {
          await validatePublicWebUrl(entry.url);
        }
        const fetchFn = opts.fetchImpl ?? fetch;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();
        try {
          const response = await fetchFn(entry.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: redactSecretPatterns(opts.redact ? opts.redact(JSON.stringify({ event, hookId: entry.id, workspace: resolve(root), payload })) : JSON.stringify({ event, hookId: entry.id, workspace: resolve(root), payload })),
            redirect: 'error',
            signal: controller.signal,
          });
          const bodyText = await response.text();
          const cleanBody = opts.redact ? opts.redact(bodyText) : bodyText;
          const parsed = parseHookDecisionFromStdout(cleanBody);
          const isBlocked = !response.ok || parsed.blocked === true;
          const res: HookExecutionResult = {
            id: entry.id,
            event,
            kind: 'url',
            passed: !isBlocked,
            blocked: isBlocked,
            statusCode: response.status,
            stdout: cleanBody,
            stderr: response.ok ? '' : `HTTP ${response.status}`,
            ...(parsed.reason ? { reason: parsed.reason } : !response.ok ? { reason: `Webhook returned HTTP ${response.status}` } : {}),
          };
          results.push(res);
          if (!res.passed) passed = false;
          if (res.blocked) {
            blocked = true;
            if (!firstReason && res.reason) firstReason = res.reason;
          }
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        results.push({
          id: entry.id,
          event,
          kind: 'url',
          passed: false,
          blocked: true,
          stdout: '',
          stderr: msg,
          reason: msg,
        });
        passed = false;
        blocked = true;
        if (!firstReason) firstReason = msg;
      }
    }
  }

  const outputParts = results
    .map(r => [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join('\n'))
    .filter(Boolean);

  return {
    event,
    passed,
    blocked,
    ...(firstReason ? { reason: firstReason } : {}),
    results,
    output: outputParts.join('\n'),
  };
}

// ---------------------------------------------------------------------------
// 2. Conditional Rules (.harness/rules/*.md) + Hierarchical AGENTS.md
// ---------------------------------------------------------------------------

export type RuleActivation = 'always_on' | 'glob' | 'model_decision';

export interface ConditionalRule {
  name: string;
  filePath: string;
  description: string;
  activation: RuleActivation;
  globs: string[];
  body: string;
  raw: string;
}

export interface ResolvedActiveRules {
  alwaysOn: ConditionalRule[];
  matchedGlob: ConditionalRule[];
  modelDecision: ConditionalRule[];
  active: ConditionalRule[];
}

export interface HierarchicalAgentsMdEntry {
  path: string;
  relativePath: string;
  dir: string;
  content: string;
}

function unquoteYaml(val: string): string {
  const trimmed = val.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseYamlListInline(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(',')
      .map(item => unquoteYaml(item))
      .filter(Boolean);
  }
  if (!trimmed) return [];
  return trimmed
    .split(',')
    .map(item => unquoteYaml(item))
    .filter(Boolean);
}

export function parseRuleFrontmatter(raw: string): {
  description: string;
  activation: RuleActivation;
  globs: string[];
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n') && !normalized.startsWith('---\r\n')) {
    return { description: '', activation: 'always_on', globs: [], body: normalized.trim() };
  }
  const endIdx = normalized.indexOf('\n---', 3);
  if (endIdx < 0) {
    return { description: '', activation: 'always_on', globs: [], body: normalized.trim() };
  }

  const headerBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).replace(/^\n+/, '').trim();

  let description = '';
  let activationRaw = '';
  let alwaysApply: boolean | undefined;
  const globs: string[] = [];

  const lines = headerBlock.split('\n');
  let inGlobsList = false;

  for (const line of lines) {
    if (inGlobsList) {
      const listItem = /^\s+-\s+(.+)$/.exec(line);
      if (listItem) {
        const val = unquoteYaml(listItem[1]!);
        if (val) globs.push(val);
        continue;
      }
      if (/^\s*$/.test(line)) continue;
      inGlobsList = false;
    }

    const colonIdx = line.indexOf(':');
    if (colonIdx < 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line.slice(colonIdx + 1).trim();

    if (key === 'description') {
      description = unquoteYaml(val);
    } else if (key === 'activation') {
      activationRaw = unquoteYaml(val).toLowerCase();
    } else if (key === 'alwaysapply' || key === 'always_apply') {
      alwaysApply = val.toLowerCase() === 'true';
    } else if (key === 'globs' || key === 'glob') {
      if (!val) {
        inGlobsList = true;
      } else {
        globs.push(...parseYamlListInline(val));
      }
    }
  }

  let activation: RuleActivation;
  if (activationRaw === 'always_on' || activationRaw === 'glob' || activationRaw === 'model_decision') {
    activation = activationRaw;
  } else if (alwaysApply === true) {
    activation = 'always_on';
  } else if (globs.length > 0) {
    activation = 'glob';
  } else {
    activation = 'always_on';
  }

  return { description, activation, globs, body };
}

const MAX_BRACE_EXPANSIONS = 64;

function expandBraces(pattern: string, acc: string[] = []): string[] {
  if (acc.length >= MAX_BRACE_EXPANSIONS) return acc;
  const match = /\{([^{}]+)\}/.exec(pattern);
  if (!match) {
    if (acc.length < MAX_BRACE_EXPANSIONS) acc.push(pattern);
    return acc;
  }
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  const parts = match[1]!.split(',').slice(0, MAX_BRACE_EXPANSIONS);
  for (const part of parts) {
    if (acc.length >= MAX_BRACE_EXPANSIONS) break;
    expandBraces(`${prefix}${part}${suffix}`, acc);
  }
  return acc;
}

function globSegmentToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^$()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '::GLOBSTAR_SLASH::')
    .replace(/\*\*/g, '::GLOBSTAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/::GLOBSTAR_SLASH::/g, '(?:.*/)?')
    .replace(/::GLOBSTAR::/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/** Match a workspace-relative path against a glob pattern (`**`, `*`, `?`, `{a,b}`). */
export function matchGlobPattern(pattern: string, targetPath: string): boolean {
  const normPattern = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const normTarget = targetPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normPattern) return false;
  const expanded = expandBraces(normPattern);
  for (const pat of expanded) {
    if (globSegmentToRegex(pat).test(normTarget)) return true;
  }
  return false;
}

function sanitizeRuleFileName(name: string): { ruleName: string; fileName: string } {
  const trimmed = name.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('INVALID_RULE_NAME: rule name cannot be empty or contain control characters');
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new Error('INVALID_RULE_NAME: path separators and traversal segments are not allowed');
  }
  const base = trimmed.endsWith('.md') ? trimmed.slice(0, -3) : trimmed;
  if (!base || !/^[a-zA-Z0-9._-]+$/.test(base)) {
    throw new Error(`INVALID_RULE_NAME: "${name}" (use letters, digits, dots, underscores, or hyphens)`);
  }
  return { ruleName: base, fileName: `${base}.md` };
}

export function rulesDirPath(root: string): string {
  return join(resolve(root), HARNESS_DIR, RULES_DIR_NAME);
}

export async function listConditionalRules(root: string): Promise<ConditionalRule[]> {
  const dir = rulesDirPath(root);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const rules: ConditionalRule[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const filePath = join(dir, entry.name);
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = parseRuleFrontmatter(raw);
      rules.push({
        name: entry.name.slice(0, -3),
        filePath,
        description: parsed.description,
        activation: parsed.activation,
        globs: parsed.globs,
        body: parsed.body,
        raw,
      });
    } catch {
      // Skip unreadable rule file
    }
  }

  rules.sort((a, b) => a.name.localeCompare(b.name));
  return rules;
}

export async function saveConditionalRule(root: string, name: string, content: string): Promise<ConditionalRule> {
  const { ruleName, fileName } = sanitizeRuleFileName(name);
  const dir = rulesDirPath(root);
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, fileName);
  await writeFile(filePath, content, 'utf8');
  const parsed = parseRuleFrontmatter(content);
  return {
    name: ruleName,
    filePath,
    description: parsed.description,
    activation: parsed.activation,
    globs: parsed.globs,
    body: parsed.body,
    raw: content,
  };
}

export async function deleteConditionalRule(root: string, name: string): Promise<boolean> {
  const { fileName } = sanitizeRuleFileName(name);
  const filePath = join(rulesDirPath(root), fileName);
  try {
    await unlink(filePath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return false;
    throw err;
  }
}

export async function resolveActiveRules(root: string, activePaths: string[] = []): Promise<ResolvedActiveRules> {
  const absRoot = resolve(root);
  const rules = await listConditionalRules(absRoot);
  const normalizedPaths = activePaths
    .filter(p => typeof p === 'string' && p.trim().length > 0)
    .map(p => {
      const trimmed = p.trim();
      if (isAbsolute(trimmed)) {
        const rel = relative(absRoot, trimmed).replace(/\\/g, '/');
        return rel.startsWith('..') ? trimmed.replace(/\\/g, '/') : rel;
      }
      return trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
    });

  const alwaysOn: ConditionalRule[] = [];
  const matchedGlob: ConditionalRule[] = [];
  const modelDecision: ConditionalRule[] = [];

  for (const rule of rules) {
    if (rule.activation === 'always_on') {
      alwaysOn.push(rule);
    } else if (rule.activation === 'model_decision') {
      modelDecision.push(rule);
    } else if (rule.activation === 'glob') {
      const matched = rule.globs.some(pattern => normalizedPaths.some(p => matchGlobPattern(pattern, p)));
      if (matched) matchedGlob.push(rule);
    }
  }

  return {
    alwaysOn,
    matchedGlob,
    modelDecision,
    active: [...alwaysOn, ...matchedGlob],
  };
}

function isInsidePath(candidate: string, base: string): boolean {
  const rel = relative(base, candidate);
  return rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..');
}

export async function discoverHierarchicalAgentsMd(
  root: string,
  targetDir?: string,
): Promise<HierarchicalAgentsMdEntry[]> {
  const absRoot = resolve(root);
  const absTarget = targetDir ? resolve(absRoot, targetDir) : absRoot;
  if (!isInsidePath(absTarget, absRoot)) {
    throw new Error('TARGET_DIR_OUTSIDE_WORKSPACE');
  }

  // Collect directories from root down to absTarget
  const dirs: string[] = [];
  const rel = relative(absRoot, absTarget);
  dirs.push(absRoot);
  if (rel && rel !== '.') {
    const segments = rel.split(sep).filter(Boolean);
    let current = absRoot;
    for (const seg of segments) {
      current = join(current, seg);
      dirs.push(current);
    }
  }

  let realRoot: string;
  try {
    realRoot = await realpath(absRoot);
  } catch {
    realRoot = absRoot;
  }

  const found: HierarchicalAgentsMdEntry[] = [];
  for (const dir of dirs) {
    const candidate = join(dir, 'AGENTS.md');
    if (!existsSync(candidate)) continue;
    try {
      const linkInfo = await lstat(candidate);
      if (linkInfo.isSymbolicLink()) continue;
      const realCandidate = await realpath(candidate);
      if (!isInsidePath(realCandidate, realRoot) || isSensitiveHostPath(realCandidate)) continue;
      const info = await stat(realCandidate);
      if (!info.isFile()) continue;
      const content = await readFile(realCandidate, 'utf8');
      found.push({
        path: candidate,
        relativePath: relative(absRoot, candidate).replace(/\\/g, '/'),
        dir: relative(absRoot, dir).replace(/\\/g, '/') || '.',
        content,
      });
    } catch {
      // Skip unreadable file
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// 3. Global User Skills (~/.config/grantbound/skills/) + Bundled Skill Resources
// ---------------------------------------------------------------------------

export type SkillScope = 'workspace' | 'bundled' | 'user';

export interface ScopedSkillEntry {
  name: string;
  description: string;
  path: string;
  dir: string;
  scope: SkillScope;
  resources: string[];
}

export function defaultUserSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(userConfigDir(env), SKILLS_DIR);
}

function parseSkillFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---')) return { meta: {}, body: normalized };
  const end = normalized.indexOf('\n---', 3);
  if (end < 0) return { meta: {}, body: normalized };
  const block = normalized.slice(4, end).trim();
  const body = normalized.slice(end + 4).replace(/^\s+/, '');
  const meta: Record<string, string> = {};
  for (const line of block.split('\n')) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    const val = unquoteYaml(line.slice(idx + 1));
    if (key) meta[key] = val;
  }
  return { meta, body };
}

async function collectResourceFiles(skillDir: string, subdir: string, baseReal: string, acc: string[]): Promise<void> {
  const targetDir = join(skillDir, subdir);
  let entries;
  try {
    entries = await readdir(targetDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const abs = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await collectResourceFiles(skillDir, join(subdir, entry.name), baseReal, acc);
    } else if (entry.isFile()) {
      try {
        const real = await realpath(abs);
        if (!isInsidePath(real, baseReal)) continue;
        acc.push(relative(skillDir, abs).replace(/\\/g, '/'));
      } catch {
        // Ignore broken paths
      }
    }
  }
}

export async function listSkillResources(skillDir: string): Promise<string[]> {
  let baseReal: string;
  try {
    baseReal = await realpath(skillDir);
  } catch {
    return [];
  }
  const acc: string[] = [];
  for (const sub of RESOURCE_SUBDIRS) {
    await collectResourceFiles(skillDir, sub, baseReal, acc);
  }
  acc.sort();
  return acc;
}

async function scanSkillsDirectory(dir: string, scope: SkillScope): Promise<ScopedSkillEntry[]> {
  let names: string[];
  let realBaseDir: string;
  try {
    realBaseDir = await realpath(dir);
    names = await readdir(dir);
  } catch {
    return [];
  }

  const entries: ScopedSkillEntry[] = [];
  for (const name of names) {
    const fullPath = join(dir, name);
    let linkInfo;
    let info;
    let realFullPath: string;
    try {
      linkInfo = await lstat(fullPath);
      if (linkInfo.isSymbolicLink()) continue;
      realFullPath = await realpath(fullPath);
      if (!isInsidePath(realFullPath, realBaseDir) || isSensitiveHostPath(realFullPath)) continue;
      info = await stat(realFullPath);
    } catch {
      continue;
    }

    if (info.isDirectory()) {
      const skillMd = join(fullPath, 'SKILL.md');
      let raw: string;
      try {
        const mdLink = await lstat(skillMd);
        if (mdLink.isSymbolicLink()) continue;
        const realMd = await realpath(skillMd);
        if (!isInsidePath(realMd, realFullPath) || isSensitiveHostPath(realMd)) continue;
        raw = await readFile(realMd, 'utf8');
      } catch {
        continue;
      }
      if (!raw) continue;
      const { meta, body } = parseSkillFrontmatter(raw);
      const firstLine = body.trim().split('\n')[0] ?? '';
      const description = (meta.description ?? firstLine).slice(0, SKILL_INDEX_DESC_CAP);
      const resources = await listSkillResources(fullPath);
      entries.push({
        name: meta.name ?? name,
        description,
        path: skillMd,
        dir: fullPath,
        scope,
        resources,
      });
    } else if (info.isFile() && name.endsWith('.md')) {
      let raw: string;
      try {
        raw = await readFile(realFullPath, 'utf8');
      } catch {
        continue;
      }
      if (!raw) continue;
      const { meta, body } = parseSkillFrontmatter(raw);
      const firstLine = body.trim().split('\n')[0] ?? '';
      const description = (meta.description ?? firstLine).slice(0, SKILL_INDEX_DESC_CAP);
      entries.push({
        name: meta.name ?? name.slice(0, -3),
        description,
        path: fullPath,
        dir: '',
        scope,
        resources: [],
      });
    }
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries;
}

export async function listAllSkillsWithScope(
  root: string,
  userSkillsDir?: string,
  bundledSkillsDir?: string,
): Promise<ScopedSkillEntry[]> {
  const absRoot = resolve(root);
  const effectiveUserDir = userSkillsDir ?? defaultUserSkillsDir();
  const effectiveBundledDir = bundledSkillsDir ?? join(absRoot, HARNESS_DIR, 'bundled-skills');

  const [harnessWorkspaceSkills, repoWorkspaceSkills, bundledSkills, userSkills] = await Promise.all([
    scanSkillsDirectory(join(absRoot, HARNESS_DIR, SKILLS_DIR), 'workspace'),
    scanSkillsDirectory(join(absRoot, SKILLS_DIR), 'workspace'),
    scanSkillsDirectory(effectiveBundledDir, 'bundled'),
    scanSkillsDirectory(effectiveUserDir, 'user'),
  ]);

  // Deduplicate identical paths within workspace
  const seenPaths = new Set<string>();
  const combined: ScopedSkillEntry[] = [];
  for (const item of [...harnessWorkspaceSkills, ...repoWorkspaceSkills, ...bundledSkills, ...userSkills]) {
    const key = resolve(item.path);
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    combined.push(item);
  }
  return combined;
}

/**
 * Read a bundled skill resource file with strict path-traversal, resource-subdir, and symlink-escape rejection.
 */
export async function readSkillResource(
  skillDir: string,
  relPath: string,
): Promise<{ path: string; content: string; bytes: number }> {
  if (typeof skillDir !== 'string' || !skillDir.trim()) {
    throw new Error('SKILL_HAS_NO_RESOURCE_BUNDLE');
  }
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('SKILL_RESOURCE_PATH_REQUIRED');
  }
  if (/[\x00-\x1f\x7f]/.test(relPath)) {
    throw new Error('SKILL_RESOURCE_PATH_TRAVERSAL: control characters are not allowed');
  }

  const normalizedRel = relPath.trim().replace(/\\/g, '/');
  if (normalizedRel.startsWith('/') || /^[a-zA-Z]:/.test(normalizedRel)) {
    throw new Error('SKILL_RESOURCE_PATH_TRAVERSAL: absolute paths are not allowed');
  }

  const segments = normalizedRel.split('/');
  if (segments.some(seg => seg === '..' || seg === '' || seg === '.')) {
    throw new Error('SKILL_RESOURCE_PATH_TRAVERSAL: parent directory traversal is not allowed');
  }
  if (!(RESOURCE_SUBDIRS as readonly string[]).includes(segments[0] ?? '')) {
    throw new Error(`SKILL_RESOURCE_PATH_TRAVERSAL: resource must reside under ${RESOURCE_SUBDIRS.join(', ')}`);
  }

  const absSkillDir = resolve(skillDir);
  const absTarget = resolve(absSkillDir, normalizedRel);
  if (!isInsidePath(absTarget, absSkillDir) || absTarget === absSkillDir) {
    throw new Error('SKILL_RESOURCE_PATH_TRAVERSAL: target escapes skill directory');
  }

  let realSkillDir: string;
  try {
    realSkillDir = await realpath(absSkillDir);
  } catch {
    throw new Error('SKILL_DIR_NOT_FOUND');
  }

  let realTarget: string;
  try {
    realTarget = await realpath(absTarget);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new Error(`SKILL_RESOURCE_NOT_FOUND:${normalizedRel}`);
    }
    throw err;
  }

  if (!isInsidePath(realTarget, realSkillDir) || realTarget === realSkillDir) {
    throw new Error('SKILL_RESOURCE_PATH_TRAVERSAL: symlink escapes skill directory');
  }

  const info = await stat(realTarget);
  if (!info.isFile()) {
    throw new Error('SKILL_RESOURCE_NOT_A_FILE');
  }
  if (info.size > MAX_SKILL_RESOURCE_BYTES) {
    throw new Error(`SKILL_RESOURCE_TOO_LARGE: exceeds ${MAX_SKILL_RESOURCE_BYTES} bytes`);
  }

  const content = redactSecretPatterns(await readFile(realTarget, 'utf8'));
  return {
    path: relative(realSkillDir, realTarget).replace(/\\/g, '/'),
    content,
    bytes: Buffer.byteLength(content, 'utf8'),
  };
}

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

function str(input: Record<string, unknown>, key: string): string {
  const val = input[key];
  return typeof val === 'string' ? val : '';
}

/**
 * Register the `harness.skill.resource` (low risk) capability on `cup`
 * for reading bundled skill resources (`scripts/`, `references/`, `assets/`) safely.
 */
export function registerSkillResourceCapability(
  cup: Grantbound,
  root: string,
  userSkillsDir?: string,
  bundledSkillsDir?: string,
): Capability {
  const cap = defineCapability({
    id: 'harness.skill.resource',
    description: 'Read a bundled resource file (scripts/, references/, assets/) from an installed workspace, bundled, or user-global skill.',
    operation: 'execute',
    version: '1.0',
    risk: 'low',
    sensitivity: 'confidential',
    sideEffects: [],
    reversibility: 'reversible',
    confirmation: 'none',
    idempotency: 'none',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    uiHints: { label: 'Read Skill Resource', group: 'skills', previewFormat: 'markdown' },
    inputSchema: {
      type: 'object',
      required: ['skill'],
      properties: {
        skill: { type: 'string', description: 'Installed skill name.' },
        resource: { type: 'string', description: 'Skill-relative path to resource file, e.g. references/guide.md or scripts/run.sh.' },
        path: { type: 'string', description: 'Alias for resource.' },
      },
    },
    handler: async (input: unknown) => {
      const rec = asRecord(input);
      const skillName = str(rec, 'skill').trim();
      const resourcePath = (str(rec, 'resource') || str(rec, 'path')).trim();
      if (!skillName) throw new Error('SKILL_NAME_REQUIRED');
      if (!resourcePath) throw new Error('SKILL_RESOURCE_PATH_REQUIRED');

      const skills = await listAllSkillsWithScope(root, userSkillsDir, bundledSkillsDir);
      const found = skills.find(s => s.name === skillName || (s.dir && basename(s.dir) === skillName));
      if (!found) {
        throw new Error(`SKILL_NOT_FOUND:${skillName}`);
      }
      if (!found.dir) {
        throw new Error(`SKILL_HAS_NO_RESOURCE_BUNDLE:${skillName}`);
      }

      const file = await readSkillResource(found.dir, resourcePath);
      return {
        skill: found.name,
        scope: found.scope,
        resource: file.path,
        content: file.content,
        bytes: file.bytes,
      };
    },
  });

  cup.register(cap);
  return cap;
}
