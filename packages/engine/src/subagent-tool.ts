import { randomUUID } from 'node:crypto';
import {
  defineCapability,
  subject as makeSubject,
  type Capability,
  type ExecutionContext,
} from '@grantbound/core';
import { DEFAULT_MAX_TURNS } from './constants.js';
import { createWorktree } from './git-worktrees.js';
import { CODER_SUBJECT_ID } from './grantbound-store.js';
import { lookupActiveApprovalCallback, type ApprovalRequest } from './loop.js';
import { createModel } from './provider.js';
import { registerSubagentResource } from './resources.js';
import type { HarnessRuntime } from './runtime.js';
import { runNamedSubagent } from './run-subagent.js';
import {
  createSubagent,
  DEFAULT_SUBAGENT_ALLOW,
  loadSubagent,
  SUBAGENT_TOOL_PROFILES,
  subagentSubjectId,
  type SubagentSpec,
  type SubagentToolProfile,
} from './subagent.js';
import { SubagentJobManager, type SubagentRunRecord } from './subagent-jobs.js';
import type { Workspace } from './workspace.js';

const SUBAGENT_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const DEFAULT_SUBAGENT_MAX_TURNS = 30;

const FORBIDDEN_CHILD_CAPABILITIES = new Set<string>([
  'harness.subagent.create',
  'harness.subagent.run',
  'harness.subagent.status',
  'harness.subagent.cancel',
  'harness.subagent.message',
  'harness.view.emit',
  'harness.schedule.create',
  'harness.schedule.update',
  'harness.schedule.delete',
]);

/** Tracks ephemeral inline prompts by runId so `harness.subagent.message` can resume ephemeral subagent runs. */
const ephemeralPromptsByRunId = new Map<string, string>();
const MAX_CACHED_EPHEMERAL_PROMPTS = 200;

function rememberEphemeralPrompt(runId: string, prompt: string): void {
  ephemeralPromptsByRunId.set(runId, prompt);
  if (ephemeralPromptsByRunId.size > MAX_CACHED_EPHEMERAL_PROMPTS) {
    const oldestKey = ephemeralPromptsByRunId.keys().next().value;
    if (oldestKey) ephemeralPromptsByRunId.delete(oldestKey);
  }
}

export type SubagentApprovalRequest = ApprovalRequest & {
  subagentName: string;
  subagentRunId: string;
  subagentDisplayName?: string;
  preview: ApprovalRequest['preview'] & {
    subagentName?: string;
    subagentRunId?: string;
    subagentDisplayName?: string;
  };
};

function decorateSubagentApprovalRequest(
  req: ApprovalRequest,
  subagentName: string,
  subagentRunId: string,
  displayName?: string,
): SubagentApprovalRequest {
  const existingUiHints = req.preview?.uiHints;
  const decoratedPreview: SubagentApprovalRequest['preview'] = {
    ...req.preview,
    ...(existingUiHints ? { uiHints: { ...existingUiHints } } : {}),
    subagentName,
    subagentRunId,
    ...(displayName ? { subagentDisplayName: displayName } : {}),
  };
  return {
    ...req,
    preview: decoratedPreview,
    subagentName,
    subagentRunId,
    ...(displayName ? { subagentDisplayName: displayName } : {}),
  };
}

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

function str(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === 'string' ? value : '';
}

function getJobManager(runtime: HarnessRuntime): SubagentJobManager {
  if (!runtime.subagentJobs) {
    runtime.subagentJobs = new SubagentJobManager();
  }
  return runtime.subagentJobs;
}

function resolveProfileCaps(profileRaw: unknown): string[] | undefined {
  if (typeof profileRaw !== 'string' || !profileRaw.trim()) return undefined;
  const key = profileRaw.trim().toLowerCase() as SubagentToolProfile;
  if (!(key in SUBAGENT_TOOL_PROFILES)) {
    throw new Error(`SUBAGENT_UNKNOWN_PROFILE:${key} (expected readonly, research, editor, or builder)`);
  }
  return [...SUBAGENT_TOOL_PROFILES[key]];
}

async function validateSubagentAllowList(options: {
  workspace: Workspace;
  runtime: HarnessRuntime;
  context: ExecutionContext;
  allowRaw: unknown;
  profileRaw?: unknown;
}): Promise<string[]> {
  const { workspace, runtime, context, allowRaw, profileRaw } = options;
  const grantbound = runtime.grantbound;
  if (!grantbound) throw new Error('SUBAGENT_CREATE_NO_CUP');

  const actorId = context.actorId ?? CODER_SUBJECT_ID;
  const parentSubject = makeSubject(
    actorId,
    { role: actorId === CODER_SUBJECT_ID ? 'coder' : 'subagent', workspaceId: workspace.root },
    true,
  );

  const profileCaps = resolveProfileCaps(profileRaw);
  const explicitCaps = Array.isArray(allowRaw)
    ? allowRaw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
    : [];
  const combined = [...new Set([...(profileCaps ?? []), ...explicitCaps])];

  if (combined.length > 0) {
    for (const capId of combined) {
      if (FORBIDDEN_CHILD_CAPABILITIES.has(capId)) {
        throw new Error(`SUBAGENT_RECURSIVE_DELEGATION_DENIED:${capId}`);
      }
      const capResource = grantbound.getResource(capId);
      if (!capResource) {
        throw new Error(`SUBAGENT_UNKNOWN_CAPABILITY:${capId}`);
      }
      const dec = await grantbound.authorize({
        subject: parentSubject,
        operation: 'delegate',
        resource: capResource,
        purpose: context.purpose ?? 'coding',
        context: { channel: context.channel, workspace: workspace.root, provenance: context.provenance },
      });
      if (dec.effect !== 'allow') {
        throw new Error(`SUBAGENT_DELEGATION_NOT_AUTHORIZED:${capId}:${dec.reasonCode}`);
      }
    }
    return combined;
  }
  return [...DEFAULT_SUBAGENT_ALLOW];
}

