import {
  conditions,
  previewChanges,
  requireConfirmation,
  requireHumanReview,
  type Grantbound,
  type DeclarativeCondition,
  type Operation,
  type Policy,
} from '@grantbound/core';
import type { BuildWorkflowModePoliciesOptions, WorkflowModeName } from './workflow-tools.js';
import { PROMPT_INJECTION_PROVENANCE } from './prompt-injection.js';

export type ApprovalMode = WorkflowModeName;

export const ALLOW_UNTRUSTED_EXTERNAL_MODE_FLAG = 'allow_untrusted_external' as const;

export const APPROVAL_MODES: readonly ApprovalMode[] = [
  'ask',
  'allowlist',
  'autonomous',
  'turbo',
  'plan',
  'explore',
  'debug',
] as const;

export function isReadOnlyMode(mode: ApprovalMode): boolean {
  return mode === 'plan' || mode === 'explore' || mode === 'debug';
}

export function isAutonomousOrTurboMode(mode: ApprovalMode | undefined): boolean {
  return mode === 'turbo' || mode === 'autonomous';
}

/**
 * Build declarative Grantbound context fields for an approval mode.
 * In `turbo` and `autonomous` modes, benign `untrusted_external` content does not trigger
 * approval cards — only detected `prompt_injection` (Priority 55) escalates to human review.
 */
export function modeContextFor(mode: ApprovalMode | undefined): Record<string, unknown> {
  if (!mode) return {};
  return isAutonomousOrTurboMode(mode)
    ? { approvalMode: mode, modeFlags: [ALLOW_UNTRUSTED_EXTERNAL_MODE_FLAG] }
    : { approvalMode: mode };
}

export const GUARDED_CAPABILITIES = [
  'workspace.write',
  'workspace.edit',
  'workspace.revert',
  'workspace.bash',
  'workspace.exec',
  'harness.subagent.create',
  'harness.subagent.run',
] as const;

export const EXTENDED_READONLY_CAPABILITIES = [
  'workspace.git_worktree_list',
  'workspace.diagnostics',
  'workspace.symbols',
  'workspace.definition',
  'workspace.references',
  'workspace.bg_status',
  'workspace.bg_output',
  'workspace.terminal_read',
  'workspace.terminal_list',
  'browser.screenshot',
  'browser.eval_dom',
  'browser.console_logs',
  'browser.network_logs',
  'harness.plan.write',
  'harness.plan.read',
  'harness.steps.update',
  'harness.ask_user',
  'harness.schedule.list',
  'harness.skill.resource',
  'harness.swarm.read',
  'harness.swarm.task_list',
] as const;

export const EXTENDED_MUTATING_CAPABILITIES = [
  'workspace.git_worktree_create',
  'workspace.git_worktree_remove',
  'workspace.git_worktree_merge',
  'workspace.git_stage',
  'workspace.git_commit',
  'workspace.git_branch',
  'workspace.bg_start',
  'workspace.bg_stop',
  'workspace.terminal_open',
  'workspace.terminal_write',
  'workspace.terminal_close',
  'browser.navigate',
  'browser.click',
  'browser.type',
  'harness.schedule.create',
  'harness.schedule.update',
  'harness.schedule.delete',
  'harness.evaluator.run',
  'harness.subagent.message',
  'harness.swarm.post',
  'harness.swarm.task_upsert',
] as const;

export const READONLY_MODE_CAPABILITIES = [
  'workspace.read',
  'workspace.list',
  'workspace.glob',
  'workspace.grep',
  'workspace.git_status',
  'workspace.git_diff',
  'workspace.git_log',
  'harness.artifact.read',
  'harness.features.read',
  'harness.memory.read',
  'harness.skill.read',
  'harness.audit.query',
  'harness.subagent.status',
  'harness.subagent.cancel',
  'web.search',
  'web.fetch',
  ...EXTENDED_READONLY_CAPABILITIES,
] as const;

