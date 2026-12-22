import {
  defineCapability,
  subject as makeSubject,
  type Capability,
  type ExecutionContext,
} from '@grantbound/core';
import { DEFAULT_MAX_TURNS } from './constants.js';
import { CODER_SUBJECT_ID } from './grantbound-store.js';
import { lookupActiveApprovalCallback } from './loop.js';
import { createModel } from './provider.js';
import { registerSubagentResource } from './resources.js';
import type { HarnessRuntime } from './runtime.js';
import { runNamedSubagent } from './run-subagent.js';
import { createSubagent, DEFAULT_SUBAGENT_ALLOW, subagentSubjectId, type SubagentSpec } from './subagent.js';
import type { Workspace } from './workspace.js';

const SUBAGENT_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const DEFAULT_SUBAGENT_MAX_TURNS = 30;

const FORBIDDEN_CHILD_CAPABILITIES = new Set<string>([
  'harness.subagent.create',
  'harness.subagent.run',
]);

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

function str(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === 'string' ? value : '';
}

async function validateSubagentAllowList(options: {
  workspace: Workspace;
  runtime: HarnessRuntime;
  context: ExecutionContext;
  allowRaw: unknown;
}): Promise<string[]> {
  const { workspace, runtime, context, allowRaw } = options;
  const grantbound = runtime.grantbound;
  if (!grantbound) throw new Error('SUBAGENT_CREATE_NO_CUP');

  const actorId = context.actorId ?? CODER_SUBJECT_ID;
  const parentSubject = makeSubject(
    actorId,
    { role: actorId === CODER_SUBJECT_ID ? 'coder' : 'subagent', workspaceId: workspace.root },
    true,
  );

  if (Array.isArray(allowRaw) && allowRaw.length > 0) {
    const cleaned = [...new Set(allowRaw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim()))];
    for (const capId of cleaned) {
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
    return cleaned;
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
  displayName?: string;
}): Promise<{ name: string; id: string; allow: string[]; displayName?: string }> {
  const { workspace, runtime, context, name, prompt, allowRaw, displayName } = options;
  const grantbound = runtime.grantbound;
  if (!grantbound) throw new Error('SUBAGENT_CREATE_NO_CUP');

  const allowList = await validateSubagentAllowList({ workspace, runtime, context, allowRaw });
  const spec = await createSubagent(workspace, {
    name,
    promptText: `${prompt}\n`,
    allow: allowList,
    displayName,
  });
  registerSubagentResource(grantbound, workspace, spec, runtime.store);
  return {
    name: spec.name,
    id: spec.id,
    allow: spec.allow,
    ...(spec.displayName ? { displayName: spec.displayName } : {}),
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
      'Create or update a named, Grantbound-scoped specialist subagent saved under .harness/agents/<name>/ and runnable via harness.subagent.run. Subagents receive attenuated, non-redelegable capability grants.',
    risk: 'high',
    sideEffects: ['filesystem_write'],
    reversibility: 'reversible',
    uiHints: { label: 'Create Subagent', group: 'subagents', previewFormat: 'json' },
    inputSchema: {
      type: 'object',
      required: ['name', 'prompt'],
      properties: {
        name: { type: 'string', description: 'Unique subagent name matching ^[a-zA-Z0-9_-]+$ (e.g. "backend-builder", "test-writer").' },
        prompt: { type: 'string', description: 'Focused system prompt defining this specialist subagent role and file ownership.' },
        allow: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of capability IDs to delegate to this subagent. Defaults to read-only inspection tools.',
        },
        displayName: { type: 'string', description: 'Optional human-friendly display label.' },
      },
    },
    handler: async (input: unknown, context: ExecutionContext) => {
      const rec = asRecord(input);
      const name = str(rec, 'name').trim();
      const prompt = str(rec, 'prompt').trim();
      const displayName = str(rec, 'displayName').trim() || undefined;
      if (!name) throw new Error('SUBAGENT_NAME_REQUIRED');
      if (!prompt) throw new Error('SUBAGENT_PROMPT_REQUIRED');
      return validateAndCreateSubagent({ workspace, runtime, context, name, prompt, allowRaw: rec.allow, displayName });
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
      'Run a specialist subagent in-process with attenuated Grantbound delegation grants (auto-revoked on completion). Pass inline `prompt` and `allow` to run an ephemeral specialist in 1 step (set `persist: true` only to save it under .harness/agents/), or omit `prompt` to run an existing saved subagent. Emitting multiple harness.subagent.run calls for distinct names in the same turn executes them in parallel.',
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
        allow: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional delegated capabilities when creating inline (e.g. ["workspace.read","workspace.write","workspace.edit","workspace.glob","workspace.grep","workspace.bash"]).',
        },
        persist: {
          type: 'boolean',
          description: 'When true alongside `prompt`, saves the subagent spec under .harness/agents/<name>/ for future sessions. Defaults to false (ephemeral).',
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
      const ctxSessionId = typeof rawSessionId === 'string' ? rawSessionId : undefined;
      const actorId = context.actorId ?? CODER_SUBJECT_ID;
      const parentSubject = makeSubject(
        actorId,
        { role: actorId === CODER_SUBJECT_ID ? 'coder' : 'subagent', workspaceId: workspace.root },
        true,
      );

      // 1-step inline spawn when `prompt` is provided (still enforces monotonic delegation & no recursive subagents).
      // Ephemeral by default so one-off parallel workers do not bloat .harness/agents/ and future system prompts.
      let inlineSpec: { spec: SubagentSpec; prompt: string } | undefined;
      if (inlinePrompt) {
        if (!SUBAGENT_NAME_PATTERN.test(name)) {
          throw new Error(`INVALID_SUBAGENT_NAME: ${name} must match ${SUBAGENT_NAME_PATTERN.source}`);
        }
        if (persistInline) {
          await validateAndCreateSubagent({
            workspace,
            runtime,
            context,
            name,
            prompt: inlinePrompt,
            allowRaw: rec.allow,
          });
        } else {
          const allowList = await validateSubagentAllowList({ workspace, runtime, context, allowRaw: rec.allow });
          const now = new Date().toISOString();
          const ephemeralSpec: SubagentSpec = {
            id: subagentSubjectId(name),
            name,
            allow: allowList,
            createdAt: now,
            updatedAt: now,
          };
          inlineSpec = { spec: ephemeralSpec, prompt: `${inlinePrompt}\n` };
        }
      }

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
      const parentApprovalCb = lookupActiveApprovalCallback(grantbound, ctxSessionId);
      const emitSubProgress = (text: string, stream: 'stdout' | 'stderr' | 'status' = 'status') => {
        if (!context.onProgress || !text) return;
        context.onProgress({ stream, text });
      };
      const summarizeCallArg = (rawArgs: string): string => {
        try {
          const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
          if (typeof parsed.path === 'string' && parsed.path) return ` ${parsed.path}`;
          if (typeof parsed.command === 'string' && parsed.command) {
            const cmd = parsed.command.length > 60 ? `${parsed.command.slice(0, 60)}…` : parsed.command;
            return `: ${cmd}`;
          }
          if (typeof parsed.pattern === 'string' && parsed.pattern) return ` "${parsed.pattern}"`;
        } catch { /* ignore */ }
        return '';
      };
      // Default subagent workers to 'low' reasoning effort unless explicitly overridden programmatically
      // or via GRANTBOUND_SUBAGENT_REASONING_EFFORT (e.g. 'default', 'medium', 'high').
      const envEffort = (process.env.GRANTBOUND_SUBAGENT_REASONING_EFFORT ?? '').trim().toLowerCase();
      const reasoningEffort = explicitEffort ?? (envEffort || 'low');
      emitSubProgress(`[${name}] starting subagent run…\n`, 'status');
      const result = await runNamedSubagent({
        workspace,
        name,
        goal,
        grantbound,
        model,
        parentSubject,
        store: runtime.store,
        checkpoints: runtime.checkpoints,
        secrets: runtime.secrets,
        maxTurns,
        inlineSpec,
        reasoningEffort,
        parentSessionId: ctxSessionId ?? (typeof context.requestId === 'string' ? context.requestId : undefined),
        initialProvenance: context.provenance,
        callbacks: {
          ...(parentApprovalCb ? { onApprovalRequired: parentApprovalCb } : {}),
          onTurnStart: turn => {
            emitSubProgress(`[${name}] turn ${turn}\n`, 'status');
          },
          onToolStart: call => {
            emitSubProgress(`[${name}] → ${call.name}${summarizeCallArg(call.arguments)}\n`, 'stdout');
          },
          onToolProgress: (_callId, chunk) => {
            if (typeof chunk.text === 'string' && chunk.text.trim()) {
              const snippet = chunk.text.length > 240 ? `${chunk.text.slice(0, 240)}…` : chunk.text;
              emitSubProgress(`[${name}] ${snippet}${snippet.endsWith('\n') ? '' : '\n'}`, chunk.stream ?? 'stdout');
            }
          },
          onToolEnd: (call, receipt) => {
            emitSubProgress(`[${name}] ✓ ${call.name} (${receipt.status})\n`, 'stdout');
          },
        },
        signal: context.signal,
      });
      emitSubProgress(`[${name}] finished in ${result.turns} turn(s) (${result.stopReason})\n`, 'status');
      return {
        name: result.name,
        subjectId: result.subjectId,
        text: result.text,
        turns: result.turns,
        stopReason: result.stopReason,
        sessionId: result.sessionId,
        delegationIds: result.delegationIds,
        provenance: result.provenance ?? [],
        ...(result.usage ? { usage: result.usage } : {}),
        parentRequestId: context.requestId,
      };
    },
  });
}
