import type { Grantbound } from '@grantbound/core';
import type { CheckpointManager } from './checkpoints.js';
import type { GrantboundStore } from './grantbound-store.js';
import type { ApprovalMode } from './grants.js';
import type { ApprovalRequest, ApprovalResponse, LifecycleHooks } from './loop.js';
import type { LanguageModel } from './provider.js';
import type { AgentGeneratedView } from './resources.js';
import type { SecretManager } from './secrets.js';
import type { SubagentJobManager } from './subagent-jobs.js';
import type { WebToolNetworkOverrides } from './web-tools.js';

/** Shared bag so capabilities registered at Grantbound construction can see the
 * live grantbound instance, checkpoints, approval mode, secrets, and model. */
export interface HarnessRuntime {
  store?: GrantboundStore;
  model?: LanguageModel;
  grantbound?: Grantbound;
  checkpoints?: CheckpointManager;
  secrets?: SecretManager;
  approvalMode?: ApprovalMode;
  /** Optional live mode resolver (per-session in Studio server) so loops and subagents evaluate live mode context. */
  getApprovalMode?: (sessionId?: string) => ApprovalMode;
  osSandbox?: 'auto' | 'strict' | 'off';
  /** Active lifecycle hooks (e.g. blockedBashPatterns) propagated to subagents and evaluators. */
  hooks?: LifecycleHooks;
  /** Optional blocked shell/terminal input patterns enforced by workspace.terminal_write. */
  blockedBashPatterns?: Array<RegExp | string>;
  /** Canonical root paths of active isolated git worktrees authorized for subagent workspace resolution. */
  allowedWorktrees?: Set<string>;
  /** Whether the active workspace has been explicitly trusted by the user (gates hooks, stdio MCP, repo-local tsc, DB policies). */
  trusted?: boolean;
  onViewEmitted?: (view: AgentGeneratedView) => void;
  /** Live registry of foreground and background subagent runs. */
  subagentJobs?: SubagentJobManager;
  /** When true (e.g. Studio GUI), harness.subagent.run defaults to detached background execution unless background:false is passed. */
  defaultSubagentBackground?: boolean;
  /** Out-of-band approval callback so detached background subagents can still request human approval after the parent turn ends. */
  requestApproval?: (sessionId: string, req: ApprovalRequest, signal?: AbortSignal) => Promise<ApprovalResponse>;
  /** Optional network overrides (primarily for deterministic testing of web.fetch / web.search). */
  webOverrides?: WebToolNetworkOverrides;
}
