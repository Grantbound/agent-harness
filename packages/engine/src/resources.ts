import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Grantbound, Resource, Sensitivity } from '@grantbound/core';
import type { GrantboundStore } from './grantbound-store.js';
import { loadHarnessState } from './harness-state.js';
import { listSubagents, loadSubagent } from './subagent.js';
import type { Workspace } from './workspace.js';

const SECRET_PATTERNS = [
  /sk-[a-zA-Z0-9]{20,}/,
  /ghp_[a-zA-Z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];

export function classifyFileSensitivity(relPath: string, content: string): Sensitivity {
  const lower = relPath.toLowerCase();
  if (lower.includes('.env') || lower.includes('secret') || lower.includes('credential') || lower.endsWith('.pem')) {
    return 'restricted';
  }
  if (SECRET_PATTERNS.some(pattern => pattern.test(content))) {
    return 'restricted';
  }
  return 'confidential';
}

export function artifactResourceId(relPath: string): string {
  return `artifact:file:${relPath.replace(/\\/g, '/').replace(/^\.\//, '')}`;
}

export function memoryResourceId(subjectId: string): string {
  return `memory:${subjectId}`;
}

export function sessionResourceId(subjectId: string, runId: string): string {
  return `session:${subjectId}:${runId}`;
}

export function skillResourceId(name: string): string {
  return `skill:${name}`;
}

export function subagentResourceId(name: string): string {
  return `subagent:${name}`;
}

export function viewResourceId(id: string): string {
  return `view:${id}`;
}

/** Register (or version-bump) a workspace file as a first-class Grantbound data resource. */
export function registerFileArtifact(
  grantbound: Grantbound,
  workspace: Workspace,
  relPath: string,
  options: { owner: string; content?: string; executable?: boolean },
): Resource {
  const id = artifactResourceId(relPath);
  const existing = grantbound.getResource(id);
  const nextVersion = existing ? String(Number(existing.version || '0') + 1) : '1';
  const contentHash = options.content !== undefined
    ? createHash('sha256').update(options.content).digest('hex').slice(0, 16)
    : undefined;
  const sensitivity = options.content !== undefined
    ? classifyFileSensitivity(relPath, options.content)
    : 'confidential';
  const res: Resource = {
    id,
    type: 'data',
    version: nextVersion,
    sensitivity,
    owner: options.owner,
    description: `Workspace file ${relPath}`,
    schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
    metadata: {
      path: relPath,
      contentHash,
      executable: options.executable ?? false,
      updatedAt: new Date().toISOString(),
    },
    read: async () => {
      const content = await workspace.readText(relPath);
      return [{ path: relPath, content, owner: options.owner, sensitivity }];
    },
  };
  grantbound.register(res);
  return res;
}

/** Register a subject's memory (`memory:<subjectId>`) as a Grantbound resource backed by grantbound.db. */
export function registerMemoryResource(grantbound: Grantbound, store: GrantboundStore, ownerSubjectId: string): Resource {
  const id = memoryResourceId(ownerSubjectId);
  const agentKind = ownerSubjectId.startsWith('agent:sub:') ? 'subagent' : 'main';
  const res: Resource = {
    id,
    type: 'data',
    version: '1',
    sensitivity: 'confidential',
    owner: ownerSubjectId,
    description: `Durable memory for ${ownerSubjectId}`,
    schema: { type: 'object', properties: { owner: { type: 'string' }, agentKind: { type: 'string' }, progress: { type: 'string' }, memory: { type: 'object' } } },
    metadata: { owner: ownerSubjectId, agentKind },
    read: async () => {
      const progress = await store.readProgressRaw(ownerSubjectId);
      const memory = await store.readMemoryJsonRaw(ownerSubjectId);
      return [{ owner: ownerSubjectId, agentKind, progress, memory }];
    },
  };
  grantbound.register(res);
  return res;
}

/** Register a session log (`session:<subjectId>:<runId>`) as a Grantbound resource backed by grantbound.db. */
export function registerSessionResource(grantbound: Grantbound, store: GrantboundStore, ownerSubjectId: string, runId: string): Resource {
  const id = sessionResourceId(ownerSubjectId, runId);
  const agentKind = ownerSubjectId.startsWith('agent:sub:') ? 'subagent' : 'main';
  const res: Resource = {
    id,
    type: 'data',
    version: '1',
    sensitivity: 'confidential',
    owner: ownerSubjectId,
    description: `Session log ${runId} for ${ownerSubjectId}`,
    schema: { type: 'object', properties: { owner: { type: 'string' }, runId: { type: 'string' }, events: { type: 'array' } } },
    metadata: { owner: ownerSubjectId, agentKind, runId },
    read: async () => {
      const events = await store.readSessionRaw(ownerSubjectId, runId);
      return [{ owner: ownerSubjectId, agentKind, runId, events }];
    },
  };
  grantbound.register(res);
  return res;
}

/** Register all workspace skills and saved subagents as Grantbound resources. */
export async function registerWorkspaceResources(grantbound: Grantbound, workspace: Workspace, store?: GrantboundStore): Promise<void> {
  const state = await loadHarnessState(workspace);
  for (const skill of state.skills) {
    grantbound.register({
      id: skillResourceId(skill.name),
      type: 'data',
      version: '1',
      sensitivity: 'public',
      description: skill.description,
      schema: { type: 'object', properties: { name: { type: 'string' }, body: { type: 'string' } } },
      metadata: { path: skill.path },
      read: async () => {
        const safePath = await workspace.resolveExisting(skill.path);
        return [{ name: skill.name, path: safePath, body: await readFile(safePath, 'utf8') }];
      },
    });
  }

  const subagents = await listSubagents(workspace);
  for (const spec of subagents) {
    registerSubagentResource(grantbound, workspace, spec, store);
  }
}

export function registerSubagentResource(
  grantbound: Grantbound,
  workspace: Workspace,
  spec: { id: string; name: string; displayName?: string; allow: string[]; model?: string },
  store?: GrantboundStore,
): void {
  grantbound.register({
    id: subagentResourceId(spec.name),
    type: 'agent',
    version: '1',
    sensitivity: 'confidential',
    owner: 'agent:coder',
    description: spec.displayName ?? `Subagent ${spec.name}`,
    schema: { type: 'object', properties: { name: { type: 'string' }, allow: { type: 'array' }, model: { type: 'string' } } },
    metadata: { subjectId: spec.id, allow: spec.allow, model: spec.model },
    read: async () => {
      const loaded = await loadSubagent(workspace, spec.name);
      return [loaded];
    },
  });
  if (store) {
    registerMemoryResource(grantbound, store, spec.id);
  }
}

export interface AgentGeneratedView {
  id: string;
  sessionId?: string;
  title: string;
  kind: 'form' | 'table' | 'card' | 'diff' | 'checklist';
  description?: string;
  schema?: Record<string, unknown>;
  data?: unknown;
  actions?: Array<{ label: string; capabilityId: string; presetInput?: Record<string, unknown> }>;
  createdAt: string;
}

/** Register an agent-generated Grantbound `view` resource for TUI/GUI rendering via RendererAdapter. */
export function registerViewResource(grantbound: Grantbound, view: AgentGeneratedView, owner: string): Resource {
  const id = viewResourceId(view.id);
  const res: Resource = {
    id,
    type: 'view',
    version: '1',
    sensitivity: 'confidential',
    owner,
    description: view.description ?? view.title,
    schema: view.schema ?? { type: 'object' },
    metadata: { ...view },
    read: async () => [view],
  };
  grantbound.register(res);
  return res;
}