async function validateAndCreateSubagent(options: {
  workspace: Workspace;
  runtime: HarnessRuntime;
  context: ExecutionContext;
  name: string;
  prompt: string;
  allowRaw: unknown;
  profileRaw?: unknown;
  displayName?: string;
  model?: string;
}): Promise<{ name: string; id: string; allow: string[]; displayName?: string; model?: string }> {
  const { workspace, runtime, context, name, prompt, allowRaw, profileRaw, displayName, model } = options;
  const grantbound = runtime.grantbound;
  if (!grantbound) throw new Error('SUBAGENT_CREATE_NO_CUP');

  const allowList = await validateSubagentAllowList({ workspace, runtime, context, allowRaw, profileRaw });
  const spec = await createSubagent(workspace, {
    name,
    promptText: `${prompt}\n`,
    allow: allowList,
    displayName,
    model,
  });
  registerSubagentResource(grantbound, workspace, spec, runtime.store);
  return {
    name: spec.name,
    id: spec.id,
    allow: spec.allow,
    ...(spec.displayName ? { displayName: spec.displayName } : {}),
    ...(spec.model ? { model: spec.model } : {}),
  };
}

function summarizeCallArg(rawArgs: string): string {
  try {
    const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
    if (typeof parsed.url === 'string' && parsed.url) return ` ${parsed.url}`;
    if (typeof parsed.query === 'string' && parsed.query) return ` "${parsed.query}"`;
    if (typeof parsed.path === 'string' && parsed.path) return ` ${parsed.path}`;
    if (typeof parsed.command === 'string' && parsed.command) {
      const cmd = parsed.command.length > 60 ? `${parsed.command.slice(0, 60)}…` : parsed.command;
      return `: ${cmd}`;
    }
    if (typeof parsed.pattern === 'string' && parsed.pattern) return ` "${parsed.pattern}"`;
  } catch { /* ignore */ }
  return '';
}

function summarizeRunForTool(run: SubagentRunRecord, includeLogs = false): Record<string, unknown> {
  return {
    runId: run.runId,
    name: run.name,
    ...(run.displayName ? { displayName: run.displayName } : {}),
    subjectId: run.subjectId,
    ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
    ...(run.worktreePath ? { worktreePath: run.worktreePath } : {}),
    ...(run.model ? { model: run.model } : {}),
    status: run.status,
    background: run.background,
    turns: run.turns,
    allow: run.allow,
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    ...(run.activeTool ? { activeTool: run.activeTool } : {}),
    ...(run.stopReason ? { stopReason: run.stopReason } : {}),
    ...(run.childSessionId ? { sessionId: run.childSessionId } : {}),
    ...(run.text !== undefined ? { text: run.text } : {}),
    ...(run.error ? { error: run.error } : {}),
    provenance: run.provenance,
    ...(run.usage ? { usage: run.usage } : {}),
    ...(includeLogs ? { logs: run.logs.slice(-40) } : {}),
  };
}

export function subagentCreateCapability(workspace: Workspace, runtime: HarnessRuntime): Capability {
  return defineCapability({
    id: 'harness.subagent.create',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'none',
    description:
      'Create or update a named, Grantbound-scoped specialist subagent saved under .harness/agents/<name>/ and runnable via harness.subagent.run. Subagents receive attenuated, non-redelegable capability grants. Prefer fine-scoped lower-risk tools (web.search, web.fetch, workspace.list, workspace.git_status, workspace.git_diff, workspace.read, workspace.grep, workspace.glob) or a `profile` instead of workspace.bash/exec.',
    risk: 'high',
    sideEffects: ['filesystem_write'],
    reversibility: 'reversible',
    uiHints: { label: 'Create Subagent', group: 'subagents', previewFormat: 'json' },
    inputSchema: {
      type: 'object',
      required: ['name', 'prompt'],
      properties: {
        name: { type: 'string', description: 'Unique subagent name matching ^[a-zA-Z0-9_-]+$ (e.g. "web-researcher", "code-reviewer").' },
        prompt: { type: 'string', description: 'Focused system prompt defining this specialist subagent role and file ownership.' },
        profile: {
          type: 'string',
          enum: ['readonly', 'research', 'editor', 'builder'],
          description: 'Optional curated tool profile: "readonly" (workspace + git read), "research" (web.search, web.fetch + workspace read), "editor" (read/write/edit without shell), or "builder" (editor + workspace.bash).',
        },
        allow: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of capability IDs to delegate to this subagent (merged with `profile` if both given). Defaults to read-only inspection tools.',
        },
        displayName: { type: 'string', description: 'Optional human-friendly display label.' },
        model: { type: 'string', description: 'Optional default model ID or profile override for this subagent (e.g. "claude-haiku-4-5", "gpt-4o-mini").' },
      },
    },
    handler: async (input: unknown, context: ExecutionContext) => {
      const rec = asRecord(input);
      const name = str(rec, 'name').trim();
      const prompt = str(rec, 'prompt').trim();
      const displayName = str(rec, 'displayName').trim() || undefined;
      const model = str(rec, 'model').trim() || undefined;
      if (!name) throw new Error('SUBAGENT_NAME_REQUIRED');
      if (!prompt) throw new Error('SUBAGENT_PROMPT_REQUIRED');
      return validateAndCreateSubagent({
        workspace,
        runtime,
        context,
        name,
        prompt,
        allowRaw: rec.allow,
        profileRaw: rec.profile,
        displayName,
        model,
      });
    },
  });
}

