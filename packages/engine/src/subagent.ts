import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { subject, type Subject } from '@grantbound/core';
import { AGENTS_DIR, HARNESS_DIR, PROMPT_FILE } from './constants.js';
import type { Workspace } from './workspace.js';

const SPEC_FILE = 'spec.json';
const NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;

/** Capabilities granted to a subagent when no explicit allow-list is given.
 * A deliberately read-mostly set: it can inspect the workspace and harness
 * memory but cannot write, edit, or run shell commands. */
export const DEFAULT_SUBAGENT_ALLOW: readonly string[] = [
  'workspace.read',
  'workspace.glob',
  'workspace.grep',
  'harness.memory.read',
  'harness.memory.append_progress',
  'harness.skill.read',
  'harness.features.read',
];

export type SubagentToolProfile = 'readonly' | 'research' | 'editor' | 'builder';

/** Curated fine-scoped capability profiles so subagents can get least-privilege
 * tools (like web.search, web.fetch, workspace.list, workspace.git_*) without
 * granting high-risk workspace.bash or workspace.exec. */
export const SUBAGENT_TOOL_PROFILES: Record<SubagentToolProfile, readonly string[]> = {
  readonly: [
    'workspace.read',
    'workspace.list',
    'workspace.glob',
    'workspace.grep',
    'workspace.git_status',
    'workspace.git_diff',
    'workspace.git_log',
    'harness.memory.read',
    'harness.skill.read',
    'harness.features.read',
  ],
  research: [
    'web.search',
    'web.fetch',
    'workspace.read',
    'workspace.list',
    'workspace.glob',
    'workspace.grep',
    'harness.memory.read',
  ],
  editor: [
    'workspace.read',
    'workspace.list',
    'workspace.glob',
    'workspace.grep',
    'workspace.git_status',
    'workspace.git_diff',
    'workspace.write',
    'workspace.edit',
  ],
  builder: [
    'workspace.read',
    'workspace.list',
    'workspace.glob',
    'workspace.grep',
    'workspace.git_status',
    'workspace.git_diff',
    'workspace.write',
    'workspace.edit',
    'workspace.bash',
  ],
};

export interface SubagentSpec {
  id: string;
  name: string;
  displayName?: string;
  model?: string;
  allow: string[];
  createdAt: string;
  updatedAt: string;
}

function assertValidName(name: string): void {
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`INVALID_SUBAGENT_NAME: ${name} must match ${NAME_PATTERN.source}`);
  }
}

export function subagentSubjectId(name: string): string {
  return `agent:sub:${name}`;
}

export function subagentSubject(name: string, workspaceId: string): Subject {
  return subject(subagentSubjectId(name), { role: 'subagent', name, workspaceId }, true);
}

export async function createSubagent(
  workspace: Workspace,
  opts: {
    name: string;
    promptText: string;
    allow?: string[];
    displayName?: string;
    model?: string;
  },
): Promise<SubagentSpec> {
  assertValidName(opts.name);
  const now = new Date().toISOString();
  const spec: SubagentSpec = {
    id: subagentSubjectId(opts.name),
    name: opts.name,
    allow: opts.allow && opts.allow.length > 0 ? [...opts.allow] : [...DEFAULT_SUBAGENT_ALLOW],
    createdAt: now,
    updatedAt: now,
  };
  if (opts.displayName !== undefined) spec.displayName = opts.displayName;
  if (opts.model !== undefined) spec.model = opts.model;

  const relDir = join(HARNESS_DIR, AGENTS_DIR, opts.name);
  await workspace.writeText(join(relDir, SPEC_FILE), `${JSON.stringify(spec, null, 2)}\n`);
  await workspace.writeText(join(relDir, PROMPT_FILE), opts.promptText);
  return spec;
}

export async function loadSubagent(
  workspace: Workspace,
  name: string,
): Promise<{ spec: SubagentSpec; prompt: string }> {
  assertValidName(name);
  const relDir = join(HARNESS_DIR, AGENTS_DIR, name);
  let rawSpec: string;
  try {
    const specPath = await workspace.resolveExisting(join(relDir, SPEC_FILE));
    rawSpec = await readFile(specPath, 'utf8');
  } catch (err) {
    if (err instanceof Error && (err.message === 'PATH_OUTSIDE_WORKSPACE' || err.message === 'PATH_SENSITIVE_HOST_DENIED')) {
      throw err;
    }
    throw new Error(`SUBAGENT_NOT_FOUND: ${name}`);
  }
  let spec: SubagentSpec;
  try {
    spec = JSON.parse(rawSpec) as SubagentSpec;
  } catch {
    throw new Error(`SUBAGENT_SPEC_INVALID: ${name}`);
  }
  if (!spec || typeof spec !== 'object' || spec.name !== name) {
    throw new Error(`SUBAGENT_SPEC_NAME_MISMATCH: expected ${name}, got ${String((spec as { name?: unknown })?.name)}`);
  }
  // Ensure canonical subject id matches the directory/spec name
  spec.id = subagentSubjectId(name);
  let prompt = '';
  try {
    const promptPath = await workspace.resolveExisting(join(relDir, PROMPT_FILE));
    prompt = await readFile(promptPath, 'utf8');
  } catch (err) {
    if (err instanceof Error && (err.message === 'PATH_OUTSIDE_WORKSPACE' || err.message === 'PATH_SENSITIVE_HOST_DENIED')) {
      throw err;
    }
    prompt = '';
  }
  return { spec, prompt };
}

export async function listSubagents(workspace: Workspace): Promise<SubagentSpec[]> {
  let root: string;
  try {
    root = await workspace.resolveExisting(join(HARNESS_DIR, AGENTS_DIR));
  } catch {
    return [];
  }
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return [];
  }
  const specs: SubagentSpec[] = [];
  for (const name of names.sort()) {
    if (!NAME_PATTERN.test(name)) continue;
    try {
      const specPath = await workspace.resolveExisting(join(HARNESS_DIR, AGENTS_DIR, name, SPEC_FILE));
      const raw = await readFile(specPath, 'utf8');
      const spec = JSON.parse(raw) as SubagentSpec;
      if (!spec || typeof spec !== 'object' || spec.name !== name) continue;
      spec.id = subagentSubjectId(name);
      specs.push(spec);
    } catch {
      continue;
    }
  }
  return specs;
}

export async function deleteSubagent(workspace: Workspace, name: string): Promise<boolean> {
  assertValidName(name);
  const relDir = join(HARNESS_DIR, AGENTS_DIR, name);
  let targetDir: string;
  try {
    targetDir = await workspace.resolveExisting(relDir);
  } catch {
    return false;
  }
  await rm(targetDir, { recursive: true, force: true });
  return true;
}
