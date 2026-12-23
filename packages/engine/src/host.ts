import './sqlite-warning.js';
import { randomBytes } from 'node:crypto';
import { denyByDefault, subject, type Capability, type Grantbound, type ReceiptSink, type Subject } from '@grantbound/core';
import { CheckpointManager, type CheckpointManagerOptions } from './checkpoints.js';
import type { GrantboundStore } from './grantbound-store.js';
import {
  allowCapabilitiesFor,
  applyApprovalMode,
  installDefaultResourcePolicies,
  registerWorkflowModePolicyBuilder,
  type ApprovalMode,
} from './grants.js';
import { BackgroundTaskManager, registerBackgroundTaskCapabilities } from './bg-tasks.js';
import { BrowserSessionManager, registerBrowserCapabilities } from './browser-agent.js';
import { registerGitWorktreeCapabilities } from './git-worktrees.js';
import { registerCodeIntelCapabilities, type WorkspaceCodeIntelligence } from './lsp-client.js';
import { registerSkillResourceCapability } from './rules-hooks.js';
import type { HarnessRuntime } from './runtime.js';
import { AutomationScheduler, AutomationStore, registerScheduleCapabilities } from './scheduler.js';
import { SecretManager } from './secrets.js';
import { SubagentJobManager } from './subagent-jobs.js';
import {
  subagentCancelCapability,
  subagentCreateCapability,
  subagentMessageCapability,
  subagentRunCapability,
  subagentStatusCapability,
} from './subagent-tool.js';
import { registerSwarmBoardCapabilities, SwarmBoard } from './swarm-board.js';
import { registerTerminalCapabilities, TerminalSessionManager } from './terminal-pty.js';
import { codingCapabilities, type SandboxRlimits } from './tools.js';
import { webCapabilities } from './web-tools.js';
import {
  AskUserManager,
  buildWorkflowModePolicies,
  registerWorkflowCapabilities,
  WorkflowStateStore,
  type WorkflowCapabilitiesDeps,
} from './workflow-tools.js';
import type { Workspace } from './workspace.js';

registerWorkflowModePolicyBuilder(buildWorkflowModePolicies);

export type { HarnessRuntime } from './runtime.js';
export {
  APPROVAL_MODES,
  GUARDED_CAPABILITIES,
  EXTENDED_READONLY_CAPABILITIES,
  EXTENDED_MUTATING_CAPABILITIES,
  READONLY_MODE_CAPABILITIES,
  isReadOnlyMode,
  allowCapabilitiesFor,
  applyApprovalMode,
  applySessionApprovalMode,
  clearSessionApprovalMode,
  addAllowlistRule,
  installDefaultResourcePolicies,
  installSubagentResourcePolicies,
  type ApprovalMode,
} from './grants.js';

export const CODER_ID = 'agent:coder';
export const HUMAN_ID = 'user:local';

export function coderSubject(workspaceId: string): Subject {
  return subject(CODER_ID, { role: 'coder', workspaceId }, true);
}

export function humanSubject(id = HUMAN_ID, workspaceId?: string): Subject {
  return subject(id, { role: 'owner', ...(workspaceId ? { workspaceId } : {}) }, true);
}