export function subagentRunCapability(workspace: Workspace, runtime: HarnessRuntime): Capability {
  return defineCapability({
    id: 'harness.subagent.run',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'none',
    description:
      'Run a specialist subagent with attenuated Grantbound delegation grants (auto-revoked on completion). Pass inline `prompt` and `profile`/`allow` to run an ephemeral specialist in 1 step (set `persist: true` only to save it under .harness/agents/), or omit `prompt` to run an existing saved subagent. Supports `background: true` (the default in Studio GUI) to launch detached so the user can keep chatting without interrupting the subagent; use `harness.subagent.status` to check or await background results, and `harness.subagent.message` to steer or resume runs. Prefer fine-scoped lower-risk tools (`web.search`, `web.fetch`, `workspace.list`, `workspace.git_status`, `workspace.git_diff`, `workspace.git_log`, `workspace.read`, `workspace.grep`, `workspace.glob`) over `workspace.bash`/`workspace.exec`.',
    risk: 'high',
    sideEffects: ['process_spawn'],
    reversibility: 'irreversible',
    uiHints: { label: 'Spawn Subagent', group: 'subagents', previewFormat: 'json' },
    inputSchema: {
      type: 'object',
      required: ['name', 'goal'],
      properties: {
        name: { type: 'string', description: 'Subagent name matching ^[a-zA-Z0-9_-]+$ (existing or ephemeral inline when prompt is provided).' },
        goal: { type: 'string', description: 'Concrete task goal, owned file paths, and interface contracts for this subagent.' },
        prompt: { type: 'string', description: 'Optional specialist system prompt; if provided, runs ephemerally in 1 step without writing .harness/agents/ unless persist=true.' },
        profile: {
          type: 'string',
          enum: ['readonly', 'research', 'editor', 'builder'],
          description: 'Optional curated tool profile: "readonly" (workspace + git read), "research" (web.search, web.fetch + workspace read), "editor" (read/write/edit without shell), or "builder" (editor + workspace.bash).',
        },
        allow: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional delegated capabilities when creating inline (e.g. ["web.search","web.fetch","workspace.read","workspace.grep"]). Avoid granting workspace.bash unless shell commands are strictly required.',
        },
        background: {
          type: 'boolean',
          description: 'Run detached in the background so the main chat stays responsive and sending follow-up messages does not interrupt the subagent. Defaults to true in Studio GUI and false in CLI.',
        },
        persist: {
          type: 'boolean',
          description: 'When true alongside `prompt`, saves the subagent spec under .harness/agents/<name>/ for future sessions. Defaults to false (ephemeral).',
        },
        model: {
          type: 'string',
          description: 'Optional model ID or profile override for this subagent run (overrides saved spec model and parent default).',
        },
        worktree: {
          type: 'boolean',
          description: 'When true, create an isolated git worktree under .harness/worktrees/ for this subagent so edits do not collide with the main working tree (falls back gracefully if workspace is not a git repo).',
        },
        parentRunId: {
          type: 'string',
          description: 'Optional parent subagent runId for tracking hierarchical runs.',
        },
        maxTurns: { type: 'number', description: `Optional turn budget (default ${DEFAULT_SUBAGENT_MAX_TURNS}, cap ${DEFAULT_MAX_TURNS}).` },
        reasoningEffort: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description: 'Optional reasoning effort tier for this subagent (defaults to low for fast scoped work).',
        },
      },
    },
    handler: async (input: unknown, context: ExecutionContext) => {
      const rec = asRecord(input);
      const name = str(rec, 'name').trim();
      const goal = str(rec, 'goal').trim();
      const inlinePrompt = str(rec, 'prompt').trim();
      const persistInline = rec.persist === true;
      const requestedModel = str(rec, 'model').trim() || undefined;
      const wantWorktree = rec.worktree === true;
      const parentRunId = str(rec, 'parentRunId').trim() || undefined;
      const runInBackground = typeof rec.background === 'boolean'
        ? rec.background
        : Boolean(runtime.defaultSubagentBackground);
      const rawEffort = str(rec, 'reasoningEffort').trim().toLowerCase();
      const explicitEffort = rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high' ? rawEffort : undefined;
      if (!name) throw new Error('SUBAGENT_NAME_REQUIRED');
      if (!goal) throw new Error('SUBAGENT_GOAL_REQUIRED');
      const grantbound = runtime.grantbound;
      if (!grantbound) throw new Error('SUBAGENT_RUN_NO_CUP');
      const model = runtime.model ?? createModel({}, workspace.root);
      if (!model) throw new Error('SUBAGENT_RUN_NO_MODEL');
      const maxTurnsRaw = rec.maxTurns;
      const maxTurns = typeof maxTurnsRaw === 'number' && Number.isFinite(maxTurnsRaw) ? maxTurnsRaw : DEFAULT_SUBAGENT_MAX_TURNS;
      const rawSessionId = (context as Record<string, unknown>).sessionId;
      const ctxSessionId = typeof rawSessionId === 'string' && rawSessionId.length > 0 ? rawSessionId : undefined;
      const rawToolCallId = (context as Record<string, unknown>).toolCallId;
      const parentCallId = typeof rawToolCallId === 'string' && rawToolCallId.length > 0 ? rawToolCallId : undefined;
      const actorId = context.actorId ?? CODER_SUBJECT_ID;
      const parentSubject = makeSubject(
        actorId,
        { role: actorId === CODER_SUBJECT_ID ? 'coder' : 'subagent', workspaceId: workspace.root },
        true,
      );

      // 1-step inline spawn when `prompt` is provided (still enforces monotonic delegation & no recursive subagents).
      let inlineSpec: { spec: SubagentSpec; prompt: string } | undefined;
      let resolvedSpec: SubagentSpec;
      if (inlinePrompt) {
        if (!SUBAGENT_NAME_PATTERN.test(name)) {
          throw new Error(`INVALID_SUBAGENT_NAME: ${name} must match ${SUBAGENT_NAME_PATTERN.source}`);
        }
        if (persistInline) {
          const created = await validateAndCreateSubagent({
            workspace,
            runtime,
            context,
            name,
            prompt: inlinePrompt,
            allowRaw: rec.allow,
            profileRaw: rec.profile,
            model: requestedModel,
          });
          const now = new Date().toISOString();
          resolvedSpec = {
            id: created.id,
            name: created.name,
            ...(created.displayName ? { displayName: created.displayName } : {}),
            ...(created.model ? { model: created.model } : {}),
            allow: created.allow,
            createdAt: now,
            updatedAt: now,
          };
        } else {
          const allowList = await validateSubagentAllowList({
            workspace,
            runtime,
            context,
            allowRaw: rec.allow,
            profileRaw: rec.profile,
          });
          const now = new Date().toISOString();
          const ephemeralSpec: SubagentSpec = {
            id: subagentSubjectId(name),
            name,
            ...(requestedModel ? { model: requestedModel } : {}),
            allow: allowList,
            createdAt: now,
            updatedAt: now,
          };
          resolvedSpec = ephemeralSpec;
          inlineSpec = { spec: ephemeralSpec, prompt: `${inlinePrompt}\n` };
        }
      } else {
        const loaded = await loadSubagent(workspace, name);
        resolvedSpec = loaded.spec;
      }

      const effectiveModelName = requestedModel ?? resolvedSpec.model;

      const subResourceId = `subagent:${name}`;
      const subResource = grantbound.getResource(subResourceId);
      if (subResource) {
        const subAuth = await grantbound.authorize({
          subject: parentSubject,
          operation: 'execute',
          resource: subResource,
          purpose: context.purpose ?? 'coding',
          context: { channel: context.channel, workspace: workspace.root, provenance: context.provenance },
        });
        if (subAuth.effect !== 'allow') {
          throw new Error(`GB_NOT_AUTHORIZED:${subAuth.reasonCode}:${subResourceId}`);
        }
      }

      // Optional git worktree isolation
      let worktreePath: string | undefined;
      let worktreeNote: string | undefined;
      if (wantWorktree) {
        try {
          const wtSlug = `sub-${name}-${Date.now().toString(36)}`;
          const wt = await createWorktree(workspace.root, { name: wtSlug, signal: context.signal });
          worktreePath = wt.path;
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          worktreeNote = `Worktree isolation skipped (${reason}); running in main workspace root.`;
        }
      }

      const parentSessionKey = ctxSessionId ?? (typeof context.requestId === 'string' ? context.requestId : undefined);
      const childSessionId = randomUUID();
      const jobs = getJobManager(runtime);
      const { runId, controller } = jobs.createRun({
        name: resolvedSpec.name,
        displayName: resolvedSpec.displayName,
        subjectId: resolvedSpec.id,
        parentSessionId: ctxSessionId,
        parentCallId,
        parentRunId,
        childSessionId,
        worktreePath,
        model: effectiveModelName,
        goal,
        allow: resolvedSpec.allow,
        background: runInBackground,
      });

      if (inlineSpec) {
        rememberEphemeralPrompt(runId, inlineSpec.prompt);
      }
      if (worktreePath) {
        jobs.appendLog(runId, { kind: 'status', summary: `Isolated git worktree created at ${worktreePath}` });
      } else if (worktreeNote) {
        jobs.appendLog(runId, { kind: 'status', summary: worktreeNote });
      }

      const parentApprovalCb = lookupActiveApprovalCallback(grantbound, ctxSessionId);
      const approvalCallback = runtime.requestApproval && ctxSessionId
        ? (req: ApprovalRequest) =>
            runtime.requestApproval!(
              ctxSessionId,
              decorateSubagentApprovalRequest(req, resolvedSpec.name, runId, resolvedSpec.displayName),
              controller.signal,
            )
        : parentApprovalCb
          ? (req: ApprovalRequest) =>
              parentApprovalCb(decorateSubagentApprovalRequest(req, resolvedSpec.name, runId, resolvedSpec.displayName))
          : undefined;

      const emitSubProgress = (text: string, stream: 'stdout' | 'stderr' | 'status' = 'status') => {
        if (runInBackground || !context.onProgress || !text) return;
        context.onProgress({ stream, text });
      };

      // Default subagent workers to 'low' reasoning effort unless explicitly overridden programmatically
      // or via GRANTBOUND_SUBAGENT_REASONING_EFFORT (e.g. 'default', 'medium', 'high').
      const envEffort = (process.env.GRANTBOUND_SUBAGENT_REASONING_EFFORT ?? '').trim().toLowerCase();
      const reasoningEffort = explicitEffort ?? (envEffort || 'low');

      const executeSubagent = async () => {
        try {
          const result = await runNamedSubagent({
            workspace,
            name,
            goal,
            grantbound,
            model,
            modelName: effectiveModelName,
            worktreePath,
            childSessionId,
            parentSubject,
            store: runtime.store,
            checkpoints: runtime.checkpoints,
            secrets: runtime.secrets,
            runtime,
            hooks: runtime.hooks,
            maxTurns,
            inlineSpec,
            reasoningEffort,
            parentSessionId: parentSessionKey,
            initialProvenance: context.provenance,
            pollSteerMessages: () => jobs.drainSteer(runId),
            callbacks: {
              ...(approvalCallback ? { onApprovalRequired: approvalCallback } : {}),
              onTurnStart: turn => {
                jobs.appendLog(runId, { kind: 'status', summary: `Turn ${turn}` }, { turns: turn });
                emitSubProgress(`[${name}] turn ${turn}\n`, 'status');
              },
              onToolStart: call => {
                const summary = `${call.name}${summarizeCallArg(call.arguments)}`;
                jobs.appendLog(
                  runId,
                  { kind: 'tool_start', toolName: call.name, summary: `→ ${summary}` },
                  { activeTool: summary },
                );
                emitSubProgress(`[${name}] → ${summary}\n`, 'stdout');
              },
              onToolProgress: (_callId, chunk) => {
                if (typeof chunk.text === 'string' && chunk.text.trim()) {
                  const snippet = chunk.text.length > 240 ? `${chunk.text.slice(0, 240)}…` : chunk.text;
                  jobs.appendLog(runId, { kind: 'progress', summary: snippet.trim() });
                  emitSubProgress(`[${name}] ${snippet}${snippet.endsWith('\n') ? '' : '\n'}`, chunk.stream ?? 'stdout');
                }
              },
              onToolEnd: (call, receipt) => {
                jobs.appendLog(
                  runId,
                  {
                    kind: 'tool_end',
                    toolName: call.name,
                    status: receipt.status,
                    summary: `${receipt.status === 'succeeded' ? '✓' : '✗'} ${call.name} (${receipt.status})`,
                  },
                  { activeTool: undefined },
                );
                emitSubProgress(`[${name}] ✓ ${call.name} (${receipt.status})\n`, 'stdout');
              },
            },
            signal: controller.signal,
          });
          jobs.completeRun(runId, {
            childSessionId: result.sessionId,
            worktreePath: result.worktreePath ?? worktreePath,
            model: result.model ?? effectiveModelName,
            turns: result.turns,
            stopReason: result.stopReason,
            text: result.text,
            provenance: result.provenance ?? [],
            delegationIds: result.delegationIds,
            usage: result.usage,
          });
          return result;
        } catch (err) {
          jobs.failRun(runId, err);
          throw err;
        }
      };

      if (runInBackground) {
        // Detached execution: parent AbortSignal is intentionally NOT linked so sending another message
        // or stopping the main turn does not interrupt this background subagent.
        void executeSubagent().catch(() => {
          // Recorded on SubagentJobManager via failRun
        });
        return {
          runId,
          name: resolvedSpec.name,
          ...(resolvedSpec.displayName ? { displayName: resolvedSpec.displayName } : {}),
          ...(effectiveModelName ? { model: effectiveModelName } : {}),
          ...(worktreePath ? { worktreePath } : {}),
          ...(worktreeNote ? { worktreeNote } : {}),
          subjectId: resolvedSpec.id,
          status: 'running',
          background: true,
          allow: resolvedSpec.allow,
          parentRequestId: context.requestId,
          message: `Subagent "${resolvedSpec.name}" started in the background (runId: ${runId}). Use harness.subagent.status to check progress or wait for completion, or harness.subagent.message to steer it; users can inspect live progress in the Studio Subagents sidebar.${worktreeNote ? ` Note: ${worktreeNote}` : ''}`,
        };
      }

      // Foreground execution: link parent signal so cancelling an inline run cancels the child too.
      const onParentAbort = () => controller.abort();
      if (context.signal) {
        if (context.signal.aborted) {
          controller.abort();
        } else {
          context.signal.addEventListener('abort', onParentAbort, { once: true });
        }
      }
      try {
        emitSubProgress(`[${name}] starting subagent run…\n`, 'status');
        const result = await executeSubagent();
        emitSubProgress(`[${name}] finished in ${result.turns} turn(s) (${result.stopReason})\n`, 'status');
        return {
          runId,
          name: result.name,
          subjectId: result.subjectId,
          ...(effectiveModelName ? { model: effectiveModelName } : {}),
          ...(worktreePath ? { worktreePath } : {}),
          ...(worktreeNote ? { worktreeNote } : {}),
          status: result.stopReason === 'aborted' ? 'cancelled' : 'completed',
          background: false,
          text: result.text,
          turns: result.turns,
          stopReason: result.stopReason,
          sessionId: result.sessionId,
          delegationIds: result.delegationIds,
          provenance: result.provenance ?? [],
          ...(result.usage ? { usage: result.usage } : {}),
          parentRequestId: context.requestId,
        };
      } finally {
        context.signal?.removeEventListener('abort', onParentAbort);
      }
    },
  });
}

