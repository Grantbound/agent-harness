import './sqlite-warning.js';
import { randomBytes } from 'node:crypto';
import { denyByDefault, subject, type Grantbound, type ReceiptSink, type Subject } from '@grantbound/core';
import { CheckpointManager, type CheckpointManagerOptions } from './checkpoints.js';
import type { GrantboundStore } from './grantbound-store.js';
import {
  allowCapabilitiesFor,
  applyApprovalMode,
  installDefaultResourcePolicies,
  type ApprovalMode,
} from './grants.js';
import type { HarnessRuntime } from './runtime.js';
import { SecretManager } from './secrets.js';
import { SubagentJobManager } from './subagent-jobs.js';
import {
  subagentCancelCapability,
  subagentCreateCapability,
  subagentRunCapability,
  subagentStatusCapability,
} from './subagent-tool.js';
import { codingCapabilities } from './tools.js';
import { webCapabilities } from './web-tools.js';
import type { Workspace } from './workspace.js';

export type { HarnessRuntime } from './runtime.js';
export {
  GUARDED_CAPABILITIES,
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

  const capabilities = [
    ...codingCapabilities(workspace, store, runtime),
    ...webCapabilities(workspace, runtime),
    subagentCreateCapability(workspace, runtime),
    subagentRunCapability(workspace, runtime),
    subagentStatusCapability(workspace, runtime),
    subagentCancelCapability(workspace, runtime),
  ];
  for (const capability of capabilities) {
    grantbound.register(capability);
  }

  allowCapabilitiesFor(grantbound, coder.id, capabilities.map(c => c.id), { allowDelegate: true });
  installDefaultResourcePolicies(grantbound, coder.id, human.id);
  applyApprovalMode(grantbound, approvalMode, coder.id);
  secrets.registerSecretResources(grantbound);

  if (store) {
    store.attachCup(grantbound);
  }

  return { grantbound, coder, human, runtime };
}