export const ALL_MUTATING_CAPABILITIES: readonly string[] = [
  ...GUARDED_CAPABILITIES,
  ...EXTENDED_MUTATING_CAPABILITIES,
];

const DEBUG_MUTATING_CAPABILITIES: readonly string[] = ALL_MUTATING_CAPABILITIES.filter(
  capId => capId !== 'harness.evaluator.run',
);

export const EXTERNAL_INPUT_GUARDED_CAPABILITIES = [
  'workspace.bash',
  'workspace.exec',
  'workspace.write',
  'workspace.edit',
  'workspace.revert',
  'harness.subagent.create',
  'harness.subagent.run',
  'harness.memory.append_progress',
  'harness.memory.write_json',
  'harness.view.emit',
  'harness.audit.query',
  'web.fetch',
  'web.search',
  ...EXTENDED_MUTATING_CAPABILITIES,
] as const;

export type WorkflowModePolicyBuilder = (
  mode: WorkflowModeName,
  options?: BuildWorkflowModePoliciesOptions,
) => Policy[];

let workflowModePolicyBuilder: WorkflowModePolicyBuilder | undefined;

/**
 * Register the `buildWorkflowModePolicies` delegate from `./workflow-tools.js` without creating
 * an ESM circular-initialization TDZ against `GUARDED_CAPABILITIES`.
 */
export function registerWorkflowModePolicyBuilder(builder: WorkflowModePolicyBuilder): void {
  workflowModePolicyBuilder = builder;
}

function compileReadOnlyWorkflowPolicies(
  mode: 'plan' | 'explore' | 'debug',
  options: {
    subjectId: string;
    sessionId?: string;
    allowPriority: number;
    denyPriority: number;
  },
): Policy[] {
  const { subjectId, sessionId, allowPriority, denyPriority } = options;
  const mutatingCapabilities = mode === 'debug' ? DEBUG_MUTATING_CAPABILITIES : ALL_MUTATING_CAPABILITIES;
  const rawPrefix = sessionId
    ? `workflow-mode-${subjectId}-${sessionId}-`
    : `workflow-mode-${subjectId}-`;
  const targetPrefix = sessionId
    ? `session-mode-${subjectId}-${sessionId}-`
    : `mode-${subjectId}-`;

  if (workflowModePolicyBuilder) {
    const built = workflowModePolicyBuilder(mode, {
      subjectId,
      sessionId,
      readOnlyCapabilities: READONLY_MODE_CAPABILITIES,
      mutatingCapabilities,
      allowPriority,
      denyPriority,
    });
    return built.map(pol => ({
      ...pol,
      id: pol.id.startsWith(rawPrefix) ? `${targetPrefix}${pol.id.slice(rawPrefix.length)}` : pol.id,
      priority: Math.max(1, Math.min(49, Math.trunc(pol.priority))),
    }));
  }

  // Identical pure-Grantbound fallback when grants.ts is imported standalone without host.ts/workflow-tools.ts
  const conds: DeclarativeCondition[] | undefined = sessionId
    ? [{ field: 'context.sessionId', op: 'eq', value: sessionId }]
    : undefined;
  const policies: Policy[] = [];
  const readOnlyCaps = new Set<string>(READONLY_MODE_CAPABILITIES);
  if (mode === 'debug') {
    readOnlyCaps.add('harness.evaluator.run');
  }
  const allowOps: Operation[] = ['discover', 'inspect', 'execute'];
  for (const capId of readOnlyCaps) {
    policies.push({
      id: `${targetPrefix}allow-${capId}`,
      effect: 'allow',
      principal: { id: subjectId },
      operation: allowOps,
      resource: { id: capId },
      ...(conds ? { conditions: conds } : {}),
      obligations: [],
      priority: Math.max(1, Math.min(49, Math.trunc(allowPriority))),
    });
  }
  for (const capId of mutatingCapabilities) {
    policies.push({
      id: `${targetPrefix}deny-${capId}`,
      effect: 'deny',
      principal: { id: subjectId },
      operation: 'execute',
      resource: { id: capId },
      ...(conds ? { conditions: conds } : {}),
      priority: Math.max(1, Math.min(49, Math.trunc(denyPriority))),
    });
  }
  return policies;
}