export function subagentMessageCapability(workspace: Workspace, runtime: HarnessRuntime): Capability {
  return defineCapability({
    id: 'harness.subagent.message',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'none',
    description:
      'Send a message to an existing subagent run: if the subagent is still running, queues a soft-steering instruction delivered before its next model turn; if it has completed/finished, resumes its child session with the follow-up prompt.',
    risk: 'medium',
    sideEffects: ['process_spawn'],
    reversibility: 'irreversible',
    uiHints: { label: 'Message Subagent', group: 'subagents', previewFormat: 'json' },
    inputSchema: {
      type: 'object',
      required: ['message'],
      properties: {
        runId: { type: 'string', description: 'Subagent runId to steer (if running) or resume (if completed/failed/cancelled).' },
        name: { type: 'string', description: 'Subagent name (matches latest run for this chat when runId is omitted).' },
        message: { type: 'string', description: 'Soft-steering instruction for a running subagent, or follow-up prompt to resume a completed subagent session.' },
        background: { type: 'boolean', description: 'When resuming a finished subagent, run detached in the background (defaults to the original run setting or runtime.defaultSubagentBackground).' },
        maxTurns: { type: 'number', description: `Optional turn budget when resuming (default ${DEFAULT_SUBAGENT_MAX_TURNS}, cap ${DEFAULT_MAX_TURNS}).` },
        model: { type: 'string', description: 'Optional model ID/profile override when resuming a finished subagent.' },
        reasoningEffort: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description: 'Optional reasoning effort override when resuming.',
        },
      },
    },
    handler: async (input: unknown, context: ExecutionContext) => {
      const rec = asRecord(input);
      const jobs = getJobManager(runtime);
      const rawSessionId = (context as Record<string, unknown>).sessionId;
      const ctxSessionId = typeof rawSessionId === 'string' && rawSessionId.length > 0 ? rawSessionId : undefined;
      const rawToolCallId = (context as Record<string, unknown>).toolCallId;
      const parentCallId = typeof rawToolCallId === 'string' && rawToolCallId.length > 0 ? rawToolCallId : undefined;
      const runId = str(rec, 'runId').trim();
      const name = str(rec, 'name').trim();
      const message = str(rec, 'message').trim();

      if (!message) throw new Error('SUBAGENT_MESSAGE_REQUIRED');
      if (!runId && !name) throw new Error('SUBAGENT_RUN_ID_OR_NAME_REQUIRED');

      const target = runId
        ? jobs.get(runId)
        : (jobs.findLatestByName(name, ctxSessionId) ?? jobs.findLatestByName(name));
      if (!target) {
        throw new Error(`SUBAGENT_RUN_NOT_FOUND:${runId || name}`);
      }

      // Case 1: Running subagent -> soft-steer via per-run steer queue
      if (target.status === 'running') {
        const queued = jobs.enqueueSteer(target.runId, message);
        return {
          mode: 'steer',
          queued,
          runId: target.runId,
          name: target.name,
          status: 'running',
          message: queued
            ? `Queued steering message for running subagent "${target.name}" (runId: ${target.runId}).`
            : `Failed to queue steering message for subagent "${target.name}" (runId: ${target.runId}).`,
        };
      }

      // Case 2: Completed/finished subagent -> resume childSessionId with follow-up prompt
      const grantbound = runtime.grantbound;
      if (!grantbound) throw new Error('SUBAGENT_RUN_NO_CUP');
      const model = runtime.model ?? createModel({}, workspace.root);
      if (!model) throw new Error('SUBAGENT_RUN_NO_MODEL');

      const actorId = context.actorId ?? CODER_SUBJECT_ID;
      const parentSubject = makeSubject(
        actorId,
        { role: actorId === CODER_SUBJECT_ID ? 'coder' : 'subagent', workspaceId: workspace.root },
        true,
      );

      // Re-validate delegated capabilities through Grantbound (no privilege escalation on resume)
      const allowList = await validateSubagentAllowList({
        workspace,
        runtime,
        context,
        allowRaw: target.allow,
      });

      const subResourceId = `subagent:${target.name}`;
      const subResource = grantbound.getResource(subResourceId);
      if (subResource) {
        const subAuth = await grantbound.authorize({
          subject: parentSubject,
          operation: 'execute',
          resource: subResource,
          purpose: context.purpose ?? 'coding',
          context: { channel: context.channel, workspace: workspace.root, provenance: context.provenance },
        });
        if (subAuth.effect !== 'allow') {
          throw new Error(`GB_NOT_AUTHORIZED:${subAuth.reasonCode}:${subResourceId}`);
        }
      }

      const requestedModel = str(rec, 'model').trim() || undefined;
      const effectiveModelName = requestedModel ?? target.model;
      const maxTurnsRaw = rec.maxTurns;
      const maxTurns = typeof maxTurnsRaw === 'number' && Number.isFinite(maxTurnsRaw) ? maxTurnsRaw : DEFAULT_SUBAGENT_MAX_TURNS;
      const runInBackground = typeof rec.background === 'boolean'
        ? rec.background
        : (target.background ?? Boolean(runtime.defaultSubagentBackground));
      const rawEffort = str(rec, 'reasoningEffort').trim().toLowerCase();
      const explicitEffort = rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high' ? rawEffort : undefined;
      const envEffort = (process.env.GRANTBOUND_SUBAGENT_REASONING_EFFORT ?? '').trim().toLowerCase();
      const reasoningEffort = explicitEffort ?? (envEffort || 'low');

      // Prefer saved spec if present on disk; otherwise reuse cached ephemeral prompt or reconstruct spec
      let inlineSpec: { spec: SubagentSpec; prompt: string } | undefined;
      let resolvedSpec: SubagentSpec;
      try {
        const loaded = await loadSubagent(workspace, target.name);
        resolvedSpec = {
          ...loaded.spec,
          allow: allowList,
          ...(effectiveModelName ? { model: effectiveModelName } : {}),
        };
      } catch {
        const now = new Date().toISOString();
        resolvedSpec = {
          id: subagentSubjectId(target.name),
          name: target.name,
          ...(target.displayName ? { displayName: target.displayName } : {}),
          ...(effectiveModelName ? { model: effectiveModelName } : {}),
          allow: allowList,
          createdAt: now,
          updatedAt: now,
        };
        const cachedPrompt = ephemeralPromptsByRunId.get(target.runId)
          ?? `You are specialist subagent "${target.name}". Continue from your prior work and address the follow-up request.\n`;
        inlineSpec = { spec: resolvedSpec, prompt: cachedPrompt };
      }

      const parentSessionKey = ctxSessionId ?? target.parentSessionId ?? (typeof context.requestId === 'string' ? context.requestId : undefined);
      const childSessionId = target.childSessionId?.trim() || randomUUID();
      const { runId: newRunId, controller } = jobs.createRun({
        name: resolvedSpec.name,
        displayName: resolvedSpec.displayName,
        subjectId: resolvedSpec.id,
        parentSessionId: ctxSessionId ?? target.parentSessionId,
        parentCallId,
        parentRunId: target.runId,
        childSessionId,
        worktreePath: target.worktreePath,
        model: effectiveModelName,
        goal: message,
        allow: resolvedSpec.allow,
        background: runInBackground,
      });

      if (inlineSpec) {
        rememberEphemeralPrompt(newRunId, inlineSpec.prompt);
      }

      const parentApprovalCb = lookupActiveApprovalCallback(grantbound, ctxSessionId);
      const approvalCallback = runtime.requestApproval && (ctxSessionId ?? target.parentSessionId)
        ? (req: ApprovalRequest) =>
            runtime.requestApproval!(
              (ctxSessionId ?? target.parentSessionId)!,
              decorateSubagentApprovalRequest(req, resolvedSpec.name, newRunId, resolvedSpec.displayName),
              controller.signal,
            )
        : parentApprovalCb
          ? (req: ApprovalRequest) =>
              parentApprovalCb(decorateSubagentApprovalRequest(req, resolvedSpec.name, newRunId, resolvedSpec.displayName))
          : undefined;

      const combinedProvenance = [...new Set([...(context.provenance ?? []), ...(target.provenance ?? [])])];

      const executeResume = async () => {
        try {
          const result = await runNamedSubagent({
            workspace,
            name: resolvedSpec.name,
            goal: message,
            grantbound,
            model,
            modelName: effectiveModelName,
            worktreePath: target.worktreePath,
            resumeSessionId: target.childSessionId,
            childSessionId,
            parentSubject,
            store: runtime.store,
            checkpoints: runtime.checkpoints,
            secrets: runtime.secrets,
            runtime,
            hooks: runtime.hooks,
            maxTurns,
            inlineSpec,
            reasoningEffort,
            parentSessionId: parentSessionKey,
            initialProvenance: combinedProvenance.length > 0 ? combinedProvenance : undefined,
            pollSteerMessages: () => jobs.drainSteer(newRunId),
            callbacks: {
              ...(approvalCallback ? { onApprovalRequired: approvalCallback } : {}),
              onTurnStart: turn => {
                jobs.appendLog(newRunId, { kind: 'status', summary: `Turn ${turn}` }, { turns: turn });
              },
              onToolStart: call => {
                const summary = `${call.name}${summarizeCallArg(call.arguments)}`;
                jobs.appendLog(
                  newRunId,
                  { kind: 'tool_start', toolName: call.name, summary: `→ ${summary}` },
                  { activeTool: summary },
                );
              },
              onToolEnd: (call, receipt) => {
                jobs.appendLog(
                  newRunId,
                  {
                    kind: 'tool_end',
                    toolName: call.name,
                    status: receipt.status,
                    summary: `${receipt.status === 'succeeded' ? '✓' : '✗'} ${call.name} (${receipt.status})`,
                  },
                  { activeTool: undefined },
                );
              },
            },
            signal: controller.signal,
          });
          jobs.completeRun(newRunId, {
            childSessionId: result.sessionId,
            worktreePath: result.worktreePath ?? target.worktreePath,
            model: result.model ?? effectiveModelName,
            turns: result.turns,
            stopReason: result.stopReason,
            text: result.text,
            provenance: result.provenance ?? [],
            delegationIds: result.delegationIds,
            usage: result.usage,
          });
          return result;
        } catch (err) {
          jobs.failRun(newRunId, err);
          throw err;
        }
      };

      if (runInBackground) {
        void executeResume().catch(() => {
          // Recorded on SubagentJobManager via failRun
        });
        return {
          mode: 'resume',
          runId: newRunId,
          parentRunId: target.runId,
          resumedFromRunId: target.runId,
          ...(target.childSessionId ? { resumedSessionId: target.childSessionId } : {}),
          name: resolvedSpec.name,
          ...(effectiveModelName ? { model: effectiveModelName } : {}),
          ...(target.worktreePath ? { worktreePath: target.worktreePath } : {}),
          subjectId: resolvedSpec.id,
          status: 'running',
          background: true,
          message: `Resumed subagent "${resolvedSpec.name}" in the background (runId: ${newRunId}, from: ${target.runId}).`,
        };
      }

      const onParentAbort = () => controller.abort();
      if (context.signal) {
        if (context.signal.aborted) {
          controller.abort();
        } else {
          context.signal.addEventListener('abort', onParentAbort, { once: true });
        }
      }
      try {
        const result = await executeResume();
        return {
          mode: 'resume',
          runId: newRunId,
          parentRunId: target.runId,
          resumedFromRunId: target.runId,
          ...(target.childSessionId ? { resumedSessionId: target.childSessionId } : {}),
          name: result.name,
          subjectId: result.subjectId,
          ...(effectiveModelName ? { model: effectiveModelName } : {}),
          ...(target.worktreePath ? { worktreePath: target.worktreePath } : {}),
          status: result.stopReason === 'aborted' ? 'cancelled' : 'completed',
          background: false,
          text: result.text,
          turns: result.turns,
          stopReason: result.stopReason,
          sessionId: result.sessionId,
          delegationIds: result.delegationIds,
          provenance: result.provenance ?? [],
          ...(result.usage ? { usage: result.usage } : {}),
        };
      } finally {
        context.signal?.removeEventListener('abort', onParentAbort);
      }
    },
  });
}