export interface CreateHarnessCupOptions {
  receipts?: ReceiptSink;
  store?: GrantboundStore;
  secrets?: SecretManager;
  approvalMode?: ApprovalMode;
  confirmationKey?: string;
  osSandbox?: 'auto' | 'strict' | 'off';
  checkpointOptions?: CheckpointManagerOptions;
  defaultSubagentBackground?: boolean;
  /** When true, register all Wave 1 extended capability groups (git worktrees, browser, workflow, scheduler, code intel, bg tasks, persistent terminals/REPLs, skill resources, swarm board). */
  enableExtendedTools?: boolean;
  /** Optional browser session manager (passing this automatically registers browser.* capabilities). */
  browserManager?: BrowserSessionManager;
  /** Optional workflow dependencies (passing this automatically registers harness.plan.*, steps, ask_user, evaluator capabilities). */
  workflowDeps?: WorkflowCapabilitiesDeps;
  /** Optional automation scheduler (passing this automatically registers harness.schedule.* capabilities). */
  scheduler?: AutomationScheduler;
  /** Optional code intelligence facade (passing this automatically registers workspace.diagnostics/symbols/definition/references). */
  codeIntel?: WorkspaceCodeIntelligence;
  /** Optional background task manager (passing this automatically registers workspace.bg_* capabilities). */
  bgTasks?: BackgroundTaskManager;
  /** Optional persistent PTY terminal & REPL manager (passing this automatically registers workspace.terminal_* capabilities). */
  terminals?: TerminalSessionManager;
  /** Optional swarm board (passing this automatically registers harness.swarm.* capabilities). */
  swarmBoard?: SwarmBoard;
  /** Optional user-global skills directory (passing this automatically registers harness.skill.resource). */
  userSkillsDir?: string;
  /** Allow outbound network inside OS-sandboxed workspace.bash / workspace.exec runs (default: false). */
  allowNetwork?: boolean;
  /** Optional POSIX resource limits applied to workspace.bash / workspace.exec runs. */
  rlimits?: SandboxRlimits;
}