/** Collect all guarded capabilities that apply to `subjectId`: always the core 7 GUARDED_CAPABILITIES, plus any EXTENDED_MUTATING_CAPABILITIES already granted to `subjectId`. */
function effectiveGuardedCapabilitiesFor(grantbound: Grantbound, subjectId: string): string[] {
  const result = new Set<string>(GUARDED_CAPABILITIES);
  const basePrefix = `${subjectId}-cap-`;
  const extendedMutatingSet = new Set<string>(EXTENDED_MUTATING_CAPABILITIES);
  for (const pol of grantbound.policy.list()) {
    if (pol.id.startsWith(basePrefix) && pol.effect === 'allow' && extendedMutatingSet.has(pol.resource.id)) {
      result.add(pol.resource.id);
    }
  }
  return [...result];
}

/** Collect all capabilities already granted to `subjectId` (never `**`), including guarded, extended, and mounted MCP tools. */
function allGrantedCapabilitiesFor(grantbound: Grantbound, subjectId: string): string[] {
  const result = new Set<string>(effectiveGuardedCapabilitiesFor(grantbound, subjectId));
  const basePrefix = `${subjectId}-cap-`;
  for (const pol of grantbound.policy.list()) {
    if (pol.id.startsWith(basePrefix) && pol.effect === 'allow') {
      result.add(pol.resource.id);
    }
  }
  return [...result];
}

/** Regex denying shell chaining/substitution/redirection/newline metacharacters in allowlisted commands. */
export const SAFE_SHELL_COMMAND_NO_METACHARS_REGEX = '^[^;&|`><\\r\\n]+$';
export const SAFE_SHELL_COMMAND_NO_SUBSHELL_REGEX = '^(?!.*\\$\\()';
/** Regex denying dangerous single-command exec/write/config-override flags in allowlisted shell prefixes. */
export const SAFE_SHELL_COMMAND_NO_DANGEROUS_FLAGS_REGEX =
  '^(?!.*(?:\\s|^)(?:-exec|--exec|--output(?:=|\\s)|--upload-pack(?:=|\\s)|--receive-pack(?:=|\\s)|--checkpoint-action(?:=|\\s)|-c\\s+core\\.|--config(?:=|\\s)|\\$\\{))';
/** Regex denying absolute paths and parent-directory (`..`) traversal segments in allowlisted paths. */
export const SAFE_RELATIVE_PATH_REGEX = '^(?!/)(?!.*(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$))';

const UNSAFE_SINGLE_TOKEN_ALLOWLIST_PREFIXES = new Set([
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'cmd', 'powershell', 'pwsh',
  'python', 'python3', 'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'lua',
  'npx', 'uvx', 'pipx', 'find', 'xargs', 'env', 'sudo', 'su', 'doas',
  'curl', 'wget', 'nc', 'ncat', 'socat', 'ssh', 'scp', 'rsync', 'tar', 'awk', 'sed',
  'git', 'npm', 'pnpm', 'yarn', 'docker', 'kubectl', 'cargo',
]);

/** Returns true if a proposed `workspace.bash` Always-Allow prefix is empty or an unsafe generic interpreter/wrapper. */
export function isUnsafeAllowlistCommandPrefix(prefix: string): boolean {
  const clean = prefix.trim();
  if (!clean) return true;
  const tokens = clean.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const firstBase = tokens[0]!.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase();
  if (tokens.length === 1 && UNSAFE_SINGLE_TOKEN_ALLOWLIST_PREFIXES.has(firstBase)) {
    return true;
  }
  return false;
}

