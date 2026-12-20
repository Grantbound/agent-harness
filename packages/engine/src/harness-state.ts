import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AGENTS_DIR,
  FEATURE_LIST_FILE,
  HARNESS_DIR,
  MEMORY_FILE,
  PROGRESS_FILE,
  PROMPT_FILE,
  SKILLS_DIR,
  SKILL_INDEX_DESC_CAP,
} from './constants.js';
import type { GrantboundStore } from './grantbound-store.js';
import type { Workspace } from './workspace.js';

export interface SkillIndexEntry {
  name: string;
  description: string;
  path: string;
}

export interface HarnessState {
  prompt: string;
  progress: string;
  memory: unknown;
  featureList: unknown;
  skills: SkillIndexEntry[];
  subagents: SkillIndexEntry[];
  agentsMd: string;
}

function stripFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  if (!raw.startsWith('---')) return { meta: {}, body: raw };
  const end = raw.indexOf('\n---', 3);
  if (end < 0) return { meta: {}, body: raw };
  const block = raw.slice(4, end).trim();
  const body = raw.slice(end + 4).replace(/^\s+/, '');
  const meta: Record<string, string> = {};
  for (const line of block.split('\n')) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (key) meta[key] = value;
  }
  return { meta, body };
}

async function readOptional(workspace: Workspace, targetPath: string): Promise<string> {
  try {
    const resolved = await workspace.resolveExisting(targetPath);
    return await readFile(resolved, 'utf8');
  } catch {
    return '';
  }
}

async function parseJsonFile(workspace: Workspace, targetPath: string): Promise<unknown> {
  const raw = await readOptional(workspace, targetPath);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { error: 'invalid_json', path: targetPath };
  }
}

async function listMarkdownEntries(workspace: Workspace, dir: string): Promise<SkillIndexEntry[]> {
  let resolvedDir: string;
  try {
    resolvedDir = await workspace.resolveExisting(dir);
  } catch {
    return [];
  }
  let names: string[] = [];
  try {
    names = await readdir(resolvedDir);
  } catch {
    return [];
  }
  const entries: SkillIndexEntry[] = [];
  for (const name of names) {
    const skillMd = join(resolvedDir, name, 'SKILL.md');
    const standalone = name.endsWith('.md') ? join(resolvedDir, name) : skillMd;
    let resolvedFile: string;
    try {
      resolvedFile = await workspace.resolveExisting(standalone);
    } catch {
      continue;
    }
    const raw = await readFile(resolvedFile, 'utf8').catch(() => '');
    if (!raw) continue;
    const { meta, body } = stripFrontmatter(raw);
    const firstLine = body.trim().split('\n')[0] ?? '';
    const description = (meta.description ?? firstLine).slice(0, SKILL_INDEX_DESC_CAP);
    entries.push({
      name: meta.name ?? name.replace(/\.md$/, ''),
      description,
      path: resolvedFile,
    });
  }
  return entries;
}

export async function ensureHarnessLayout(workspace: Workspace): Promise<void> {
  const root = workspace.join(HARNESS_DIR);
  await Promise.all([
    mkdir(join(root, SKILLS_DIR), { recursive: true }),
    mkdir(join(root, AGENTS_DIR), { recursive: true }),
    mkdir(join(root, 'sessions'), { recursive: true }),
    mkdir(join(root, 'artifacts'), { recursive: true }),
  ]);
  const seeds: Array<[string, string]> = [
    [join(root, '.gitignore'), '*\n'],
    [join(root, PROMPT_FILE), 'You are a coding agent. Prefer small, tested changes. Use tools instead of guessing file contents.\n'],
    [join(root, PROGRESS_FILE), '# Progress\n\nNo sessions yet.\n\nAuthoritative progress lives in `.harness/grantbound.db`; this file is a leftover scaffold.\n'],
    [join(root, MEMORY_FILE), `${JSON.stringify({ _deprecated: 'Authoritative memory is .harness/grantbound.db; this file is a leftover scaffold.' }, null, 2)}\n`],
    [join(root, FEATURE_LIST_FILE), '[]\n'],
  ];
  await Promise.all(
    seeds.map(async ([targetPath, defaultContent]) => {
      if (!(await readOptional(workspace, targetPath))) {
        await writeFile(targetPath, defaultContent, 'utf8');
      }
    }),
  );
}

export async function loadHarnessState(
  workspace: Workspace,
  store?: GrantboundStore,
  subject?: string,
): Promise<HarnessState> {
  const root = workspace.join(HARNESS_DIR);
  const isSubagent = typeof subject === 'string' && subject.startsWith('agent:sub:');
  const [repoSkills, harnessSkills, fileProgress, fileMemory, prompt, featureList, subagents, agentsMd] = await Promise.all([
    listMarkdownEntries(workspace, workspace.join('skills')),
    listMarkdownEntries(workspace, join(root, SKILLS_DIR)),
    isSubagent ? Promise.resolve('') : readOptional(workspace, join(root, PROGRESS_FILE)),
    isSubagent ? Promise.resolve({}) : parseJsonFile(workspace, join(root, MEMORY_FILE)),
    readOptional(workspace, join(root, PROMPT_FILE)),
    parseJsonFile(workspace, join(root, FEATURE_LIST_FILE)),
    listMarkdownEntries(workspace, join(root, AGENTS_DIR)),
    readOptional(workspace, workspace.join('AGENTS.md')),
  ]);
  let progress = fileProgress;
  let memory = fileMemory;
  if (store && subject) {
    const [storedProgress, storedMemory] = await Promise.all([
      store.readProgress(subject, subject),
      store.readMemoryJson(subject, subject),
    ]);
    if (storedProgress.trim()) progress = storedProgress;
    if (storedMemory !== undefined) memory = storedMemory;
  }
  return {
    prompt,
    progress,
    memory,
    featureList,
    skills: [...harnessSkills, ...repoSkills],
    subagents,
    agentsMd,
  };
}

export function skillCatalogText(skills: SkillIndexEntry[]): string {
  if (skills.length === 0) return '(none indexed; add SKILL.md under .harness/skills or skills/)';
  return skills.map(skill => `- ${skill.name}: ${skill.description}`).join('\n');
}