export function subagentStatusCapability(_workspace: Workspace, runtime: HarnessRuntime): Capability {
  return defineCapability({
    id: 'harness.subagent.status',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'none',
    description:
      'Inspect status, logs, and results of background or recent subagent runs. Pass `runId` (or `name`) to inspect one run, optionally with `wait: true` to wait for completion without blocking cancellation of the subagent itself, or omit both to list all runs for this chat.',
    risk: 'low',
    sideEffects: [],
    reversibility: 'reversible',
    uiHints: { label: 'Check Subagent Status', group: 'subagents', previewFormat: 'json' },
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Optional subagent runId returned by harness.subagent.run.' },
        name: { type: 'string', description: 'Optional subagent name (matches most recent run for this chat).' },
        wait: { type: 'boolean', description: 'When true alongside runId/name, wait up to timeoutMs for the subagent to complete.' },
        timeoutMs: { type: 'number', description: 'Optional wait timeout in milliseconds (default 30000, max 120000).' },
        includeLogs: { type: 'boolean', description: 'When true, include recent activity log entries (default false).' },
      },
    },
    handler: async (input: unknown, context: ExecutionContext) => {
      const rec = asRecord(input);
      const jobs = getJobManager(runtime);
      const rawSessionId = (context as Record<string, unknown>).sessionId;
      const ctxSessionId = typeof rawSessionId === 'string' && rawSessionId.length > 0 ? rawSessionId : undefined;
      const runId = str(rec, 'runId').trim();
      const name = str(rec, 'name').trim();
      const wait = rec.wait === true;
      const includeLogs = rec.includeLogs === true;
      const timeoutMs = typeof rec.timeoutMs === 'number' && Number.isFinite(rec.timeoutMs) ? rec.timeoutMs : 30_000;

      if (runId || name) {
        const target = runId
          ? jobs.get(runId)
          : (jobs.findLatestByName(name, ctxSessionId) ?? jobs.findLatestByName(name));
        if (!target) {
          throw new Error(`SUBAGENT_RUN_NOT_FOUND:${runId || name}`);
        }
        if (wait && target.status === 'running') {
          const waited = await jobs.waitFor(target.runId, { timeoutMs, signal: context.signal });
          if (waited) {
            return {
              ...summarizeRunForTool(waited.run, includeLogs),
              timedOut: waited.timedOut,
              waitAborted: waited.waitAborted,
            };
          }
        }
        return summarizeRunForTool(target, includeLogs);
      }

      const runs = jobs.list(ctxSessionId ? { parentSessionId: ctxSessionId } : undefined);
      const allProvenance = [...new Set(runs.flatMap(r => r.provenance))];
      return {
        total: runs.length,
        runningCount: runs.filter(r => r.status === 'running').length,
        provenance: allProvenance,
        runs: runs.map(r => summarizeRunForTool(r, includeLogs)),
      };
    },
  });
}