/** Build declarative conditions for a safe `workspace.bash` command prefix rule without shell chaining metacharacters or exec flags. */
export function safeCommandPrefixConditions(prefix: string): DeclarativeCondition[] {
  return [
    conditions.inputPrefix('command', prefix),
    { field: 'input.command', op: 'regex', value: SAFE_SHELL_COMMAND_NO_METACHARS_REGEX },
    { field: 'input.command', op: 'regex', value: SAFE_SHELL_COMMAND_NO_SUBSHELL_REGEX },
    { field: 'input.command', op: 'regex', value: SAFE_SHELL_COMMAND_NO_DANGEROUS_FLAGS_REGEX },
  ];
}

/** Build declarative conditions for a safe workspace-relative path prefix rule without `..` traversal or leading `/`. */
export function safePathPrefixConditions(prefix: string): DeclarativeCondition[] {
  return [
    conditions.inputPrefix('path', prefix),
    { field: 'input.path', op: 'regex', value: SAFE_RELATIVE_PATH_REGEX },
  ];
}

/**
 * Register a Priority-55 system prompt-injection guardrail for a capability.
 * Always escalates to `human_review` in EVERY mode (including `turbo` and `autonomous`)
 * whenever `prompt_injection` provenance is detected in the session.
 */
export function installPromptInjectionGuardrailForCapability(grantbound: Grantbound, capabilityId: string): void {
  grantbound.policy.registerSystemPolicy({
    id: `prompt-injection-guard-${capabilityId}`,
    effect: 'escalate',
    principal: { type: 'agent' },
    operation: 'execute',
    resource: { id: capabilityId },
    conditions: [conditions.provenancePresent(PROMPT_INJECTION_PROVENANCE)],
    obligations: [requireHumanReview()],
    priority: 55,
  });
}

/**
 * Register system guardrails for a capability (including mounted MCP tools):
 * - Priority 50 (`external-input-guard-*`): escalates `untrusted_external` in interactive/restricted modes
 *   (skipped when `context.modeFlags` includes `allow_untrusted_external`, i.e. `turbo` / `autonomous`).
 * - Priority 55 (`prompt-injection-guard-*`): ALWAYS escalates detected `prompt_injection` in EVERY mode,
 *   including `turbo` and `autonomous`.
 */
export function installExternalInputGuardrailForCapability(grantbound: Grantbound, capabilityId: string): void {
  grantbound.policy.registerSystemPolicy({
    id: `external-input-guard-${capabilityId}`,
    effect: 'escalate',
    principal: { type: 'agent' },
    operation: 'execute',
    resource: { id: capabilityId },
    conditions: [
      conditions.provenancePresent('untrusted_external'),
      { field: 'context.modeFlags', op: 'absent', value: ALLOW_UNTRUSTED_EXTERNAL_MODE_FLAG },
    ],
    obligations: [requireHumanReview()],
    priority: 50,
  });
  installPromptInjectionGuardrailForCapability(grantbound, capabilityId);
}

/** Grant a subject discover/inspect/execute/delegate allow policies for a set of
 * capability ids. Deny-by-default ensures the subject gets nothing beyond
 * the ids passed here. */
export function allowCapabilitiesFor(
  grantbound: Grantbound,
  subjectId: string,
  capabilityIds: string[],
  options: { allowDelegate?: boolean; priority?: number } = {},
): void {
  const priority = options.priority ?? 10;
  const ops: Operation[] = options.allowDelegate
    ? ['discover', 'inspect', 'execute', 'delegate']
    : ['discover', 'inspect', 'execute'];
  for (const capabilityId of capabilityIds) {
    grantbound.policy.replace({
      id: `${subjectId}-cap-${capabilityId}`,
      effect: 'allow',
      principal: { id: subjectId },
      operation: ops,
      resource: { id: capabilityId },
      priority,
    });
  }
}