export function createHarnessCup(
  workspace: Workspace,
  receiptsOrOptions?: ReceiptSink | CreateHarnessCupOptions,
  legacyStore?: GrantboundStore,
): { grantbound: Grantbound; coder: Subject; human: Subject; runtime: HarnessRuntime } {
  const opts: CreateHarnessCupOptions =
    receiptsOrOptions && 'append' in receiptsOrOptions
      ? { receipts: receiptsOrOptions, store: legacyStore }
      : (receiptsOrOptions ?? { store: legacyStore });

  const store = opts.store ?? legacyStore;
  const receipts = opts.receipts ?? store?.receiptSink;
  const confirmationKey = opts.confirmationKey ?? store?.getOrCreateConfirmationKey?.() ?? randomBytes(32).toString('hex');
  const checkpoints = new CheckpointManager(store, opts.checkpointOptions);
  const secrets = opts.secrets ?? new SecretManager(workspace.root);
  const approvalMode = opts.approvalMode ?? 'autonomous';

  const runtime: HarnessRuntime = {
    store,
    checkpoints,
    secrets,
    approvalMode,
    osSandbox: opts.osSandbox ?? 'auto',
    subagentJobs: new SubagentJobManager(),
    defaultSubagentBackground: opts.defaultSubagentBackground ?? false,
  };

  const grantbound = denyByDefault({
    receipts,
    persistence: store?.persistence,
    confirmationKey,
    strictDelegation: true,
    maxCustomPolicyPriority: 49,
  });

  const coder = coderSubject(workspace.root);
  const human = humanSubject(HUMAN_ID, workspace.root);
  runtime.grantbound = grantbound;

  const coreCapabilities: Capability[] = [
    ...codingCapabilities(workspace, store, runtime, {
      allowNetwork: opts.allowNetwork,
      rlimits: opts.rlimits,
    }),
    ...webCapabilities(workspace, runtime),
    subagentCreateCapability(workspace, runtime),
    subagentRunCapability(workspace, runtime),
    subagentStatusCapability(workspace, runtime),
    subagentCancelCapability(workspace, runtime),
  ];
  for (const capability of coreCapabilities) {
    grantbound.register(capability);
  }

  const allCapabilityIds: string[] = coreCapabilities.map(c => c.id);
  const enableExtended = opts.enableExtendedTools === true;

  if (enableExtended) {
    const subMsgCap = subagentMessageCapability(workspace, runtime);
    grantbound.register(subMsgCap);
    allCapabilityIds.push(subMsgCap.id);

    const gitCaps = registerGitWorktreeCapabilities(grantbound, workspace, {
      installExternalInputGuardrails: true,
    });
    allCapabilityIds.push(...gitCaps.map(c => c.id));
  }

  if (enableExtended || opts.browserManager) {
    const browserManager = opts.browserManager ?? new BrowserSessionManager();
    const browserCaps = registerBrowserCapabilities(grantbound, browserManager);
    allCapabilityIds.push(...browserCaps.map(c => c.id));
  }

  if (enableExtended || opts.workflowDeps) {
    const workflowDeps: WorkflowCapabilitiesDeps = opts.workflowDeps
      ? {
          workspace,
          runtime,
          store,
          ...opts.workflowDeps,
        }
      : {
          workflowStore: new WorkflowStateStore(':memory:'),
          askUser: new AskUserManager(),
          workspace,
          runtime,
          store,
        };
    const workflowCaps = registerWorkflowCapabilities(grantbound, workflowDeps);
    allCapabilityIds.push(...workflowCaps.map(c => c.id));
  }

  if (enableExtended || opts.scheduler) {
    const scheduler = opts.scheduler ?? new AutomationScheduler({
      store: new AutomationStore(':memory:'),
      onTrigger: async () => ({ summary: 'scheduled trigger' }),
    });
    const scheduleCaps = registerScheduleCapabilities(grantbound, scheduler);
    allCapabilityIds.push(...scheduleCaps.map(c => c.id));
  }

  if (enableExtended || opts.codeIntel) {
    const codeIntelCaps = registerCodeIntelCapabilities(grantbound, workspace, opts.codeIntel, runtime);
    allCapabilityIds.push(...codeIntelCaps.map(c => c.id));
  }

  if (enableExtended || opts.bgTasks) {
    const bgTasks = opts.bgTasks ?? new BackgroundTaskManager({
      defaultCwd: workspace.root,
      redact: text => secrets.redactText(text),
      osSandbox: runtime.osSandbox,
      allowNetwork: opts.allowNetwork,
    });
    const bgCaps = registerBackgroundTaskCapabilities(grantbound, bgTasks, workspace);
    allCapabilityIds.push(...bgCaps.map(c => c.id));
  }

  if (enableExtended || opts.terminals) {
    const terminals = opts.terminals ?? new TerminalSessionManager(workspace, { secrets });
    const termCaps = registerTerminalCapabilities(grantbound, terminals, workspace, runtime);
    allCapabilityIds.push(...termCaps.map(c => c.id));
  }

  if (enableExtended || opts.userSkillsDir !== undefined) {
    const skillResCap = registerSkillResourceCapability(grantbound, workspace.root, opts.userSkillsDir);
    allCapabilityIds.push(skillResCap.id);
  }

  if (enableExtended || opts.swarmBoard) {
    const swarmBoard = opts.swarmBoard ?? new SwarmBoard({ dbPath: ':memory:' });
    const swarmCaps = registerSwarmBoardCapabilities(grantbound, swarmBoard, coder.id);
    allCapabilityIds.push(...swarmCaps.map(c => c.id));
  }

  const nonDelegableCaps = new Set<string>([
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
  const delegableIds = allCapabilityIds.filter(id => !nonDelegableCaps.has(id));
  const nonDelegableIds = allCapabilityIds.filter(id => nonDelegableCaps.has(id));
  allowCapabilitiesFor(grantbound, coder.id, delegableIds, { allowDelegate: true });
  if (nonDelegableIds.length > 0) {
    allowCapabilitiesFor(grantbound, coder.id, nonDelegableIds, { allowDelegate: false });
  }
  installDefaultResourcePolicies(grantbound, coder.id, human.id);
  applyApprovalMode(grantbound, approvalMode, coder.id);
  secrets.registerSecretResources(grantbound);

  if (store) {
    store.attachCup(grantbound);
  }

  return { grantbound, coder, human, runtime };
}