export function subagentCancelCapability(_workspace: Workspace, runtime: HarnessRuntime): Capability {
  return defineCapability({
    id: 'harness.subagent.cancel',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'none',
    description: 'Explicitly cancel a running background subagent by `runId` or `name`.',
    risk: 'low',
    sideEffects: [],
    reversibility: 'reversible',
    uiHints: { label: 'Cancel Subagent', group: 'subagents', previewFormat: 'json' },
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Subagent runId to cancel.' },
        name: { type: 'string', description: 'Subagent name to cancel (cancels latest running instance in this chat).' },
      },
    },
    handler: async (input: unknown, context: ExecutionContext) => {
      const rec = asRecord(input);
      const jobs = getJobManager(runtime);
      const rawSessionId = (context as Record<string, unknown>).sessionId;
      const ctxSessionId = typeof rawSessionId === 'string' && rawSessionId.length > 0 ? rawSessionId : undefined;
      const runId = str(rec, 'runId').trim();
      const name = str(rec, 'name').trim();
      if (!runId && !name) throw new Error('SUBAGENT_RUN_ID_OR_NAME_REQUIRED');

      let target = runId ? jobs.get(runId) : undefined;
      if (!target && name) {
        const running = jobs.list({ parentSessionId: ctxSessionId, name, status: 'running' })[0]
          ?? jobs.list({ name, status: 'running' })[0];
        target = running;
      }
      if (!target) {
        return { cancelled: false, reason: 'SUBAGENT_RUN_NOT_RUNNING_OR_NOT_FOUND' };
      }
      const cancelled = jobs.cancel(target.runId);
      return { cancelled, runId: target.runId, name: target.name };
    },
  });
}