/** Install default Grantbound resource policies for the main coder and human owner. */
export function installDefaultResourcePolicies(grantbound: Grantbound, coderId: string, humanId = 'user:local'): void {
  // Main coder: discover/inspect/read/delegate on workspace artifacts, skills, subagents, views, and all memory/sessions
  const coderPatterns = ['artifact:file:**', 'memory:*', 'session:*', 'skill:*', 'subagent:*', 'view:*'];
  for (const pattern of coderPatterns) {
    const ops: Operation[] = pattern === 'subagent:*'
      ? ['discover', 'inspect', 'read', 'execute', 'delegate']
      : ['discover', 'inspect', 'read', 'delegate'];
    grantbound.policy.replace({
      id: `${coderId}-res-${pattern}`,
      effect: 'allow',
      principal: { id: coderId },
      operation: ops,
      resource: { id: pattern },
      priority: 10,
    });
  }

  // Human owner: full discover/inspect/read/execute/delegate on everything (system policy above maxCustomPolicyPriority)
  grantbound.policy.registerSystemPolicy({
    id: `${humanId}-owner-all`,
    effect: 'allow',
    principal: { id: humanId },
    operation: ['discover', 'inspect', 'read', 'create', 'update', 'delete', 'execute', 'share', 'delegate'],
    resource: { id: '**' },
    priority: 100,
  });

  // Information-flow external-input guardrail (`effect: 'escalate'`): if session context carries
  // untrusted external provenance, require explicit human_review before running shell, exec, file
  // mutations, memory/view writes, mounted MCP tools, or spawning subagents for ANY already-permitted agent.
  for (const capId of EXTERNAL_INPUT_GUARDED_CAPABILITIES) {
    installExternalInputGuardrailForCapability(grantbound, capId);
  }
}

/** Install least-privilege resource policies for a subagent: may read ONLY its own memory & sessions. */
export function installSubagentResourcePolicies(grantbound: Grantbound, subagentId: string): void {
  grantbound.policy.replace({
    id: `${subagentId}-own-memory`,
    effect: 'allow',
    principal: { id: subagentId },
    operation: ['discover', 'inspect', 'read'],
    resource: { id: `memory:${subagentId}` },
    priority: 10,
  });
  grantbound.policy.replace({
    id: `${subagentId}-own-sessions`,
    effect: 'allow',
    principal: { id: subagentId },
    operation: ['discover', 'inspect', 'read'],
    resource: { id: `session:${subagentId}:*` },
    priority: 10,
  });
}

/** Express workspace-default approval mode purely as Grantbound policies + obligations (no ad-hoc bypasses). */
export function applyApprovalMode(grantbound: Grantbound, mode: ApprovalMode, subjectId = 'agent:coder'): void {
  // Clear prior workspace-level mode policies (preserving any per-session overrides)
  const modePrefix = `mode-${subjectId}-`;
  const turboPrefix = `mode-turbo-${subjectId}`;
  const autonomousPrefix = `mode-autonomous-${subjectId}`;
  const workflowPrefix = `workflow-mode-${subjectId}-`;
  for (const pol of grantbound.policy.list()) {
    if (
      pol.id.startsWith(modePrefix)
      || pol.id === turboPrefix
      || pol.id.startsWith(`${turboPrefix}-`)
      || pol.id === autonomousPrefix
      || pol.id.startsWith(`${autonomousPrefix}-`)
    ) {
      grantbound.policy.remove(pol.id);
      continue;
    }
    if (pol.id.startsWith(workflowPrefix)) {
      const isSessionScoped = (pol.conditions ?? []).some(
        c => typeof c === 'object' && c !== null && 'field' in c && c.field === 'context.sessionId',
      );
      if (!isSessionScoped) {
        grantbound.policy.remove(pol.id);
      }
    }
  }

  if (mode === 'plan' || mode === 'explore' || mode === 'debug') {
    const policies = compileReadOnlyWorkflowPolicies(mode, {
      subjectId,
      allowPriority: 20,
      denyPriority: 27,
    });
    for (const pol of policies) {
      grantbound.policy.replace(pol);
    }
    return;
  }

  const guarded = effectiveGuardedCapabilitiesFor(grantbound, subjectId);

  if (mode === 'ask' || mode === 'allowlist') {
    for (const capId of guarded) {
      grantbound.policy.replace({
        id: `mode-${subjectId}-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        obligations: capId === 'workspace.write' || capId === 'workspace.edit'
          ? [previewChanges(), requireConfirmation('preview')]
          : [requireConfirmation('explicit')],
        priority: 20,
      });
    }
  } else if (mode === 'turbo') {
    // Workspace-default turbo allow without confirmation obligations for all already-granted capabilities
    // (never `**`, so unauthorized/restricted capabilities remain denied). Priority 20 beats MCP default
    // confirmation (15) while per-chat ask (28) and allowlist (22) override workspace turbo.
    const grantedCaps = allGrantedCapabilitiesFor(grantbound, subjectId);
    for (const capId of grantedCaps) {
      grantbound.policy.replace({
        id: `mode-turbo-${subjectId}-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        obligations: [],
        priority: 20,
      });
    }
  } else if (mode === 'autonomous') {
    // Workspace-default autonomous allow without confirmation obligations for all already-granted capabilities
    // (never `**`). Priority 18 beats MCP default confirmation (15) while per-chat ask (28) and allowlist (22)
    // still override workspace autonomous.
    const grantedCaps = allGrantedCapabilitiesFor(grantbound, subjectId);
    for (const capId of grantedCaps) {
      grantbound.policy.replace({
        id: `mode-autonomous-${subjectId}-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        obligations: [],
        priority: 18,
      });
    }
  }
}

/** Remove all per-session approval mode policies for a given chat sessionId. */
export function clearSessionApprovalMode(
  grantbound: Grantbound,
  sessionId: string,
  subjectId = 'agent:coder',
): void {
  const prefix = `session-mode-${subjectId}-${sessionId}-`;
  const workflowPrefix = `workflow-mode-${subjectId}-${sessionId}-`;
  for (const pol of grantbound.policy.list()) {
    if (pol.id.startsWith(prefix) || pol.id.startsWith(workflowPrefix)) {
      grantbound.policy.remove(pol.id);
    }
  }
}

/**
 * Express a per-chat approval mode purely as declarative Grantbound policies conditioned on
 * `context.sessionId === sessionId`, strictly below system guardrails (50+).
 *
 * Priority hierarchy:
 * - 10: base capability allow
 * - 15: MCP connector default confirmation policy (`mcp-confirm-*`)
 * - 18: workspace default `autonomous` mode (auto-allows all already-granted capabilities)
 * - 20: workspace default mode (`ask`, `allowlist`, `turbo`, and read-only workflow allow)
 * - 22: per-chat `allowlist` mode (asks unless matched by workspace allowlist [25] or chat allowlist [26])
 * - 25: persisted workspace allowlist rules
 * - 26: per-chat allowlist rules
 * - 27: workspace default `plan`/`explore`/`debug` mutating deny
 * - 28: per-chat `ask` mode (asks on every guarded capability, even if on allowlist) & per-chat read-only workflow allow
 * - 32: per-chat `turbo` mode (auto-allows all already-granted capabilities for subjectId)
 * - 35: per-chat `autonomous` mode (auto-allows all already-granted capabilities for subjectId)
 * - 36: per-chat `plan`/`explore`/`debug` mutating deny
 * - 50: external-input guardrail (escalates `untrusted_external` in interactive/restricted modes)
 * - 55: prompt-injection guardrail (ALWAYS escalates detected `prompt_injection` to `human_review` in every mode)
 */
export function applySessionApprovalMode(
  grantbound: Grantbound,
  sessionId: string,
  mode: ApprovalMode,
  subjectId = 'agent:coder',
): void {
  clearSessionApprovalMode(grantbound, sessionId, subjectId);
  const sessionCond: DeclarativeCondition = { field: 'context.sessionId', op: 'eq', value: sessionId };

  if (mode === 'plan' || mode === 'explore' || mode === 'debug') {
    const policies = compileReadOnlyWorkflowPolicies(mode, {
      subjectId,
      sessionId,
      allowPriority: 28,
      denyPriority: 36,
    });
    for (const pol of policies) {
      grantbound.policy.replace(pol);
    }
    return;
  }

  const guarded = effectiveGuardedCapabilitiesFor(grantbound, subjectId);

  if (mode === 'ask' || mode === 'allowlist') {
    const priority = mode === 'ask' ? 28 : 22;
    for (const capId of guarded) {
      grantbound.policy.replace({
        id: `session-mode-${subjectId}-${sessionId}-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        conditions: [sessionCond],
        obligations: capId === 'workspace.write' || capId === 'workspace.edit'
          ? [previewChanges(), requireConfirmation('preview')]
          : [requireConfirmation('explicit')],
        priority,
      });
    }
  } else if (mode === 'turbo') {
    // Scope strictly to capabilities already granted to subjectId (never '**')
    const grantedCaps = allGrantedCapabilitiesFor(grantbound, subjectId);
    for (const capId of grantedCaps) {
      grantbound.policy.replace({
        id: `session-mode-${subjectId}-${sessionId}-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        conditions: [sessionCond],
        obligations: [],
        priority: 32,
      });
    }
  } else if (mode === 'autonomous') {
    // Scope strictly to capabilities already granted to subjectId (never '**')
    const grantedCaps = allGrantedCapabilitiesFor(grantbound, subjectId);
    for (const capId of grantedCaps) {
      grantbound.policy.replace({
        id: `session-mode-${subjectId}-${sessionId}-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        conditions: [sessionCond],
        obligations: [],
        priority: 35,
      });
    }
  }
}

/** Add a declarative Grantbound allowlist rule (e.g. always allow `workspace.write` or `workspace.bash` with prefix `npm test`). */
export function addAllowlistRule(
  grantbound: Grantbound,
  options: {
    id: string;
    subjectId?: string;
    capabilityId: string;
    condition?: DeclarativeCondition;
    conditions?: DeclarativeCondition[];
    sessionId?: string;
    priority?: number;
  },
): void {
  const ruleConditions: DeclarativeCondition[] = [];
  if (options.condition) ruleConditions.push(options.condition);
  if (options.conditions) ruleConditions.push(...options.conditions);

  // Enforce metacharacter & traversal guards whenever prefix rules are installed on command/path inputs
  const hasCmdPrefix = ruleConditions.some(c => c.field === 'input.command' && c.op === 'prefix');
  if (hasCmdPrefix) {
    if (!ruleConditions.some(c => c.field === 'input.command' && c.op === 'regex' && c.value === SAFE_SHELL_COMMAND_NO_METACHARS_REGEX)) {
      ruleConditions.push({ field: 'input.command', op: 'regex', value: SAFE_SHELL_COMMAND_NO_METACHARS_REGEX });
    }
    if (!ruleConditions.some(c => c.field === 'input.command' && c.op === 'regex' && c.value === SAFE_SHELL_COMMAND_NO_SUBSHELL_REGEX)) {
      ruleConditions.push({ field: 'input.command', op: 'regex', value: SAFE_SHELL_COMMAND_NO_SUBSHELL_REGEX });
    }
  }
  const hasPathPrefix = ruleConditions.some(c => c.field === 'input.path' && c.op === 'prefix');
  if (hasPathPrefix) {
    if (!ruleConditions.some(c => c.field === 'input.path' && c.op === 'regex' && c.value === SAFE_RELATIVE_PATH_REGEX)) {
      ruleConditions.push({ field: 'input.path', op: 'regex', value: SAFE_RELATIVE_PATH_REGEX });
    }
  }

  if (options.sessionId) {
    ruleConditions.push({ field: 'context.sessionId', op: 'eq', value: options.sessionId });
  }
  grantbound.policy.replace({
    id: options.id,
    effect: 'allow',
    principal: { id: options.subjectId ?? 'agent:coder' },
    operation: 'execute',
    resource: { id: options.capabilityId },
    conditions: ruleConditions,
    obligations: [],
    priority: options.priority ?? (options.sessionId ? 26 : 25),
  });
}
