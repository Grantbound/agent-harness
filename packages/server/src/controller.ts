import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import {
  conditions,
  verifyReceiptChain,
  type AuthorizedView,
  type DeclarativeCondition,
  type Grantbound,
  type DelegationGrant,
  type MountedRemote,
  type Policy,
  type ProgressChunk,
  type Receipt,
  type Subject,
  type ViewInvalidationEvent,
} from '@grantbound/core';
import {
  addAllowlistRule,
  addRecentWorkspace,
  applyApprovalMode,
  applySessionApprovalMode,
  assertValidVarName,
  buildSystemPrompt,
  clearSessionApprovalMode,
  createDefaultHooks,
  createHarnessCup,
  createModel,
  createSubagent,
  deleteSubagent,
  deleteVoiceModel,
  detectVoicePrerequisites,
  ensureHarnessLayout,
  getVoiceConfigForModel,
  installVoiceModel,
  isMemoryPreviewTruncated,
  isNonForceablePreflightCode,
  listConfiguredModels,
  listSubagents,
  listVoiceModels,
  loadHarnessState,
  loadSubagent,
  loadUserConfig,
  modelProfileSecretName,
  mountSingleMcpServer,
  normalizeModelProfileId,
  normalizeThinkingLevel,
  openGrantboundStore,
  readMcpConfigFile,
  redactUserConfig,
  registerViewResource,
  registerWorkspaceResources,
  removeModelProfile,
  resolveModelConfig,
  runAgentLoop,
  runDoctor,
  safeCommandPrefixConditions,
  safePathPrefixConditions,
  saveUserConfig,
  SecretManager,
  SessionLog,
  setDefaultModelProfile,
  stripReasoning,
  THINKING_LEVELS,
  tokenizeCommandTemplate,
  transcribeAudio,
  upsertModelProfile,
  validateCliBinaryPath,
  validateMcpServerUrl,
  validateVoiceBinaryPath,
  validateVoiceEndpoint,
  VOICE_MODEL_CATALOG,
  Workspace,
  writeMcpConfigFile,
  type AgentGeneratedView,
  type ApprovalMode,
  type ApprovalRequest,
  type ApprovalResponse,
  type ChatMessage,
  type ChatMessageImage,
  type CheckpointManagerOptions,
  type CheckpointPreflightResult,
  type ConfiguredModelSummary,
  type DoctorReport,
  type GrantboundStore,
  type HarnessRuntime,
  type LanguageModel,
  type LoopResult,
  type McpServerConfig,
  type MessageAttachment,
  type ModelConfigOverrides,
  type ModelProfile,
  type ProviderKind,
  type SecretMetadata,
  type SecretScope,
  type SessionMeta,
  type SessionSummary,
  type SkillIndexEntry,
  type SubagentRunRecord,
  type SubagentSpec,
  type ThinkingLevel,
  type TranscribeResult,
  type UserConfig,
  type VoiceConfig,
  type VoiceInstallerOptions,
  type VoiceInstallProgress,
  type VoiceModelStatus,
  type VoicePrerequisites,
} from '@grantbound/harness-engine';

export type StreamLoopResult = Omit<LoopResult, 'messages'> & { messages?: ChatMessage[] };

export interface QueuedMessageDto {
  id: string;
  sessionId: string;
  prompt: string;
  attachments?: MessageAttachment[];
  approvalMode?: ApprovalMode;
  modelId?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  queuedAt: string;
}

export type WorkspaceFileKind = 'markdown' | 'csv' | 'code' | 'text' | 'image' | 'audio' | 'binary';

export interface WorkspaceFileReadResult {
  path: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
  mimeType: string;
  kind: WorkspaceFileKind;
  isBinary: boolean;
}

export type HarnessStreamEvent =
  | {
      type: 'session_started';
      sessionId: string;
      mode: ApprovalMode;
      modelId?: string;
      modelLabel?: string;
      thinkingLevel?: ThinkingLevel;
      prompt?: string;
      attachments?: MessageAttachment[];
      fromQueueId?: string;
    }
  | { type: 'text_delta'; sessionId: string; text: string }
  | { type: 'reasoning_delta'; sessionId: string; text: string }
  | { type: 'tool_start'; sessionId: string; callId: string; name: string; arguments: string }
  | { type: 'tool_progress'; sessionId: string; callId: string; chunk: ProgressChunk }
  | { type: 'tool_end'; sessionId: string; callId: string; name: string; receipt: Receipt; observation: string }
  | { type: 'approval_required'; sessionId: string; approval: ApprovalRequest }
  | { type: 'approval_resolved'; sessionId: string; requestId: string; approved: boolean }
  | { type: 'view_emitted'; view: AgentGeneratedView }
  | { type: 'view_dismissed'; viewId: string }
  | { type: 'view_invalidated'; event: ViewInvalidationEvent }
  | { type: 'queue_updated'; sessionId: string; queue: QueuedMessageDto[] }
  | { type: 'subagent_run_updated'; sessionId?: string; run: SubagentRunRecord }
  | { type: 'run_finished'; sessionId: string; result: StreamLoopResult; modelId?: string; modelLabel?: string; thinkingLevel?: ThinkingLevel }
  | { type: 'workspace_changed'; workspace: string; workspaceName: string; mode: ApprovalMode }
  | { type: 'error'; sessionId?: string; message: string };

export type PolicyCategory = 'capability' | 'guardrail' | 'resource' | 'mode' | 'allowlist' | 'custom';

export interface PolicyCatalogEntry {
  id: string;
  policy: Policy;
  active: boolean;
  builtIn: boolean;
  protected: boolean;
  category: PolicyCategory;
  label: string;
  description: string;
}

export interface AllowlistRuleDto {
  id: string;
  capabilityId: string;
  commandPrefix?: string;
  pathPrefix?: string;
  scope: 'workspace' | 'session';
  sessionId?: string;
  priority: number;
  persisted: boolean;
}

export interface ConnectorDto {
  name: string;
  url: string;
  headers: Record<string, string>;
  allow: string[];
  defaultConfirmation: 'none' | 'explicit' | 'human_review';
  enabled: boolean;
  description?: string;
  status: 'connected' | 'error' | 'disabled' | 'configured';
  tools: string[];
  error?: string;
  checkedAt?: string;
}

export interface SessionDetailDto {
  sessionId: string;
  title?: string;
  approvalMode: ApprovalMode;
  hasCustomMode: boolean;
  events: unknown[];
  queuedMessages?: QueuedMessageDto[];
  createdAt?: string;
  updatedAt?: string;
}

export interface MemorySnapshotDto {
  subject: string;
  memory: unknown;
  progress: string;
  subagentMemories: Array<{ subject: string; memory: unknown; progress: string }>;
}

export interface InstructionsSnapshotDto {
  agentsMd: string;
  systemPrompt: string;
  skills: SkillIndexEntry[];
}

export interface StudioSettingsDto {
  config: Record<string, unknown>;
  models: ConfiguredModelSummary[];
  defaultModelId?: string;
  thinkingLevels: readonly ThinkingLevel[];
  doctor: DoctorReport;
  recentWorkspaces: string[];
  activeModelConfigured: boolean;
  workspace: string;
  workspaceName: string;
  defaultMode: ApprovalMode;
  effectiveOsSandbox: 'auto' | 'strict' | 'off';
}

export interface ModelConnectionTestDto {
  ok: boolean;
  provider: ProviderKind | 'custom';
  model: string;
  baseUrl?: string;
  cliPath?: string;
  latencyMs: number;
  replyPreview?: string;
  error?: string;
  errorCode?: string;
}

export interface VoiceModelsSnapshotDto {
  models: VoiceModelStatus[];
  activeJob: VoiceInstallProgress | null;
  prerequisites: VoicePrerequisites;
}

interface ConnectorRuntimeStatus {
  status: 'connected' | 'error' | 'disabled' | 'configured';
  tools: string[];
  error?: string;
  checkedAt?: string;
}

interface PendingApproval {
  sessionId: string;
  request: ApprovalRequest;
  resolve: (res: ApprovalResponse) => void;
  detached?: boolean;
}

export interface ControllerOptions {
  workspaceDir: string;
  approvalMode?: ApprovalMode;
  model?: LanguageModel;
  osSandbox?: 'auto' | 'strict' | 'off';
  postEditCommand?: string;
  verifyOnStopCommand?: string;
  checkpointOptions?: CheckpointManagerOptions;
}

const VALID_MODES: ApprovalMode[] = ['autonomous', 'ask', 'allowlist', 'turbo'];
const CONNECTOR_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const PROTECTED_UI_ACTION_CAPABILITIES = new Set(['workspace.bash', 'workspace.exec', 'harness.subagent.create', 'harness.subagent.run']);

function isSystemProtectedPolicyId(id: string): boolean {
  return id.startsWith('external-input-guard-') || id.startsWith('taint-guard-') || id.endsWith('-owner-all');
}

const POLICY_CATEGORY_ORDER: Record<PolicyCategory, number> = {
  capability: 0,
  guardrail: 1,
  resource: 2,
  mode: 3,
  allowlist: 4,
  custom: 5,
};

const CAPABILITY_FRIENDLY_NAMES: Record<string, string> = {
  'workspace.read': 'Read File',
  'workspace.write': 'Write File',
  'workspace.edit': 'Edit File',
  'workspace.list': 'List Directory',
  'workspace.grep': 'Search Files',
  'workspace.glob': 'Find Files',
  'workspace.bash': 'Run Shell Command',
  'workspace.exec': 'Execute Script',
  'workspace.git_status': 'Git Status',
  'workspace.git_diff': 'Git Diff',
  'workspace.git_log': 'Git Log',
  'web.fetch': 'Fetch Web Page',
  'web.search': 'Search Web',
  'harness.subagent.create': 'Create Subagent',
  'harness.subagent.run': 'Delegate Subagent',
  'harness.subagent.status': 'Subagent Status',
  'harness.subagent.cancel': 'Cancel Subagent',
};

function friendlyTarget(id: string): string {
  return CAPABILITY_FRIENDLY_NAMES[id] ?? id;
}

function describePolicy(policy: Policy): { category: PolicyCategory; label: string; description: string } {
  const ops = Array.isArray(policy.operation) ? policy.operation.join(', ') : policy.operation;
  const principal = policy.principal;
  const principalLabel =
    principal && 'id' in principal && typeof principal.id === 'string'
      ? principal.id
      : principal && 'type' in principal && typeof principal.type === 'string'
        ? `any ${principal.type}`
        : principal && 'role' in principal && typeof principal.role === 'string'
          ? `role:${principal.role}`
          : 'subject';

  if (policy.id.startsWith('external-input-guard-')) {
    const capId = policy.resource.id;
    return {
      category: 'guardrail',
      label: `External-Input Guardrail: ${friendlyTarget(capId)}`,
      description: `Escalates ${capId} to explicit human review whenever untrusted external input enters the chat.`,
    };
  }
  if (policy.id.includes('-cap-')) {
    const capId = policy.resource.id;
    return {
      category: 'capability',
      label: `Tool Access: ${friendlyTarget(capId)}`,
      description: `Allows ${principalLabel} to ${ops} ${capId}.`,
    };
  }
  if (policy.id.endsWith('-owner-all')) {
    return {
      category: 'resource',
      label: `Owner Full Access (${principalLabel})`,
      description: `Grants local owner ${principalLabel} full control across all workspace capabilities and resources.`,
    };
  }
  if (policy.id.includes('-res-')) {
    return {
      category: 'resource',
      label: `Resource Access: ${policy.resource.id}`,
      description: `Allows ${principalLabel} to ${ops} matching ${policy.resource.id}.`,
    };
  }
  if (policy.id.startsWith('session-mode-') || policy.id.startsWith('mode-')) {
    const capId = policy.resource.id;
    const isSession = policy.id.startsWith('session-mode-');
    const requiresConfirm = (policy.obligations ?? []).length > 0;
    return {
      category: 'mode',
      label: `${isSession ? 'Chat' : 'Workspace'} Mode: ${friendlyTarget(capId)}`,
      description: requiresConfirm
        ? `Requires confirmation before ${principalLabel} executes ${capId}.`
        : `Auto-approves ${capId} without per-call confirmation (still subject to priority-50 guardrails).`,
    };
  }
  if (policy.id.startsWith('allowlist-')) {
    const capId = policy.resource.id;
    return {
      category: 'allowlist',
      label: `Allowlist: ${friendlyTarget(capId)}`,
      description: `Auto-allows ${capId} when matching its allowlist conditions.`,
    };
  }
  return {
    category: 'custom',
    label: policy.id,
    description: `${policy.effect === 'deny' ? 'Denies' : 'Allows'} ${principalLabel} to ${ops} on ${policy.resource.id}.`,
  };
}

function isValidMode(value: unknown): value is ApprovalMode {
  return typeof value === 'string' && VALID_MODES.includes(value as ApprovalMode);
}

function isDeclarativeCondition(c: unknown): c is DeclarativeCondition {
  return Boolean(c && typeof c === 'object' && 'field' in c && 'op' in c);
}

function parseAllowlistPolicy(policy: Policy): AllowlistRuleDto | null {
  if (!policy.id.startsWith('allowlist-') || policy.effect !== 'allow') return null;
  const conds = (policy.conditions ?? []).filter(isDeclarativeCondition);
  const cmdCond = conds.find(c => c.field === 'input.command' && c.op === 'prefix' && typeof c.value === 'string');
  const pathCond = conds.find(c => c.field === 'input.path' && c.op === 'prefix' && typeof c.value === 'string');
  const sessCond = conds.find(c => c.field === 'context.sessionId' && c.op === 'eq' && typeof c.value === 'string');
  const scope: 'workspace' | 'session' = sessCond ? 'session' : 'workspace';
  return {
    id: policy.id,
    capabilityId: policy.resource.id,
    commandPrefix: cmdCond ? String(cmdCond.value) : undefined,
    pathPrefix: pathCond ? String(pathCond.value) : undefined,
    scope,
    sessionId: sessCond ? String(sessCond.value) : undefined,
    priority: policy.priority,
    persisted: scope === 'workspace',
  };
}

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MiB per attachment
const MAX_ATTACHMENTS_PER_MESSAGE = 8;
const MAX_ATTACHMENT_INLINE_TEXT_BYTES = 48 * 1024;
const MAX_MESSAGE_INLINE_TEXT_BYTES = 128 * 1024;
const MAX_RAW_WORKSPACE_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB cap for raw download/preview
const ATTACHMENT_ID_REGEX = /^att_[a-f0-9-]{8,64}$/;
const SAFE_RASTER_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx']);
const CSV_EXTS = new Set(['.csv', '.tsv']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac']);
const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.php', '.sh', '.bash', '.zsh', '.sql', '.json', '.jsonl',
  '.yaml', '.yml', '.toml', '.xml', '.html', '.htm', '.css', '.scss', '.less', '.vue', '.svelte',
  '.astro', '.graphql', '.proto', '.prisma', '.tf', '.dockerfile', '.ini', '.conf', '.cfg', '.diff', '.patch',
]);
const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/tsx; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.zip': 'application/zip',
};

function detectRasterImageMime(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return 'image/gif';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

function sanitizeAttachmentName(raw: string): string {
  const base = basename(String(raw ?? '').replace(/\\/g, '/').replace(/\0/g, '').trim());
  const cleaned = base
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return cleaned || 'attachment.bin';
}

function inferMimeForPath(relPath: string, fallbackMime?: string): string {
  const ext = extname(relPath).toLowerCase();
  if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext]!;
  if (fallbackMime && /^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/.test(fallbackMime.split(';')[0]?.trim() ?? '')) {
    return fallbackMime.split(';')[0]!.trim().toLowerCase();
  }
  return 'application/octet-stream';
}

function classifyWorkspaceFileKind(relPath: string, isBinary: boolean, mimeType: string): WorkspaceFileKind {
  const ext = extname(relPath).toLowerCase();
  const baseMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (SAFE_RASTER_IMAGE_MIMES.has(baseMime)) return 'image';
  if (AUDIO_EXTS.has(ext) || baseMime.startsWith('audio/')) return 'audio';
  if (isBinary) return 'binary';
  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (CSV_EXTS.has(ext)) return 'csv';
  if (CODE_EXTS.has(ext)) return 'code';
  return 'text';
}

interface QueuedMessageRecord extends QueuedMessageDto {
  attachmentIds?: string[];
  maxTurns?: number;
}

/**
 * Transport-agnostic headless controller (shared seam for HTTP/SSE, MCP, TUI, and future ACP).
 */
export class HarnessSessionController {
  readonly workspace: Workspace;
  readonly store: GrantboundStore;
  readonly grantbound: Grantbound;
  readonly coder: Subject;
  readonly human: Subject;
  readonly runtime: HarnessRuntime;

  private approvalMode: ApprovalMode;
  private model?: LanguageModel;
  private readonly hasInjectedModel: boolean;
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly queuedMessages = new Map<string, QueuedMessageRecord[]>();
  private readonly pendingImmediateDispatch = new Map<string, QueuedMessageRecord>();
  private readonly sessionModes = new Map<string, ApprovalMode>();
  private readonly connectorStatuses = new Map<string, ConnectorRuntimeStatus>();
  private readonly mountedConnectors = new Map<string, MountedRemote>();
  private readonly builtInPolicies = new Map<string, Policy>();
  private readonly removedPolicies = new Map<string, Policy>();
  private voiceInstallJob: VoiceInstallProgress | null = null;
  private voiceInstallAbort: AbortController | null = null;
  private readonly listeners = new Set<(event: HarnessStreamEvent) => void>();
  private readonly views: AgentGeneratedView[] = [];
  private readonly unsubView: () => void;
  private readonly unsubSubagentJobs?: () => void;
  private postEditCommand?: string;
  private verifyOnStopCommand?: string;
  private defaultMaxTurns?: number;
  private contextWindow?: number;

  private constructor(
    workspace: Workspace,
    store: GrantboundStore,
    grantbound: Grantbound,
    coder: Subject,
    human: Subject,
    runtime: HarnessRuntime,
    approvalMode: ApprovalMode,
    model: LanguageModel | undefined,
    hasInjectedModel: boolean,
    postEditCommand?: string,
    verifyOnStopCommand?: string,
    defaultMaxTurns?: number,
    contextWindow?: number,
  ) {
    this.workspace = workspace;
    this.store = store;
    this.grantbound = grantbound;
    this.coder = coder;
    this.human = human;
    this.runtime = runtime;
    this.approvalMode = approvalMode;
    this.model = model;
    this.hasInjectedModel = hasInjectedModel;
    this.postEditCommand = postEditCommand;
    this.verifyOnStopCommand = verifyOnStopCommand;
    this.defaultMaxTurns = defaultMaxTurns;
    this.contextWindow = contextWindow;
    this.runtime.model = model;
    this.runtime.onViewEmitted = view => {
      const existingIdx = this.views.findIndex(v => v.id === view.id);
      if (existingIdx >= 0) {
        this.views[existingIdx] = view;
      } else {
        this.views.push(view);
      }
      void this.store.saveView?.(view).catch(() => {});
      this.emit({ type: 'view_emitted', view });
    };
    this.runtime.requestApproval = (sessionId, req, signal) =>
      this.enqueueApproval(sessionId, req, signal, true);
    this.unsubView = this.grantbound.subscribeView(event => {
      this.emit({ type: 'view_invalidated', event });
    });
    this.unsubSubagentJobs = this.runtime.subagentJobs?.subscribe(run => {
      this.emit({
        type: 'subagent_run_updated',
        ...(run.parentSessionId ? { sessionId: run.parentSessionId } : {}),
        run,
      });
    });
  }

  private enqueueApproval(
    sessionId: string,
    req: ApprovalRequest,
    signal?: AbortSignal,
    detached = false,
  ): Promise<ApprovalResponse> {
    return new Promise<ApprovalResponse>(resolve => {
      if (signal?.aborted) {
        resolve({ approved: false, reason: detached ? 'Subagent cancelled' : 'Session cancelled' });
        return;
      }
      const onAbort = () => {
        if (this.pendingApprovals.delete(req.requestId)) {
          this.emit({ type: 'approval_resolved', sessionId, requestId: req.requestId, approved: false });
          resolve({ approved: false, reason: detached ? 'Subagent cancelled' : 'Session cancelled' });
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingApprovals.set(req.requestId, {
        sessionId,
        request: req,
        detached,
        resolve: res => {
          signal?.removeEventListener('abort', onAbort);
          resolve(res);
        },
      });
      this.emit({ type: 'approval_required', sessionId, approval: req });
    });
  }

  static async create(options: ControllerOptions): Promise<HarnessSessionController> {
    const workspace = new Workspace(options.workspaceDir);
    await workspace.ensureRoot();
    await ensureHarnessLayout(workspace);
    const store = openGrantboundStore(workspace);
    await store.ready;
    const userCfg = await loadUserConfig().catch(() => ({} as UserConfig));
    const mode = options.approvalMode ?? 'ask';
    const { grantbound, coder, human, runtime } = createHarnessCup(workspace, {
      store,
      approvalMode: mode,
      osSandbox: options.osSandbox ?? 'auto',
      defaultSubagentBackground: true,
      ...(options.checkpointOptions ? { checkpointOptions: options.checkpointOptions } : {}),
    });
    // Snapshot all default built-in policies before hydrating user/persisted policies
    const initialBuiltIns = grantbound.policy.list();

    await grantbound.hydrate();

    // AH-C4: Never allow persisted workspace DB policies to override built-in policies or Priority-50 guardrails,
    // strip `system` from all custom hydrated policies, and clamp untrusted hydrated policies to priority <= 40.
    const HYDRATED_POLICY_PRIORITY_MAX = 40;
    const builtInById = new Map(initialBuiltIns.map(p => [p.id, p]));
    for (const pol of grantbound.policy.list()) {
      const builtIn = builtInById.get(pol.id);
      if (builtIn) {
        if (builtIn.system) grantbound.policy.registerSystemPolicy(builtIn);
        else grantbound.policy.replace(builtIn);
        continue;
      }
      if (isSystemProtectedPolicyId(pol.id)) {
        grantbound.policy.remove(pol.id);
        continue;
      }
      const { system: _strippedSystem, ...cleanPol } = pol;
      const clampedPriority = typeof cleanPol.priority === 'number' && Number.isFinite(cleanPol.priority)
        ? Math.min(cleanPol.priority, HYDRATED_POLICY_PRIORITY_MAX)
        : 25;
      grantbound.policy.replace({ ...cleanPol, priority: clampedPriority });
    }
    // Re-register any built-in policy that hydration might have omitted
    for (const builtIn of initialBuiltIns) {
      if (builtIn.system) grantbound.policy.registerSystemPolicy(builtIn);
      else grantbound.policy.replace(builtIn);
    }

    await registerWorkspaceResources(grantbound, workspace, store);

    const model = options.model ?? createModel(undefined, workspace.root);
    const controller = new HarnessSessionController(
      workspace,
      store,
      grantbound,
      coder,
      human,
      runtime,
      mode,
      model,
      Boolean(options.model),
      options.postEditCommand ?? userCfg.postEditCommand,
      options.verifyOnStopCommand ?? userCfg.verifyOnStopCommand,
      userCfg.maxTurns,
      userCfg.contextWindow,
    );

    for (const pol of initialBuiltIns) {
      controller.builtInPolicies.set(pol.id, pol);
    }

    // Hydrate persisted generative views from SQLite
    const savedViews = await store.listViews?.().catch(() => []) ?? [];
    for (const view of savedViews) {
      controller.views.push(view);
      registerViewResource(grantbound, view, coder.id);
    }

    // Hydrate per-chat approval modes from SQLite so chat policies survive restarts
    const savedSessions = await store.listSessions(coder.id).catch(() => []);
    for (const sess of savedSessions) {
      if (sess.approvalMode && isValidMode(sess.approvalMode)) {
        controller.sessionModes.set(sess.runId, sess.approvalMode);
        applySessionApprovalMode(grantbound, sess.runId, sess.approvalMode, coder.id);
        controller.syncBuiltInPoliciesByPrefix(`session-mode-${coder.id}-${sess.runId}-`);
      }
    }

    // Mount workspace MCP connectors and track their live connection status (never silently exfiltrate secrets on startup)
    await controller.reloadConnectors({ startup: true }).catch(() => {});

    // Record workspace in recent projects list (non-fatal)
    await addRecentWorkspace(workspace.root).catch(() => {});

    return controller;
  }

  private syncBuiltInPoliciesByPrefix(prefix: string): void {
    for (const id of [...this.builtInPolicies.keys()]) {
      if (id.startsWith(prefix)) this.builtInPolicies.delete(id);
    }
    for (const id of [...this.removedPolicies.keys()]) {
      if (id.startsWith(prefix)) this.removedPolicies.delete(id);
    }
    for (const pol of this.grantbound.policy.list()) {
      if (pol.id.startsWith(prefix)) {
        this.builtInPolicies.set(pol.id, pol);
      }
    }
  }

  private emit(event: HarnessStreamEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* ignore listener failure */ }
    }
  }

  subscribe(listener: (event: HarnessStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  getMode(sessionId?: string): ApprovalMode {
    if (sessionId) {
      const override = this.sessionModes.get(sessionId);
      if (override) return override;
    }
    return this.approvalMode;
  }

  setMode(mode: ApprovalMode, sessionId?: string): void {
    if (sessionId) {
      this.sessionModes.set(sessionId, mode);
      applySessionApprovalMode(this.grantbound, sessionId, mode, this.coder.id);
      this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${sessionId}-`);
      void this.store.upsertSessionMeta(this.coder.id, sessionId, { approvalMode: mode }).catch(() => {});
      return;
    }
    this.approvalMode = mode;
    this.runtime.approvalMode = mode;
    applyApprovalMode(this.grantbound, mode, this.coder.id);
    this.syncBuiltInPoliciesByPrefix(`mode-${this.coder.id}-`);
    this.syncBuiltInPoliciesByPrefix(`mode-turbo-${this.coder.id}`);
  }

  async getAuthorizedView(
    subjectKind: 'coder' | 'human' = 'coder',
    goal?: string,
    sessionId?: string,
  ): Promise<AuthorizedView> {
    const sub = subjectKind === 'human' ? this.human : this.coder;
    return this.grantbound.project({
      subject: sub,
      goal,
      context: {
        purpose: 'coding',
        channel: 'gui',
        workspace: this.workspace.root,
        ...(sessionId ? { sessionId } : {}),
      },
    });
  }

  listPolicies(): Policy[] {
    return this.grantbound.policy.list();
  }

  listPolicyCatalog(): PolicyCatalogEntry[] {
    const activePolicies = this.grantbound.policy.list();
    const activeById = new Map<string, Policy>(activePolicies.map(p => [p.id, p]));
    const allIds = new Set<string>([
      ...activeById.keys(),
      ...this.builtInPolicies.keys(),
      ...this.removedPolicies.keys(),
    ]);

    const entries: PolicyCatalogEntry[] = [];
    for (const id of allIds) {
      const activePol = activeById.get(id);
      const pol = activePol ?? this.removedPolicies.get(id) ?? this.builtInPolicies.get(id);
      if (!pol) continue;
      const meta = describePolicy(pol);
      entries.push({
        id: pol.id,
        policy: pol,
        active: Boolean(activePol),
        builtIn: this.builtInPolicies.has(id),
        protected: isSystemProtectedPolicyId(pol.id) || Boolean(pol.system),
        category: meta.category,
        label: meta.label,
        description: meta.description,
      });
    }

    entries.sort((a, b) => {
      const catDiff = POLICY_CATEGORY_ORDER[a.category] - POLICY_CATEGORY_ORDER[b.category];
      if (catDiff !== 0) return catDiff;
      return a.id.localeCompare(b.id);
    });
    return entries;
  }

  async addPolicy(policy: Policy, persist = false): Promise<void> {
    if (
      !policy
      || typeof policy !== 'object'
      || typeof policy.id !== 'string'
      || !policy.id.trim()
      || (policy.effect !== 'allow' && policy.effect !== 'deny' && policy.effect !== 'escalate')
      || !policy.principal
      || typeof policy.principal !== 'object'
      || (!policy.operation || (typeof policy.operation !== 'string' && !Array.isArray(policy.operation)))
      || !policy.resource
      || typeof policy.resource.id !== 'string'
      || !policy.resource.id.trim()
      || typeof policy.priority !== 'number'
      || !Number.isFinite(policy.priority)
    ) {
      throw new Error('INVALID_POLICY: id, effect, principal, operation, resource.id, and finite priority are required');
    }
    const existingBuiltIn = this.builtInPolicies.get(policy.id);
    if (isSystemProtectedPolicyId(policy.id) || existingBuiltIn?.system) {
      throw new Error(`SYSTEM_POLICY_PROTECTED: cannot modify system guardrail or owner policy "${policy.id}"`);
    }
    // Protect Priority-50 system guardrails: unconditionally clamp priority <= 40 and strip system flag
    const { system: _strippedSystem, ...cleanPol } = policy;
    const safePolicy: Policy = cleanPol.priority > 40 ? { ...cleanPol, priority: 40 } : cleanPol;
    this.grantbound.policy.replace(safePolicy);
    this.removedPolicies.delete(safePolicy.id);
    if (persist && this.store.persistence.savePolicy) {
      await this.store.persistence.savePolicy(safePolicy);
    }
  }

  async removePolicy(policyId: string): Promise<boolean> {
    const existing = this.grantbound.policy.list().find(p => p.id === policyId);
    if (isSystemProtectedPolicyId(policyId) || existing?.system) {
      throw new Error(`SYSTEM_POLICY_PROTECTED: cannot delete system guardrail or owner policy "${policyId}"`);
    }
    const removed = this.grantbound.policy.remove(policyId);
    if (removed && existing) {
      this.removedPolicies.set(policyId, existing);
    }
    if (this.store.persistence.deletePolicy) {
      await this.store.persistence.deletePolicy(policyId);
    }
    return removed;
  }

  async restorePolicy(policyId: string): Promise<Policy | null> {
    const existing = this.grantbound.policy.list().find(p => p.id === policyId);
    if (existing) {
      this.removedPolicies.delete(policyId);
      return existing;
    }
    const candidate = this.removedPolicies.get(policyId) ?? this.builtInPolicies.get(policyId);
    if (!candidate) return null;
    if (isSystemProtectedPolicyId(candidate.id) || candidate.system) {
      this.grantbound.policy.registerSystemPolicy(candidate);
      this.removedPolicies.delete(candidate.id);
      return candidate;
    }
    const parsedAllowlist = parseAllowlistPolicy(candidate);
    const shouldPersist = parsedAllowlist ? parsedAllowlist.scope === 'workspace' : false;
    await this.addPolicy(candidate, shouldPersist);
    return candidate;
  }

  async restoreDefaultPolicies(): Promise<number> {
    const activeIds = new Set(this.grantbound.policy.list().map(p => p.id));
    let restored = 0;
    for (const [id, pol] of this.builtInPolicies) {
      if (!activeIds.has(id)) {
        if (isSystemProtectedPolicyId(id) || pol.system) {
          this.grantbound.policy.registerSystemPolicy(pol);
        } else {
          this.grantbound.policy.replace(pol);
        }
        this.removedPolicies.delete(id);
        restored += 1;
      }
    }
    return restored;
  }

  // ---- First-class Allowlist Rules CRUD (compiled 100% into Grantbound policies) ----

  listAllowlistRules(): AllowlistRuleDto[] {
    const out: AllowlistRuleDto[] = [];
    for (const pol of this.grantbound.policy.list()) {
      const parsed = parseAllowlistPolicy(pol);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  async upsertAllowlistRule(input: {
    id?: string;
    capabilityId: string;
    commandPrefix?: string;
    pathPrefix?: string;
    scope?: 'workspace' | 'session';
    sessionId?: string;
  }): Promise<AllowlistRuleDto> {
    const capabilityId = input.capabilityId.trim();
    if (!capabilityId) {
      throw new Error('capabilityId is required');
    }
    const scope: 'workspace' | 'session' = input.scope === 'session' ? 'session' : 'workspace';
    const sessionId = scope === 'session' ? input.sessionId?.trim() : undefined;
    if (scope === 'session' && !sessionId) {
      throw new Error('sessionId is required for session-scoped allowlist rules');
    }
    const existingId = input.id?.trim();
    const existingIsSessionId = Boolean(existingId && existingId.startsWith('allowlist-session-'));
    const scopeMatchesPrefix = Boolean(
      existingId && existingId.startsWith('allowlist-') && ((scope === 'session') === existingIsSessionId),
    );
    const ruleId = scopeMatchesPrefix
      ? existingId!
      : `${scope === 'session' ? 'allowlist-session' : 'allowlist'}-${capabilityId}-${randomUUID().slice(0, 8)}`;

    // If editing an existing rule whose scope changed, cleanly remove the old ID (memory + persistence)
    if (existingId && existingId !== ruleId) {
      this.grantbound.policy.remove(existingId);
      this.removedPolicies.delete(existingId);
      if (this.store.persistence.deletePolicy) {
        await this.store.persistence.deletePolicy(existingId);
      }
    } else if (existingId && scope === 'session' && this.store.persistence.deletePolicy) {
      await this.store.persistence.deletePolicy(existingId);
    }

    const ruleConds: DeclarativeCondition[] = [];
    const cmdPrefix = input.commandPrefix?.trim();
    const pathPrefix = input.pathPrefix?.trim();
    if (cmdPrefix) {
      ruleConds.push(...safeCommandPrefixConditions(cmdPrefix));
    }
    if (pathPrefix) {
      ruleConds.push(...safePathPrefixConditions(pathPrefix));
    }

    addAllowlistRule(this.grantbound, {
      id: ruleId,
      subjectId: this.coder.id,
      capabilityId,
      conditions: ruleConds,
      sessionId,
    });

    const added = this.grantbound.policy.list().find(p => p.id === ruleId);
    if (scope === 'workspace' && added && this.store.persistence.savePolicy) {
      await this.store.persistence.savePolicy(added);
    }

    return {
      id: ruleId,
      capabilityId,
      commandPrefix: cmdPrefix || undefined,
      pathPrefix: pathPrefix || undefined,
      scope,
      sessionId,
      priority: added?.priority ?? (scope === 'session' ? 26 : 25),
      persisted: scope === 'workspace',
    };
  }

  async deleteAllowlistRule(ruleId: string): Promise<boolean> {
    if (!ruleId.startsWith('allowlist-')) return false;
    return this.removePolicy(ruleId);
  }

  // ---- Receipts, Resources, Delegations, Subagents, Skills, Workspace Files & Views ----

  listReceipts(): Receipt[] {
    return this.store.receiptSink.all();
  }

  async listReceiptsBySession(sessionId: string): Promise<Receipt[]> {
    const cleanSid = sessionId.trim();
    if (!cleanSid) return this.listReceipts();
    const receiptIds = new Set<string>();
    try {
      const { rows } = await this.store.client.query<{ event: string }>(
        'select event from harness_sessions where run_id = ? order by seq asc',
        [cleanSid],
      );
      for (const row of rows) {
        try {
          const ev = JSON.parse(row.event) as { receiptId?: string };
          if (typeof ev.receiptId === 'string' && ev.receiptId) {
            receiptIds.add(ev.receiptId);
          }
        } catch { /* ignore malformed row */ }
      }
    } catch { /* ignore */ }
    if (this.runtime.checkpoints) {
      const cps = await this.runtime.checkpoints.listBySession(cleanSid).catch(() => []);
      for (const cp of cps) {
        if (cp.receiptId) receiptIds.add(cp.receiptId);
      }
    }
    return this.listReceipts().filter(r => receiptIds.has(r.id));
  }

  verifyReceipts() {
    return this.store.receiptSink.verifyChain
      ? this.store.receiptSink.verifyChain()
      : verifyReceiptChain(this.listReceipts());
  }

  async preflightReverseReceipt(receiptId: string, options?: { force?: boolean }): Promise<CheckpointPreflightResult> {
    if (!this.runtime.checkpoints) {
      return { ok: false, code: 'CHECKPOINT_NOT_FOUND', message: 'CHECKPOINTS_NOT_ENABLED' };
    }
    const reversedReceiptIds = new Set(this.listReceipts().filter(r => Boolean(r.reversedAt)).map(r => r.id));
    return this.runtime.checkpoints.preflightRevert(this.workspace, receiptId, {
      force: options?.force,
      reversedReceiptIds,
    });
  }

  async getReceipt(receiptId: string): Promise<Receipt | undefined> {
    const mirrored = this.store.receiptSink.all().find(r => r.id === receiptId);
    const persisted = await this.store.persistence.receiptById?.(receiptId).catch(() => undefined);
    if (mirrored && persisted?.reversedAt && !mirrored.reversedAt) {
      mirrored.reversedAt = persisted.reversedAt;
    }
    return mirrored ?? persisted;
  }

  async reverseReceipt(receiptId: string, options?: { force?: boolean }): Promise<Receipt> {
    const rev = await this.grantbound.reverse(receiptId, {
      subject: this.human,
      context: {
        channel: 'gui',
        purpose: 'reverse',
        ...(options?.force ? { force: true } : {}),
      },
    });
    if (rev.status === 'succeeded') {
      const mirrored = this.store.receiptSink.all().find(r => r.id === receiptId);
      if (mirrored) {
        const persisted = await this.store.persistence.receiptById?.(receiptId).catch(() => undefined);
        mirrored.reversedAt = persisted?.reversedAt ?? mirrored.reversedAt ?? rev.createdAt ?? new Date().toISOString();
      }
    }
    return rev;
  }

  async reverseSession(
    sessionId: string,
    options?: { force?: boolean },
  ): Promise<{
    ok: boolean;
    sessionId: string;
    reversed: Receipt[];
    reversedReceiptIds: string[];
    conflicts: Array<{
      receiptId: string;
      path?: string;
      code: string;
      message: string;
      newerReceiptIds?: string[];
      gitBranchRecorded?: string;
      gitBranchCurrent?: string;
    }>;
    warnings: Array<{
      receiptId: string;
      path?: string;
      code: 'GIT_HEAD_CHANGED';
      gitHeadBefore?: string;
      gitHeadCurrent?: string;
    }>;
    irreversibleActions: Array<{ receiptId?: string; capability: string; at?: string }>;
  }> {
    const allReceipts = this.listReceipts();
    const byId = new Map(allReceipts.map(r => [r.id, r]));
    const reversedReceiptIds = new Set(allReceipts.filter(r => Boolean(r.reversedAt)).map(r => r.id));

    // Collect any irreversible shell actions recorded in this session (works for both parent and subagent sessions)
    const irreversibleActions: Array<{ receiptId?: string; capability: string; at?: string }> = [];
    try {
      const { rows } = await this.store.client.query<{ event: string }>(
        'select event from harness_sessions where run_id = ? order by seq asc',
        [sessionId],
      );
      for (const row of rows) {
        try {
          const ev = JSON.parse(row.event) as { kind?: string; name?: string; receiptId?: string; status?: string; at?: string };
          if (ev.kind === 'tool' && ev.status === 'succeeded' && (ev.name === 'workspace.bash' || ev.name === 'workspace.exec')) {
            irreversibleActions.push({ receiptId: ev.receiptId, capability: ev.name, at: ev.at });
          }
        } catch { /* ignore malformed row */ }
      }
    } catch { /* ignore */ }

    const checkpoints = this.runtime.checkpoints ? await this.runtime.checkpoints.listBySession(sessionId) : [];
    const targetReceipts: Receipt[] = [];
    const seen = new Set<string>();
    for (const cp of checkpoints) {
      if (!cp.receiptId || seen.has(cp.receiptId)) continue;
      const r = byId.get(cp.receiptId);
      if (!r || r.status !== 'succeeded' || r.reversibleBy !== 'workspace.revert' || r.reversedAt) continue;
      seen.add(cp.receiptId);
      targetReceipts.push(r);
    }
    // Strict LIFO order (newest receipt first)
    targetReceipts.sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0) || b.createdAt.localeCompare(a.createdAt));

    const conflicts: Array<{
      receiptId: string;
      path?: string;
      code: string;
      message: string;
      newerReceiptIds?: string[];
      gitBranchRecorded?: string;
      gitBranchCurrent?: string;
    }> = [];
    const warnings: Array<{
      receiptId: string;
      path?: string;
      code: 'GIT_HEAD_CHANGED';
      gitHeadBefore?: string;
      gitHeadCurrent?: string;
    }> = [];

    // All-or-nothing dry-run preflight across every receipt in LIFO order before mutating any file
    if (this.runtime.checkpoints) {
      const simulatedFiles = new Map<string, { exists: boolean; content?: string }>();
      const simReversed = new Set(reversedReceiptIds);
      for (const r of targetReceipts) {
        const check = await this.runtime.checkpoints.preflightRevert(this.workspace, r.id, {
          force: options?.force,
          simulatedFiles,
          reversedReceiptIds: simReversed,
        });
        if (!check.ok) {
          conflicts.push({
            receiptId: r.id,
            path: check.checkpoint?.path,
            code: check.code ?? 'PREFLIGHT_FAILED',
            message: check.message ?? 'Cannot safely undo receipt',
            ...(check.newerReceiptIds?.length ? { newerReceiptIds: check.newerReceiptIds } : {}),
            ...(check.gitBranchRecorded ? { gitBranchRecorded: check.gitBranchRecorded } : {}),
            ...(check.gitBranchCurrent ? { gitBranchCurrent: check.gitBranchCurrent } : {}),
          });
        } else {
          simReversed.add(r.id);
          if (check.gitHeadChanged) {
            warnings.push({
              receiptId: r.id,
              path: check.checkpoint?.path,
              code: 'GIT_HEAD_CHANGED',
              gitHeadBefore: check.gitHeadBefore,
              gitHeadCurrent: check.gitHeadCurrent,
            });
          }
        }
      }
    }

    const hasNonForceableConflict = conflicts.some(c => isNonForceablePreflightCode(c.code));
    if (hasNonForceableConflict || (conflicts.length > 0 && !options?.force)) {
      return { ok: false, sessionId, reversed: [], reversedReceiptIds: [], conflicts, warnings: [], irreversibleActions };
    }

    const reversed: Receipt[] = [];
    const reversedOriginals: string[] = [];
    for (const r of targetReceipts) {
      const rev = await this.reverseReceipt(r.id, options);
      reversed.push(rev);
      if (rev.status === 'succeeded') {
        reversedOriginals.push(r.id);
      }
    }
    return {
      ok: true,
      sessionId,
      reversed,
      reversedReceiptIds: reversedOriginals,
      conflicts: [],
      warnings,
      irreversibleActions,
    };
  }

  listResources() {
    return this.grantbound.listResources().map(r => ({
      id: r.id,
      type: r.type,
      version: r.version,
      sensitivity: r.sensitivity,
      owner: r.owner,
      description: r.description,
      metadata: r.metadata,
    }));
  }

  listDelegations(): DelegationGrant[] {
    return this.grantbound.listDelegations();
  }

  revokeDelegation(grantId: string): void {
    this.grantbound.revokeGrant(grantId);
  }

  async listSubagents() {
    return listSubagents(this.workspace);
  }

  async getSubagent(name: string): Promise<SubagentSpec & { promptText: string }> {
    const loaded = await loadSubagent(this.workspace, name);
    return { ...loaded.spec, promptText: loaded.prompt };
  }

  async createOrUpdateSubagent(opts: {
    name: string;
    promptText: string;
    allow?: string[];
    displayName?: string;
    model?: string;
  }): Promise<SubagentSpec> {
    return createSubagent(this.workspace, opts);
  }

  async deleteSubagent(name: string): Promise<boolean> {
    return deleteSubagent(this.workspace, name);
  }

  async readSkill(name: string): Promise<{ name: string; path: string; content: string }> {
    const cleanName = name.trim();
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(cleanName) || cleanName === '.' || cleanName === '..') {
      throw new Error('INVALID_SKILL_NAME');
    }
    const state = await loadHarnessState(this.workspace);
    const existing = state.skills.find(s => s.name === cleanName);
    const relPath = existing ? existing.path : join('.harness', 'skills', cleanName, 'SKILL.md');
    const absPath = await this.workspace.resolveExisting(relPath);
    const canonRel = await this.workspaceRelativePath(absPath);
    if (!canonRel.startsWith('.harness/skills/') && !canonRel.startsWith('skills/')) {
      throw new Error('INVALID_SKILL_PATH');
    }
    const content = await readFile(absPath, 'utf8');
    return { name: cleanName, path: canonRel, content };
  }

  async saveSkill(name: string, content: string): Promise<{ name: string; path: string; content: string }> {
    const cleanName = name.trim();
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(cleanName) || cleanName === '.' || cleanName === '..') {
      throw new Error('INVALID_SKILL_NAME: use alphanumeric, dash, underscore, or dot characters only');
    }
    const state = await loadHarnessState(this.workspace);
    const existing = state.skills.find(s => s.name === cleanName);
    const relPath = existing
      ? await this.workspaceRelativePath(existing.path)
      : `.harness/skills/${cleanName}/SKILL.md`;
    if (
      (!relPath.startsWith('.harness/skills/') && !relPath.startsWith('skills/'))
      || relPath.split('/').some(seg => seg === '..' || seg === '.')
    ) {
      throw new Error('INVALID_SKILL_PATH');
    }
    await this.workspace.writeText(relPath, content);
    return { name: cleanName, path: relPath, content };
  }

  private async workspaceRelativePath(absPath: string): Promise<string> {
    const rootReal = await realpath(this.workspace.root).catch(() => this.workspace.root);
    const relFromReal = relative(rootReal, absPath).replace(/\\/g, '/');
    if (relFromReal && !relFromReal.startsWith('..') && !relFromReal.startsWith('/')) {
      return relFromReal;
    }
    return relative(this.workspace.root, absPath).replace(/\\/g, '/');
  }

  async deleteSkill(name: string): Promise<boolean> {
    const cleanName = name.trim();
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(cleanName) || cleanName === '.' || cleanName === '..') {
      throw new Error('INVALID_SKILL_NAME');
    }
    const state = await loadHarnessState(this.workspace);
    const existing = state.skills.find(s => s.name === cleanName);
    const relPath = existing
      ? await this.workspaceRelativePath(existing.path)
      : `.harness/skills/${cleanName}/SKILL.md`;
    if (!relPath.startsWith('.harness/skills/') || relPath.startsWith('..')) {
      throw new Error('SKILL_DELETE_FORBIDDEN: only workspace skills inside .harness/skills/ can be deleted');
    }
    const relParts = relPath.split('/');
    // Either `.harness/skills/<dir>/SKILL.md` (delete folder) or `.harness/skills/<file>.md` (delete file)
    const targetRel = relParts.length >= 4
      ? join('.harness', 'skills', relParts[2]!)
      : relPath;
    let absTarget: string;
    try {
      absTarget = await this.workspace.resolveExisting(targetRel);
    } catch {
      return false;
    }
    await rm(absTarget, { recursive: true, force: false });
    return true;
  }

  private isInternalWorkspacePath(relPath: string): boolean {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const segments = normalized.split('/').filter(Boolean);
    const first = segments[0]?.toLowerCase() ?? '';
    return first === '.harness' || first === '.git' || first === '..';
  }

  private async assertNoSymlinkInWorkspaceRelPath(relPath: string, allowRoot = false): Promise<void> {
    const rootReal = await realpath(this.workspace.root).catch(() => resolve(this.workspace.root));
    const normalized = relPath.replace(/\\/g, '/');
    const resolvedLexical = resolve(rootReal, normalized);
    const relLexical = relative(rootReal, resolvedLexical).replace(/\\/g, '/');
    if (relLexical.startsWith('..') || relLexical.startsWith('/') || (!allowRoot && !relLexical)) {
      throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
    }
    if (!relLexical) return;
    const parts = relLexical.split('/').filter(Boolean);
    let cursor = rootReal;
    for (const part of parts) {
      cursor = join(cursor, part);
      const lst = await lstat(cursor);
      if (lst.isSymbolicLink()) {
        throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
      }
    }
  }

  async listWorkspaceFiles(dir = ''): Promise<{
    dir: string;
    entries: Array<{ name: string; path: string; kind: 'dir' | 'file'; sizeBytes?: number }>;
  }> {
    const cleanDir = dir.trim().replace(/^\/+/, '');
    if (cleanDir && this.isInternalWorkspacePath(cleanDir)) {
      throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
    }
    const targetAbs = cleanDir ? await this.workspace.resolveExisting(cleanDir) : this.workspace.root;
    let canonicalDir = '';
    if (cleanDir) {
      await this.assertNoSymlinkInWorkspaceRelPath(cleanDir, true);
      canonicalDir = await this.workspaceRelativePath(targetAbs);
      if (canonicalDir && this.isInternalWorkspacePath(canonicalDir)) {
        throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
      }
    }
    const [dirents, rootReal] = await Promise.all([
      readdir(targetAbs, { withFileTypes: true }),
      realpath(this.workspace.root).catch(() => this.workspace.root),
    ]);
    const toRel = (absPath: string): string => {
      const relFromReal = relative(rootReal, absPath).replace(/\\/g, '/');
      if (relFromReal && !relFromReal.startsWith('..') && !relFromReal.startsWith('/')) {
        return relFromReal;
      }
      return relative(this.workspace.root, absPath).replace(/\\/g, '/');
    };
    const filtered = dirents.filter(d => {
      const lower = d.name.toLowerCase();
      if (lower === '.harness' || lower === '.git' || lower === 'node_modules') return false;
      if (d.isSymbolicLink()) return false;
      return d.isDirectory() || d.isFile();
    });
    const entries = await Promise.all(
      filtered.map(async d => {
        const abs = join(targetAbs, d.name);
        const rel = toRel(abs);
        if (d.isDirectory()) {
          return { name: d.name, path: rel, kind: 'dir' as const };
        }
        const st = await stat(abs).catch(() => undefined);
        return { name: d.name, path: rel, kind: 'file' as const, sizeBytes: st?.size };
      }),
    );
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
    return { dir: canonicalDir, entries };
  }

  private async findWorkspaceFileByBasename(targetName: string): Promise<string | undefined> {
    const cleanName = targetName.trim();
    if (!cleanName || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '.' || cleanName === '..') {
      return undefined;
    }
    const maxDepth = 4;
    const maxEntries = 1500;
    let visited = 0;
    const ignoredDirs = new Set(['.harness', '.git', 'node_modules', '.next', 'dist', 'build', '.venv', '__pycache__']);
    const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: this.workspace.root, rel: '', depth: 0 }];
    while (queue.length > 0 && visited < maxEntries) {
      const cur = queue.shift()!;
      const entries = await readdir(cur.abs, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (++visited > maxEntries) break;
        if (entry.isSymbolicLink()) continue;
        const nextRel = cur.rel ? `${cur.rel}/${entry.name}` : entry.name;
        if (this.isInternalWorkspacePath(nextRel)) continue;
        if (entry.isFile() && entry.name === cleanName) {
          return nextRel;
        }
        if (entry.isDirectory() && cur.depth < maxDepth && !ignoredDirs.has(entry.name.toLowerCase())) {
          queue.push({ abs: join(cur.abs, entry.name), rel: nextRel, depth: cur.depth + 1 });
        }
      }
    }
    return undefined;
  }

  private async resolveSafeWorkspaceFile(
    relPath: string,
    options?: { resolveBasename?: boolean },
  ): Promise<{ abs: string; canonRel: string; sizeBytes: number }> {
    let clean = relPath.trim().replace(/^\/+/, '').replace(/^\.\//, '');
    if (!clean || this.isInternalWorkspacePath(clean)) {
      throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
    }
    let abs: string;
    try {
      await this.assertNoSymlinkInWorkspaceRelPath(clean);
      abs = await this.workspace.resolveExisting(clean);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg = err instanceof Error ? err.message : '';
      const isMissing = code === 'ENOENT' || msg.includes('ENOENT');
      if (isMissing && options?.resolveBasename && !clean.includes('/') && !clean.includes('\\')) {
        const found = await this.findWorkspaceFileByBasename(clean);
        if (!found) throw err;
        clean = found;
        await this.assertNoSymlinkInWorkspaceRelPath(clean);
        abs = await this.workspace.resolveExisting(clean);
      } else {
        throw err;
      }
    }
    const canonRel = await this.workspaceRelativePath(abs);
    if (!canonRel || this.isInternalWorkspacePath(canonRel)) {
      throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
    }
    const st = await stat(abs);
    if (!st.isFile()) {
      throw new Error('NOT_A_FILE');
    }
    return { abs, canonRel, sizeBytes: st.size };
  }

  async readWorkspaceFile(
    relPath: string,
    options?: { resolveBasename?: boolean; allowBinary?: boolean },
  ): Promise<WorkspaceFileReadResult> {
    const { abs, canonRel, sizeBytes } = await this.resolveSafeWorkspaceFile(relPath, options);
    const maxBytes = 256 * 1024;
    const toRead = Math.min(sizeBytes, maxBytes + 1);
    let raw: Buffer;
    if (toRead === 0) {
      raw = Buffer.alloc(0);
    } else {
      const handle = await open(abs, 'r');
      try {
        const buf = Buffer.allocUnsafe(toRead);
        let offset = 0;
        while (offset < toRead) {
          const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
        }
        raw = buf.subarray(0, offset);
      } finally {
        await handle.close().catch(() => {});
      }
    }
    const truncated = raw.length > maxBytes || sizeBytes > maxBytes;
    const slice = raw.length > maxBytes ? raw.subarray(0, maxBytes) : raw;
    const detectedImgMime = detectRasterImageMime(slice);
    const isBinary = Boolean(detectedImgMime) || slice.includes(0);
    if (isBinary && !options?.allowBinary) {
      throw new Error('BINARY_FILE_NOT_SUPPORTED');
    }
    const mimeType = detectedImgMime ?? inferMimeForPath(canonRel);
    const kind = classifyWorkspaceFileKind(canonRel, isBinary, mimeType);
    return {
      path: canonRel,
      content: isBinary ? '' : slice.toString('utf8'),
      sizeBytes,
      truncated: isBinary ? false : truncated,
      mimeType,
      kind,
      isBinary,
    };
  }

  async readWorkspaceFileRaw(
    relPath: string,
    options?: { resolveBasename?: boolean },
  ): Promise<{ path: string; name: string; mimeType: string; data: Buffer; isSafeInlineImage: boolean }> {
    const { abs, canonRel, sizeBytes } = await this.resolveSafeWorkspaceFile(relPath, options);
    if (sizeBytes > MAX_RAW_WORKSPACE_FILE_BYTES) {
      throw new Error('FILE_TOO_LARGE');
    }
    const data = await readFile(abs);
    const detectedImgMime = detectRasterImageMime(data);
    const mimeType = detectedImgMime ?? inferMimeForPath(canonRel);
    return {
      path: canonRel,
      name: basename(canonRel),
      mimeType,
      data,
      isSafeInlineImage: Boolean(detectedImgMime && SAFE_RASTER_IMAGE_MIMES.has(detectedImgMime)),
    };
  }

  // ---- Chat Message Attachments (.harness/attachments + .grantbound-uploads staging) ----

  private attachmentsRoot(): string {
    return join(this.workspace.root, '.harness', 'attachments');
  }

  private async stageAttachmentInWorkspace(safeName: string, data: Buffer): Promise<string | undefined> {
    const uploadsRelDir = '.grantbound-uploads';
    const uploadsAbsDir = join(this.workspace.root, uploadsRelDir);
    const existingDir = await lstat(uploadsAbsDir).catch(() => undefined);
    if (existingDir) {
      if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
        throw new Error('UNSAFE_UPLOADS_DIR');
      }
    } else {
      await mkdir(uploadsAbsDir, { recursive: true });
    }
    // Keep git working tree clean by ignoring staged uploads directory
    const gitignorePath = join(uploadsAbsDir, '.gitignore');
    const giStat = await lstat(gitignorePath).catch(() => undefined);
    if (!giStat) {
      await writeFile(gitignorePath, '*\n', 'utf8');
    }
    const ext = extname(safeName);
    const stem = ext ? safeName.slice(0, -ext.length) : safeName;
    let candidateName = safeName;
    for (let attempt = 0; attempt < 50; attempt++) {
      const candidatePath = join(uploadsAbsDir, candidateName);
      const exists = await lstat(candidatePath).catch(() => undefined);
      if (!exists) {
        await writeFile(candidatePath, data);
        return `${uploadsRelDir}/${candidateName}`;
      }
      candidateName = `${stem}-${attempt + 2}${ext}`;
    }
    const fallbackName = `${stem}-${randomUUID().slice(0, 8)}${ext}`;
    await writeFile(join(uploadsAbsDir, fallbackName), data);
    return `${uploadsRelDir}/${fallbackName}`;
  }

  async uploadAttachment(input: {
    name: string;
    mimeType?: string;
    dataBase64: string;
  }): Promise<MessageAttachment> {
    if (typeof input.dataBase64 !== 'string' || !input.dataBase64.trim()) {
      throw new Error('INVALID_ATTACHMENT: dataBase64 is required');
    }
    const cleanedB64 = input.dataBase64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
    const data = Buffer.from(cleanedB64, 'base64');
    if (data.length === 0) {
      throw new Error('INVALID_ATTACHMENT: attachment is empty');
    }
    if (data.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`ATTACHMENT_TOO_LARGE: max ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB per file`);
    }
    const safeName = sanitizeAttachmentName(input.name);
    const detectedImgMime = detectRasterImageMime(data);
    const isRasterImage = Boolean(detectedImgMime && SAFE_RASTER_IMAGE_MIMES.has(detectedImgMime));
    const hasNulByte = data.subarray(0, Math.min(data.length, 65536)).includes(0);
    const inferredMime = detectedImgMime ?? inferMimeForPath(safeName, input.mimeType);
    const baseMime = inferredMime.split(';')[0]?.trim().toLowerCase() ?? 'application/octet-stream';
    const isTextLike =
      !isRasterImage &&
      !hasNulByte &&
      (baseMime.startsWith('text/') ||
        baseMime === 'application/json' ||
        baseMime === 'application/x-ndjson' ||
        baseMime === 'application/xml' ||
        baseMime === 'image/svg+xml' ||
        CODE_EXTS.has(extname(safeName).toLowerCase()) ||
        MARKDOWN_EXTS.has(extname(safeName).toLowerCase()) ||
        CSV_EXTS.has(extname(safeName).toLowerCase()) ||
        extname(safeName).toLowerCase() === '.txt' ||
        extname(safeName).toLowerCase() === '.srt' ||
        extname(safeName).toLowerCase() === '.vtt' ||
        extname(safeName).toLowerCase() === '.log');

    const kind: MessageAttachment['kind'] = isRasterImage ? 'image' : isTextLike ? 'text' : 'binary';
    let textPreview: string | undefined;
    let truncated: boolean | undefined;
    if (kind === 'text') {
      const slice = data.length > MAX_ATTACHMENT_INLINE_TEXT_BYTES ? data.subarray(0, MAX_ATTACHMENT_INLINE_TEXT_BYTES) : data;
      textPreview = slice.toString('utf8');
      truncated = data.length > MAX_ATTACHMENT_INLINE_TEXT_BYTES;
    }

    const id = `att_${randomUUID()}`;
    const workspacePath = await this.stageAttachmentInWorkspace(safeName, data).catch(() => undefined);
    const meta: MessageAttachment = {
      id,
      name: safeName,
      mimeType: isRasterImage ? detectedImgMime! : inferredMime,
      sizeBytes: data.length,
      kind,
      ...(workspacePath ? { workspacePath } : {}),
      ...(textPreview !== undefined ? { textPreview } : {}),
      ...(truncated ? { truncated: true } : {}),
    };

    const dir = join(this.attachmentsRoot(), id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, 'data.bin'), data, { mode: 0o600 });
    await writeFile(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
    await chmod(dir, 0o700).catch(() => {});
    return meta;
  }

  async getAttachment(attachmentId: string): Promise<{ meta: MessageAttachment; data: Buffer; isSafeInlineImage: boolean } | undefined> {
    if (!ATTACHMENT_ID_REGEX.test(attachmentId)) return undefined;
    const dir = join(this.attachmentsRoot(), attachmentId);
    try {
      const [metaRaw, data] = await Promise.all([
        readFile(join(dir, 'meta.json'), 'utf8'),
        readFile(join(dir, 'data.bin')),
      ]);
      const meta = JSON.parse(metaRaw) as MessageAttachment;
      const detected = detectRasterImageMime(data);
      return {
        meta,
        data,
        isSafeInlineImage: Boolean(detected && SAFE_RASTER_IMAGE_MIMES.has(detected)),
      };
    } catch {
      return undefined;
    }
  }

  private async resolveAttachmentsForTurn(attachmentIds: string[]): Promise<{
    attachments: MessageAttachment[];
    images: ChatMessageImage[];
    promptContext: string;
  }> {
    const cleanIds = [...new Set(attachmentIds.filter(id => typeof id === 'string' && ATTACHMENT_ID_REGEX.test(id)))].slice(
      0,
      MAX_ATTACHMENTS_PER_MESSAGE,
    );
    const attachments: MessageAttachment[] = [];
    const images: ChatMessageImage[] = [];
    const contextParts: string[] = [];
    let inlineTextBudget = MAX_MESSAGE_INLINE_TEXT_BYTES;

    for (const id of cleanIds) {
      const loaded = await this.getAttachment(id);
      if (!loaded) continue;
      const { meta, data, isSafeInlineImage } = loaded;
      // Persist compact metadata on session event (omit full textPreview from session log to keep SQLite small)
      attachments.push({
        id: meta.id,
        name: meta.name,
        mimeType: meta.mimeType,
        sizeBytes: meta.sizeBytes,
        kind: meta.kind,
        ...(meta.workspacePath ? { workspacePath: meta.workspacePath } : {}),
        ...(meta.truncated ? { truncated: true } : {}),
      });
      if (meta.kind === 'image' && isSafeInlineImage) {
        images.push({
          mimeType: meta.mimeType,
          base64: data.toString('base64'),
          name: meta.name,
        });
        contextParts.push(
          `<attached_file name="${meta.name}" kind="image" mime="${meta.mimeType}" bytes="${meta.sizeBytes}"${meta.workspacePath ? ` workspace_path="${meta.workspacePath}"` : ''} />`,
        );
      } else if (meta.kind === 'text') {
        const rawText = meta.textPreview ?? data.subarray(0, MAX_ATTACHMENT_INLINE_TEXT_BYTES).toString('utf8');
        const allowedChars = Math.max(0, inlineTextBudget);
        const excerpt = rawText.slice(0, allowedChars);
        inlineTextBudget -= excerpt.length;
        const wasCut = meta.truncated || excerpt.length < rawText.length;
        contextParts.push(
          `<attached_file name="${meta.name}" kind="text" mime="${meta.mimeType}" bytes="${meta.sizeBytes}"${meta.workspacePath ? ` workspace_path="${meta.workspacePath}"` : ''}${wasCut ? ' truncated="true"' : ''}>\n${excerpt}\n</attached_file>`,
        );
      } else {
        contextParts.push(
          `<attached_file name="${meta.name}" kind="binary" mime="${meta.mimeType}" bytes="${meta.sizeBytes}"${meta.workspacePath ? ` workspace_path="${meta.workspacePath}"` : ''}>Binary file staged in workspace${meta.workspacePath ? ` at ${meta.workspacePath}` : ''}. Use workspace tools/scripts to inspect or process it.</attached_file>`,
        );
      }
    }

    return {
      attachments,
      images,
      promptContext: contextParts.length > 0 ? `\n\n${contextParts.join('\n\n')}` : '',
    };
  }

  listViews(sessionId?: string): AgentGeneratedView[] {
    if (!sessionId) return [...this.views];
    return this.views.filter(v => !v.sessionId || v.sessionId === sessionId);
  }

  dismissView(viewId: string): boolean {
    const idx = this.views.findIndex(v => v.id === viewId);
    if (idx < 0) return false;
    this.views.splice(idx, 1);
    void this.store.deleteView?.(viewId).catch(() => {});
    this.emit({ type: 'view_dismissed', viewId });
    return true;
  }

  // ---- Connectors (MCP Servers in .harness/mcp.json) ----

  private unmountConnector(name: string): void {
    const prev = this.mountedConnectors.get(name);
    if (prev) {
      try {
        prev.unmount();
      } catch {
        // ignore unmount errors
      }
      this.mountedConnectors.delete(name);
    }
  }

  private async probeAndMountConnector(
    name: string,
    cfg: McpServerConfig,
    options: { isStartup?: boolean } = {},
  ): Promise<ConnectorRuntimeStatus> {
    const capPrefix = `${this.coder.id}-cap-${name}.`;
    if (cfg.enabled === false) {
      this.unmountConnector(name);
      this.syncBuiltInPoliciesByPrefix(capPrefix);
      return { status: 'disabled', tools: [], checkedAt: new Date().toISOString() };
    }
    const secrets = this.getSecrets();
    const target = `mcp:${name}`;
    const hasSecretPlaceholder = /\$\{secret:[A-Z_][A-Z0-9_]*\}/.test(cfg.url)
      || Object.values(cfg.headers ?? {}).some(v => /\$\{secret:[A-Z_][A-Z0-9_]*\}/.test(v));
    try {
      const resolvedUrl = secrets.interpolate(cfg.url, target);
      const parsedUrl = validateMcpServerUrl(resolvedUrl, hasSecretPlaceholder);
      const hostClean = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const isLoopback = hostClean === '127.0.0.1' || hostClean === 'localhost' || hostClean === '::1';

      if (hasSecretPlaceholder && options.isStartup && !isLoopback) {
        this.unmountConnector(name);
        this.syncBuiltInPoliciesByPrefix(capPrefix);
        return {
          status: 'configured',
          tools: [],
          error: 'Remote secret-bearing connector requires manual connect/test in Studio before transmitting secrets',
          checkedAt: new Date().toISOString(),
        };
      }

      // Mount directly (mountSingleMcpServer performs a single bounded tools/list discovery call)
      this.unmountConnector(name);
      const mounted = await mountSingleMcpServer(name, cfg, this.grantbound, this.coder.id, secrets);
      this.mountedConnectors.set(name, mounted);
      this.syncBuiltInPoliciesByPrefix(capPrefix);
      const tools = mounted.capabilities.map(c => c.id);
      return {
        status: 'connected',
        tools,
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      this.unmountConnector(name);
      this.syncBuiltInPoliciesByPrefix(capPrefix);
      return {
        status: 'error',
        tools: [],
        error: err instanceof Error ? err.message : String(err),
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async reloadConnectors(options: { startup?: boolean } = {}): Promise<ConnectorDto[]> {
    const file = await readMcpConfigFile(this.workspace);
    const entries = Object.entries(file.servers ?? {}).filter(([, cfg]) => Boolean(cfg?.url));
    const configuredNames = new Set(entries.map(([name]) => name));
    for (const mountedName of [...this.mountedConnectors.keys()]) {
      if (!configuredNames.has(mountedName)) {
        this.unmountConnector(mountedName);
      }
    }
    const results = await Promise.allSettled(
      entries.map(async ([name, cfg]) => ({
        name,
        status: await this.probeAndMountConnector(name, cfg, { isStartup: options.startup }),
      })),
    );
    for (const res of results) {
      if (res.status === 'fulfilled') {
        this.connectorStatuses.set(res.value.name, res.value.status);
      }
    }
    return this.listConnectors();
  }

  async listConnectors(): Promise<ConnectorDto[]> {
    const file = await readMcpConfigFile(this.workspace);
    const out: ConnectorDto[] = [];
    for (const [name, cfg] of Object.entries(file.servers ?? {})) {
      if (!cfg) continue;
      const runtimeStatus = this.connectorStatuses.get(name);
      const enabled = cfg.enabled !== false;
      out.push({
        name,
        url: cfg.url,
        headers: cfg.headers ?? {},
        allow: cfg.allow ?? [],
        defaultConfirmation: cfg.defaultConfirmation ?? 'explicit',
        enabled,
        description: cfg.description,
        status: !enabled ? 'disabled' : (runtimeStatus?.status ?? 'configured'),
        tools: runtimeStatus?.tools ?? [],
        error: runtimeStatus?.error,
        checkedAt: runtimeStatus?.checkedAt,
      });
    }
    return out;
  }

  async upsertConnector(name: string, config: McpServerConfig): Promise<ConnectorDto> {
    const cleanName = name.trim();
    if (!CONNECTOR_NAME_RE.test(cleanName)) {
      throw new Error('Connector name must be 1–64 alphanumeric, dash, or underscore characters');
    }
    const url = String(config.url ?? '').trim();
    if (!/^https?:\/\//i.test(url) && !url.startsWith('${')) {
      throw new Error('Connector URL must start with http:// or https:// (or a ${var:...}/${secret:...} reference)');
    }
    const defaultConfirmation =
      config.defaultConfirmation === 'none' || config.defaultConfirmation === 'human_review'
        ? config.defaultConfirmation
        : 'explicit';
    const cleanCfg: McpServerConfig = {
      url,
      headers: config.headers && Object.keys(config.headers).length > 0 ? config.headers : undefined,
      allow: Array.isArray(config.allow) ? config.allow.map(s => s.trim()).filter(Boolean) : [],
      defaultConfirmation,
      enabled: config.enabled !== false,
      description: config.description?.trim() || undefined,
    };

    const file = await readMcpConfigFile(this.workspace);
    const servers = { ...(file.servers ?? {}), [cleanName]: cleanCfg };
    await writeMcpConfigFile(this.workspace, { servers });

    // Remove previous allow policies and mounted capabilities for this connector namespace before remounting
    this.unmountConnector(cleanName);
    const capPrefix = `${this.coder.id}-cap-${cleanName}.`;
    for (const pol of this.grantbound.policy.list()) {
      if (pol.id.startsWith(capPrefix)) {
        this.grantbound.policy.remove(pol.id);
      }
    }

    const status = await this.probeAndMountConnector(cleanName, cleanCfg);
    this.connectorStatuses.set(cleanName, status);
    this.syncBuiltInPoliciesByPrefix(capPrefix);

    const list = await this.listConnectors();
    return list.find(c => c.name === cleanName)!;
  }

  async deleteConnector(name: string): Promise<boolean> {
    const cleanName = name.trim();
    const file = await readMcpConfigFile(this.workspace);
    if (!file.servers || !(cleanName in file.servers)) return false;
    const servers = { ...file.servers };
    delete servers[cleanName];
    await writeMcpConfigFile(this.workspace, { servers });
    this.unmountConnector(cleanName);
    this.connectorStatuses.delete(cleanName);
    const capPrefix = `${this.coder.id}-cap-${cleanName}.`;
    for (const pol of this.grantbound.policy.list()) {
      if (pol.id.startsWith(capPrefix)) {
        this.grantbound.policy.remove(pol.id);
      }
    }
    this.syncBuiltInPoliciesByPrefix(capPrefix);
    return true;
  }

  async testConnector(name: string): Promise<ConnectorDto> {
    const cleanName = name.trim();
    const file = await readMcpConfigFile(this.workspace);
    const cfg = file.servers?.[cleanName];
    if (!cfg) {
      throw new Error(`Connector "${cleanName}" not found`);
    }
    const status = await this.probeAndMountConnector(cleanName, cfg);
    this.connectorStatuses.set(cleanName, status);
    const list = await this.listConnectors();
    return list.find(c => c.name === cleanName)!;
  }

  // ---- Memories & Workspace Instructions ----

  async getMemorySnapshot(): Promise<MemorySnapshotDto> {
    const memory = (await this.store.readMemoryJsonRaw(this.coder.id)) ?? {};
    const progress = await this.store.readProgressRaw(this.coder.id);
    const subjects = await this.store.listMemorySubjects();
    const subagentMemories: Array<{ subject: string; memory: unknown; progress: string }> = [];
    for (const sub of subjects) {
      if (sub === this.coder.id) continue;
      subagentMemories.push({
        subject: sub,
        memory: (await this.store.readMemoryJsonRaw(sub)) ?? {},
        progress: await this.store.readProgressRaw(sub),
      });
    }
    return {
      subject: this.coder.id,
      memory,
      progress,
      subagentMemories,
    };
  }

  async updateMemory(patch: { memory?: unknown; progress?: string; subject?: string }): Promise<MemorySnapshotDto> {
    const targetSubject = patch.subject?.trim() || this.coder.id;
    if (patch.memory !== undefined) {
      await this.store.writeMemoryJson(targetSubject, patch.memory);
    }
    if (patch.progress !== undefined) {
      await this.store.writeProgress(targetSubject, patch.progress);
    }
    return this.getMemorySnapshot();
  }

  async getInstructions(): Promise<InstructionsSnapshotDto> {
    const state = await loadHarnessState(this.workspace);
    return {
      agentsMd: state.agentsMd,
      systemPrompt: state.prompt,
      skills: state.skills,
    };
  }

  async updateInstructions(patch: { agentsMd?: string; systemPrompt?: string }): Promise<InstructionsSnapshotDto> {
    if (patch.agentsMd !== undefined) {
      await this.workspace.writeText('AGENTS.md', patch.agentsMd);
    }
    if (patch.systemPrompt !== undefined) {
      await this.workspace.writeText('.harness/prompt.md', patch.systemPrompt);
    }
    return this.getInstructions();
  }

  // ---- User Settings & Model Reload ----

  async listConfiguredModels(): Promise<{
    models: ConfiguredModelSummary[];
    defaultModelId?: string;
    defaultThinking: ThinkingLevel;
    thinkingLevels: readonly ThinkingLevel[];
  }> {
    const cfg = await loadUserConfig();
    const models = await listConfiguredModels({ config: cfg, workspaceRoot: this.workspace.root });
    const defaultModel = models.find(m => m.isDefault) ?? models[0];
    const defaultThinking =
      defaultModel?.defaultThinking
      ?? normalizeThinkingLevel(cfg.reasoningEffort)
      ?? 'default';
    return {
      models,
      defaultModelId: defaultModel?.id,
      defaultThinking,
      thinkingLevels: THINKING_LEVELS,
    };
  }

  async upsertModelProfile(input: {
    id?: string;
    label?: string;
    provider: ProviderKind;
    model?: string;
    baseUrl?: string;
    cliPath?: string;
    apiKey?: string;
    apiKeySecret?: string;
    defaultThinking?: string;
    maxOutputTokens?: number | null;
    contextWindow?: number | null;
    setDefault?: boolean;
  }): Promise<{ settings: StudioSettingsDto; profile: ModelProfile }> {
    const validProviders: ProviderKind[] = ['openai', 'anthropic', 'claude-cli', 'codex-cli'];
    if (!validProviders.includes(input.provider)) {
      throw new Error('Invalid provider (expected openai, anthropic, claude-cli, or codex-cli)');
    }
    const isCli = input.provider === 'claude-cli' || input.provider === 'codex-cli';
    const rawSecretName = !isCli && typeof input.apiKeySecret === 'string' && input.apiKeySecret.trim()
      ? input.apiKeySecret.trim()
      : undefined;
    if (rawSecretName) {
      assertValidVarName(rawSecretName);
    }

    let defaultThinking: ThinkingLevel | undefined;
    if (input.defaultThinking !== undefined && input.defaultThinking.trim() !== '') {
      const normalized = normalizeThinkingLevel(input.defaultThinking);
      if (!normalized) {
        throw new Error('Invalid defaultThinking (expected default, off, low, medium, high, or max)');
      }
      if (normalized !== 'default') {
        defaultThinking = normalized;
      }
    }

    let maxOutputTokens: number | undefined;
    if (input.maxOutputTokens !== undefined && input.maxOutputTokens !== null && input.maxOutputTokens !== 0) {
      if (typeof input.maxOutputTokens !== 'number' || !Number.isFinite(input.maxOutputTokens) || input.maxOutputTokens <= 0) {
        throw new Error('maxOutputTokens must be a positive integer');
      }
      maxOutputTokens = Math.min(262_144, Math.floor(input.maxOutputTokens));
    }

    let contextWindow: number | undefined;
    if (input.contextWindow !== undefined && input.contextWindow !== null && input.contextWindow !== 0) {
      if (typeof input.contextWindow !== 'number' || !Number.isFinite(input.contextWindow) || input.contextWindow < 4096) {
        throw new Error('contextWindow must be at least 4096 tokens');
      }
      contextWindow = Math.min(4_000_000, Math.floor(input.contextWindow));
    }

    // If an explicit raw API key is provided, encrypt it in the global vault rather than storing plaintext in config.json
    let effectiveSecretName = rawSecretName;
    const rawKey = !isCli && typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    const existingCfg = await loadUserConfig();
    const existingProfiles = Array.isArray(existingCfg.models) ? existingCfg.models : [];
    const normalizedInputId = input.id?.trim() ? normalizeModelProfileId(input.id) : undefined;
    const existingProfile = normalizedInputId ? existingProfiles.find(m => m.id === normalizedInputId) : undefined;

    const { profile: initialProfile } = await upsertModelProfile(
      {
        id: normalizedInputId,
        label: input.label?.trim() || '',
        provider: input.provider,
        model: input.model?.trim() ?? '',
        baseUrl: isCli ? '' : (input.baseUrl?.trim() ?? ''),
        cliPath: isCli ? (input.cliPath?.trim() ?? '') : '',
        apiKeySecret: effectiveSecretName ?? (existingProfile?.provider === input.provider ? existingProfile.apiKeySecret : undefined),
        defaultThinking,
        maxOutputTokens,
        contextWindow,
      },
      { setDefault: input.setDefault },
    );

    let finalProfile = initialProfile;
    if (rawKey) {
      effectiveSecretName = effectiveSecretName ?? initialProfile.apiKeySecret ?? modelProfileSecretName(initialProfile.id);
      assertValidVarName(effectiveSecretName);
      await this.setSecret(effectiveSecretName, rawKey, { scope: 'global', allow: [], reloadModel: false });
      if (initialProfile.apiKeySecret !== effectiveSecretName) {
        const updated = await upsertModelProfile(
          {
            ...initialProfile,
            apiKeySecret: effectiveSecretName,
          },
          { setDefault: input.setDefault },
        );
        finalProfile = updated.profile;
      }
    }

    if (!this.hasInjectedModel) {
      const nextModel = createModel(undefined, this.workspace.root);
      this.model = nextModel;
      this.runtime.model = nextModel;
    }
    return { settings: await this.getSettings(), profile: finalProfile };
  }

  async deleteModelProfile(id: string): Promise<{ removed: boolean; settings: StudioSettingsDto }> {
    const { removed } = await removeModelProfile(id);
    if (removed && !this.hasInjectedModel) {
      const nextModel = createModel(undefined, this.workspace.root);
      this.model = nextModel;
      this.runtime.model = nextModel;
    }
    return { removed, settings: await this.getSettings() };
  }

  async setDefaultModelProfile(id: string): Promise<StudioSettingsDto> {
    await setDefaultModelProfile(id);
    if (!this.hasInjectedModel) {
      const nextModel = createModel(undefined, this.workspace.root);
      this.model = nextModel;
      this.runtime.model = nextModel;
    }
    return this.getSettings();
  }

  async getSettings(): Promise<StudioSettingsDto> {
    const cfg = await loadUserConfig();
    const doctor = await runDoctor({ workspaceRoot: this.workspace.root });
    const models = await listConfiguredModels({
      config: cfg,
      workspaceRoot: this.workspace.root,
      detectedClis: doctor.detectedClis,
    });
    const defaultModel = models.find(m => m.isDefault) ?? models[0];
    const recentWorkspaces = Array.isArray(cfg.recentWorkspaces) ? cfg.recentWorkspaces : [];
    return {
      config: redactUserConfig(cfg),
      models,
      defaultModelId: defaultModel?.id,
      thinkingLevels: THINKING_LEVELS,
      doctor,
      recentWorkspaces,
      activeModelConfigured: Boolean(this.model || models.some(m => m.configured)),
      workspace: this.workspace.root,
      workspaceName: basename(this.workspace.root) || this.workspace.root,
      defaultMode: this.approvalMode,
      effectiveOsSandbox: this.runtime.osSandbox ?? cfg.osSandbox ?? 'auto',
    };
  }

  async updateSettings(patch: {
    provider?: ProviderKind;
    model?: string;
    baseUrl?: string;
    cliPath?: string;
    apiKey?: string;
    defaultModelId?: string;
    reasoningEffort?: string;
    maxOutputTokens?: number | null;
    contextWindow?: number | null;
    maxTurns?: number | null;
    postEditCommand?: string;
    verifyOnStopCommand?: string;
    approvalMode?: ApprovalMode;
    osSandbox?: 'auto' | 'strict' | 'off';
    theme?: 'dark' | 'light';
    voice?: VoiceConfig;
  }): Promise<StudioSettingsDto> {
    const configPatch: Partial<UserConfig> = {};
    if (patch.defaultModelId !== undefined && patch.defaultModelId.trim()) {
      await setDefaultModelProfile(patch.defaultModelId.trim());
    }
    if (
      patch.provider === 'openai'
      || patch.provider === 'anthropic'
      || patch.provider === 'claude-cli'
      || patch.provider === 'codex-cli'
    ) {
      configPatch.provider = patch.provider;
    }
    if (patch.model !== undefined) configPatch.model = patch.model.trim();
    if (patch.baseUrl !== undefined) configPatch.baseUrl = patch.baseUrl.trim();
    if (patch.cliPath !== undefined) {
      const trimmedCli = patch.cliPath.trim();
      configPatch.cliPath = trimmedCli ? validateCliBinaryPath(trimmedCli) : '';
    }
    if (patch.reasoningEffort !== undefined) {
      const eff = patch.reasoningEffort.trim().toLowerCase();
      if (eff && !['default', 'auto', 'none', 'off', 'minimal', 'low', 'medium', 'high', 'max', 'xhigh'].includes(eff)) {
        throw new Error('Invalid reasoningEffort (expected default, off, low, medium, high, or max)');
      }
      configPatch.reasoningEffort = eff === 'default' || eff === 'auto' ? '' : eff;
    }
    if (patch.maxOutputTokens !== undefined) {
      if (patch.maxOutputTokens === null || patch.maxOutputTokens === 0) {
        configPatch.maxOutputTokens = undefined;
      } else if (typeof patch.maxOutputTokens === 'number' && Number.isFinite(patch.maxOutputTokens) && patch.maxOutputTokens > 0) {
        configPatch.maxOutputTokens = Math.min(262_144, Math.floor(patch.maxOutputTokens));
      } else {
        throw new Error('maxOutputTokens must be a positive integer');
      }
    }
    if (patch.contextWindow !== undefined) {
      if (patch.contextWindow === null || patch.contextWindow === 0) {
        configPatch.contextWindow = undefined;
        this.contextWindow = undefined;
      } else if (typeof patch.contextWindow === 'number' && Number.isFinite(patch.contextWindow) && patch.contextWindow >= 4096) {
        const cw = Math.min(4_000_000, Math.floor(patch.contextWindow));
        configPatch.contextWindow = cw;
        this.contextWindow = cw;
      } else {
        throw new Error('contextWindow must be at least 4096 tokens');
      }
    }
    if (patch.maxTurns !== undefined) {
      if (patch.maxTurns === null) {
        configPatch.maxTurns = undefined;
        this.defaultMaxTurns = undefined;
      } else if (typeof patch.maxTurns === 'number' && Number.isFinite(patch.maxTurns) && patch.maxTurns >= 0) {
        const mt = Math.min(500, Math.floor(patch.maxTurns));
        configPatch.maxTurns = mt;
        this.defaultMaxTurns = mt;
      } else {
        throw new Error('maxTurns must be 0 (unbounded) or a positive integer');
      }
    }
    if (patch.postEditCommand !== undefined) {
      const cmd = patch.postEditCommand.trim();
      configPatch.postEditCommand = cmd;
      this.postEditCommand = cmd || undefined;
    }
    if (patch.verifyOnStopCommand !== undefined) {
      const cmd = patch.verifyOnStopCommand.trim();
      configPatch.verifyOnStopCommand = cmd;
      this.verifyOnStopCommand = cmd || undefined;
    }
    if (patch.approvalMode && isValidMode(patch.approvalMode)) {
      configPatch.approvalMode = patch.approvalMode;
      this.setMode(patch.approvalMode);
    }
    if (patch.osSandbox === 'auto' || patch.osSandbox === 'strict' || patch.osSandbox === 'off') {
      configPatch.osSandbox = patch.osSandbox;
      this.runtime.osSandbox = patch.osSandbox;
    }
    if (patch.theme === 'dark' || patch.theme === 'light') {
      configPatch.theme = patch.theme;
    }
    if (patch.voice !== undefined) {
      const existing = await loadUserConfig();
      const mergedVoice: VoiceConfig = { ...(existing.voice ?? {}) };
      for (const [k, v] of Object.entries(patch.voice as Record<string, unknown>)) {
        if (v === '' || v === null) {
          delete (mergedVoice as Record<string, unknown>)[k];
        } else if (v !== undefined) {
          (mergedVoice as Record<string, unknown>)[k] = typeof v === 'string' ? v.trim() : v;
        }
      }
      if (mergedVoice.engine === 'local-http' && mergedVoice.endpoint?.trim()) {
        validateVoiceEndpoint(mergedVoice.endpoint.trim(), Boolean(mergedVoice.allowRemoteEndpoint));
      } else if (mergedVoice.engine === 'local-cli' && mergedVoice.binaryPath?.trim()) {
        validateVoiceBinaryPath(mergedVoice.binaryPath.trim(), 'local-cli');
      } else if (mergedVoice.engine === 'custom-cmd' && mergedVoice.commandTemplate?.trim()) {
        const toks = tokenizeCommandTemplate(mergedVoice.commandTemplate.trim());
        if (toks[0]) validateVoiceBinaryPath(toks[0], 'custom-cmd');
      }
      configPatch.voice = mergedVoice;
    }

    // Store API keys encrypted in the global vault rather than plaintext config.json
    if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
      const effectiveProvider = patch.provider ?? (await loadUserConfig()).provider ?? 'openai';
      if (effectiveProvider === 'anthropic' || effectiveProvider === 'openai') {
        const secretName = effectiveProvider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
        await this.setSecret(secretName, patch.apiKey.trim(), { scope: 'global', allow: [], reloadModel: false });
      }
    }

    if (Object.keys(configPatch).length > 0) {
      await saveUserConfig(configPatch);
    }

    if (!this.hasInjectedModel) {
      const nextModel = createModel(undefined, this.workspace.root);
      this.model = nextModel;
      this.runtime.model = nextModel;
    }
    return this.getSettings();
  }

  async testModelConnection(overrides?: {
    modelId?: string;
    provider?: ProviderKind;
    model?: string;
    baseUrl?: string;
    cliPath?: string;
    apiKey?: string;
    apiKeySecret?: string;
    thinkingLevel?: string;
  }): Promise<ModelConnectionTestDto> {
    const started = Date.now();
    const cleanOverrides: ModelConfigOverrides = {};
    if (overrides?.modelId?.trim() && overrides.modelId.trim() !== 'default') {
      cleanOverrides.profileId = overrides.modelId.trim();
    }
    if (overrides?.provider) cleanOverrides.provider = overrides.provider;
    if (overrides?.model?.trim()) cleanOverrides.model = overrides.model.trim();
    if (overrides && 'baseUrl' in overrides && typeof overrides.baseUrl === 'string') {
      cleanOverrides.baseUrl = overrides.baseUrl.trim();
    }
    if (overrides && 'cliPath' in overrides && typeof overrides.cliPath === 'string') {
      cleanOverrides.cliPath = overrides.cliPath.trim();
    }
    if (overrides?.apiKey?.trim()) cleanOverrides.apiKey = overrides.apiKey.trim();
    if (overrides?.apiKeySecret?.trim()) cleanOverrides.apiKeySecret = overrides.apiKeySecret.trim();
    if (overrides?.thinkingLevel?.trim()) cleanOverrides.thinkingLevel = overrides.thinkingLevel.trim();
    const hasOverrides = Object.keys(cleanOverrides).length > 0;

    let resolvedCfg = resolveModelConfig(hasOverrides ? cleanOverrides : undefined, this.workspace.root);
    let candidateModel: LanguageModel | undefined;

    if (this.hasInjectedModel && this.model && !hasOverrides) {
      candidateModel = this.model;
    } else if (resolvedCfg) {
      candidateModel = createModel(hasOverrides ? cleanOverrides : undefined, this.workspace.root);
    }

    const providerLabel: ProviderKind | 'custom' = resolvedCfg?.provider ?? cleanOverrides.provider ?? (this.hasInjectedModel && !hasOverrides ? 'custom' : 'openai');
    const modelLabel = resolvedCfg?.model || cleanOverrides.model || (providerLabel === 'claude-cli' || providerLabel === 'codex-cli' ? 'CLI default' : 'default');

    if (!candidateModel) {
      const needsKeyHint =
        providerLabel === 'anthropic'
          ? 'Enter an Anthropic API key (or save ANTHROPIC_API_KEY in Secrets Vault) before testing.'
          : 'Enter an OpenAI API key, save OPENAI_API_KEY in Secrets Vault, or set a local loopback Base URL (e.g. http://localhost:11434/v1).';
      return {
        ok: false,
        provider: providerLabel,
        model: modelLabel,
        baseUrl: resolvedCfg?.baseUrl ?? cleanOverrides.baseUrl,
        cliPath: resolvedCfg?.cliPath ?? cleanOverrides.cliPath,
        latencyMs: Date.now() - started,
        error: needsKeyHint,
        errorCode: 'MODEL_NOT_CONFIGURED',
      };
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 25_000);
    timer.unref?.();

    const probeMessages: ChatMessage[] = [
      { role: 'user', content: 'Reply with OK' },
    ];

    try {
      const turn = candidateModel.stream
        ? await candidateModel.stream(probeMessages, [], { signal: ac.signal })
        : await candidateModel.complete(probeMessages, []);
      const cleaned = stripReasoning(turn.text || '').replace(/\s+/g, ' ').trim();
      return {
        ok: true,
        provider: providerLabel,
        model: modelLabel,
        baseUrl: resolvedCfg?.baseUrl || undefined,
        cliPath: resolvedCfg?.cliPath || undefined,
        latencyMs: Date.now() - started,
        replyPreview: cleaned ? cleaned.slice(0, 120) : 'Connected (empty reply)',
      };
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const message = ac.signal.aborted
        ? 'Connection test timed out after 25s.'
        : rawMessage;
      return {
        ok: false,
        provider: providerLabel,
        model: modelLabel,
        baseUrl: resolvedCfg?.baseUrl || undefined,
        cliPath: resolvedCfg?.cliPath || undefined,
        latencyMs: Date.now() - started,
        error: message,
        errorCode: 'CONNECTION_FAILED',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async transcribeAudio(
    audio: Buffer,
    options?: { mimeType?: string },
  ): Promise<TranscribeResult> {
    const cfg = await loadUserConfig();
    return transcribeAudio(audio, cfg.voice ?? {}, {
      mimeType: options?.mimeType,
      secrets: this.getSecrets(),
    });
  }

  async getVoiceModels(): Promise<VoiceModelsSnapshotDto> {
    const cfg = await loadUserConfig();
    const prerequisites = detectVoicePrerequisites();
    return {
      models: listVoiceModels(cfg.voice, { prereqs: prerequisites }),
      activeJob: this.voiceInstallJob,
      prerequisites,
    };
  }

  startVoiceModelInstall(
    modelId: string,
    options: { autoConfigure?: boolean; installerOptions?: VoiceInstallerOptions } = {},
  ): VoiceInstallProgress {
    const def = VOICE_MODEL_CATALOG.find(m => m.id === modelId);
    if (!def) {
      throw new Error(`Unknown voice model "${modelId}"`);
    }
    if (this.voiceInstallAbort && this.voiceInstallJob && !['done', 'error', 'idle'].includes(this.voiceInstallJob.phase)) {
      if (this.voiceInstallJob.modelId === modelId) {
        return this.voiceInstallJob;
      }
      throw new Error(`Another speech model install (${this.voiceInstallJob.modelId}) is already in progress.`);
    }

    const abort = new AbortController();
    this.voiceInstallAbort = abort;
    const now = new Date().toISOString();
    this.voiceInstallJob = {
      modelId,
      phase: 'preparing',
      percent: 1,
      message: `Starting setup for ${def.name}…`,
      startedAt: now,
      updatedAt: now,
    };

    const autoConfigure = options.autoConfigure !== false;
    void (async () => {
      try {
        const installedCfg = await installVoiceModel(modelId, {
          ...(options.installerOptions ?? {}),
          signal: abort.signal,
          onProgress: progress => {
            this.voiceInstallJob = progress;
          },
        });
        if (autoConfigure) {
          const existing = await loadUserConfig();
          const mergedVoice: VoiceConfig = {
            ...installedCfg,
            ...(existing.voice?.autoSend !== undefined ? { autoSend: existing.voice.autoSend } : {}),
          };
          await saveUserConfig({ voice: mergedVoice });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.voiceInstallJob = {
          modelId,
          phase: 'error',
          percent: 0,
          message: msg,
          error: msg,
          startedAt: this.voiceInstallJob?.startedAt ?? now,
          updatedAt: new Date().toISOString(),
        };
      } finally {
        if (this.voiceInstallAbort === abort) {
          this.voiceInstallAbort = null;
        }
      }
    })();

    return this.voiceInstallJob;
  }

  cancelVoiceModelInstall(): boolean {
    if (!this.voiceInstallAbort) return false;
    this.voiceInstallAbort.abort();
    this.voiceInstallAbort = null;
    if (this.voiceInstallJob) {
      this.voiceInstallJob = {
        ...this.voiceInstallJob,
        phase: 'error',
        message: 'Download cancelled.',
        error: 'Download cancelled.',
        updatedAt: new Date().toISOString(),
      };
    }
    return true;
  }

  async useVoiceModel(modelId: string): Promise<StudioSettingsDto> {
    const existing = await loadUserConfig();
    const models = listVoiceModels(existing.voice);
    const target = models.find(m => m.id === modelId);
    if (!target) {
      throw new Error(`Unknown voice model "${modelId}"`);
    }
    if (!target.installed) {
      throw new Error(`Voice model "${target.name}" is not downloaded yet. Click Download & Configure first.`);
    }
    const nextVoice: VoiceConfig = {
      ...getVoiceConfigForModel(modelId),
      ...(existing.voice?.autoSend !== undefined ? { autoSend: existing.voice.autoSend } : {}),
    };
    await saveUserConfig({ voice: nextVoice });
    return this.getSettings();
  }

  async removeVoiceModel(modelId: string): Promise<boolean> {
    const existing = await loadUserConfig().catch(() => ({} as UserConfig));
    const def = VOICE_MODEL_CATALOG.find(m => m.id === modelId);
    const wasActive = Boolean(
      existing.voice && (
        existing.voice.preset === modelId
        || (def?.hfModelId && existing.voice.model === def.hfModelId)
        || (def?.modelFilename && existing.voice.modelPath?.endsWith(def.modelFilename))
      ),
    );
    const removed = await deleteVoiceModel(modelId);
    if (removed && wasActive) {
      const nextVoice: VoiceConfig = {
        engine: 'browser',
        ...(existing.voice?.autoSend !== undefined ? { autoSend: existing.voice.autoSend } : {}),
      };
      await saveUserConfig({ voice: nextVoice });
    }
    return removed;
  }

  // ---- Encrypted Secrets & Plain Vars ----

  private getSecrets(): SecretManager {
    if (!this.runtime.secrets) {
      this.runtime.secrets = new SecretManager(this.workspace.root);
    }
    return this.runtime.secrets;
  }

  listSecrets(): SecretMetadata[] {
    return this.getSecrets().listSecrets();
  }

  async setSecret(
    name: string,
    value: string,
    options?: { scope?: SecretScope; allow?: string[]; reloadModel?: boolean },
  ): Promise<SecretMetadata> {
    const sm = this.getSecrets();
    const meta = await sm.setSecret(name, value, options);
    sm.registerSecretResources(this.grantbound);
    if (
      options?.reloadModel !== false
      && !this.hasInjectedModel
      && (meta.name === 'OPENAI_API_KEY' || meta.name === 'ANTHROPIC_API_KEY')
    ) {
      const nextModel = createModel(undefined, this.workspace.root);
      if (nextModel) {
        this.model = nextModel;
        this.runtime.model = nextModel;
      }
    }
    return meta;
  }

  async updateSecretTargets(
    name: string,
    allow: string[],
    scope?: SecretScope,
  ): Promise<SecretMetadata | null> {
    const sm = this.getSecrets();
    const meta = await sm.updateSecretTargets(name, allow, scope);
    if (meta) {
      sm.registerSecretResources(this.grantbound);
    }
    return meta;
  }

  async deleteSecret(name: string, scope?: SecretScope): Promise<boolean> {
    return this.getSecrets().deleteSecret(name, scope);
  }

  listVars(): Array<{ name: string; value: string; scope: SecretScope }> {
    return this.getSecrets().listVars();
  }

  async setVar(name: string, value: string, scope?: SecretScope): Promise<void> {
    await this.getSecrets().setVar(name, value, scope);
  }

  async deleteVar(name: string, scope?: SecretScope): Promise<boolean> {
    return this.getSecrets().deleteVar(name, scope);
  }

  // ---- Pending Approvals & Sessions ----

  listPendingApprovals(): Array<{ sessionId: string; approval: ApprovalRequest }> {
    return [...this.pendingApprovals.values()].map(p => ({ sessionId: p.sessionId, approval: p.request }));
  }

  async listSessions(): Promise<SessionSummary[]> {
    const list = await this.store.listSessions(this.coder.id);
    return list.map(item => ({
      ...item,
      approvalMode: this.sessionModes.get(item.runId) ?? item.approvalMode ?? this.approvalMode,
    }));
  }

  async createSession(options: { title?: string; approvalMode?: ApprovalMode } = {}): Promise<SessionMeta> {
    const sessionId = randomUUID();
    const mode = options.approvalMode && isValidMode(options.approvalMode)
      ? options.approvalMode
      : this.approvalMode;
    this.sessionModes.set(sessionId, mode);
    applySessionApprovalMode(this.grantbound, sessionId, mode, this.coder.id);
    this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${sessionId}-`);
    return this.store.upsertSessionMeta(this.coder.id, sessionId, {
      title: options.title?.trim() || undefined,
      approvalMode: mode,
    });
  }

  async getSessionDetail(sessionId: string): Promise<SessionDetailDto> {
    const [meta, events] = await Promise.all([
      this.store.getSessionMeta(this.coder.id, sessionId),
      this.store.readSessionRaw(this.coder.id, sessionId),
    ]);
    const customMode = this.sessionModes.get(sessionId) ?? meta?.approvalMode;
    return {
      sessionId,
      title: meta?.title,
      approvalMode: customMode ?? this.approvalMode,
      hasCustomMode: Boolean(customMode),
      events,
      queuedMessages: this.listQueuedMessages(sessionId),
      createdAt: meta?.createdAt,
      updatedAt: meta?.updatedAt,
    };
  }

  async updateSession(
    sessionId: string,
    patch: { title?: string; approvalMode?: ApprovalMode },
  ): Promise<SessionMeta> {
    if (patch.approvalMode !== undefined) {
      if (!isValidMode(patch.approvalMode)) {
        throw new Error('invalid approvalMode');
      }
      this.sessionModes.set(sessionId, patch.approvalMode);
      applySessionApprovalMode(this.grantbound, sessionId, patch.approvalMode, this.coder.id);
      this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${sessionId}-`);
    }
    return this.store.upsertSessionMeta(this.coder.id, sessionId, {
      ...(patch.title !== undefined ? { title: patch.title.trim() } : {}),
      ...(patch.approvalMode !== undefined ? { approvalMode: patch.approvalMode } : {}),
    });
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    this.queuedMessages.delete(sessionId);
    this.pendingImmediateDispatch.delete(sessionId);
    this.cancelSession(sessionId);
    this.sessionModes.delete(sessionId);
    clearSessionApprovalMode(this.grantbound, sessionId, this.coder.id);
    this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${sessionId}-`);
    // Remove session-scoped views from memory
    for (let i = this.views.length - 1; i >= 0; i--) {
      if (this.views[i]?.sessionId === sessionId) {
        const removed = this.views.splice(i, 1)[0];
        if (removed) this.emit({ type: 'view_dismissed', viewId: removed.id });
      }
    }
    // Remove session-scoped allowlist rules belonging to this chat
    for (const rule of this.listAllowlistRules()) {
      if (rule.sessionId === sessionId) {
        this.grantbound.policy.remove(rule.id);
        this.removedPolicies.delete(rule.id);
      }
    }
    return this.store.deleteSession(this.coder.id, sessionId);
  }

  async forkSession(sourceRunId: string): Promise<{ sessionId: string; copiedEvents: number }> {
    const newId = randomUUID();
    const copiedEvents = await this.store.forkSession(this.coder.id, sourceRunId, newId);
    const sourceMode = this.sessionModes.get(sourceRunId);
    if (sourceMode) {
      this.sessionModes.set(newId, sourceMode);
      applySessionApprovalMode(this.grantbound, newId, sourceMode, this.coder.id);
      this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${newId}-`);
    }
    return { sessionId: newId, copiedEvents };
  }

  /** Prepare a capability execution from a Grantbound UI view so protected capabilities get a real HMAC inputHash. */
  async prepareAction(options: { capability: string; input: unknown }) {
    const prepared = await this.grantbound.prepare({
      subject: this.human,
      capability: options.capability,
      input: options.input,
      purpose: 'ui_action',
      context: { channel: 'gui', workspace: this.workspace.root },
    });
    return {
      capability: options.capability,
      inputHash: prepared.inputHash,
      requiresConfirmation: prepared.requiresConfirmation || PROTECTED_UI_ACTION_CAPABILITIES.has(options.capability),
      preview: prepared.preview,
      obligations: prepared.obligations,
    };
  }

  /** Execute a capability directly from a Grantbound UI view using its actionToken (as the human owner). */
  async executeAction(options: { capability: string; input: unknown; actionToken?: string; confirmation?: { inputHash: string } }) {
    if (PROTECTED_UI_ACTION_CAPABILITIES.has(options.capability) && !options.confirmation) {
      throw new Error(`VIEW_ACTION_FORBIDDEN_CAPABILITY:${options.capability} requires explicit confirmation before UI execution`);
    }
    return this.grantbound.executeWithResult({
      subject: this.human,
      capability: options.capability,
      input: options.input,
      actionToken: options.actionToken,
      confirmation: options.confirmation
        ? { inputHash: options.confirmation.inputHash, confirmedBy: this.human.id, approverSubject: this.human }
        : undefined,
      purpose: 'ui_action',
      context: { channel: 'gui', workspace: this.workspace.root },
    });
  }

  async resolveApproval(
    requestId: string,
    decision: {
      approved: boolean;
      reason?: string;
      alwaysAllow?: 'session' | 'workspace';
      commandPrefix?: string;
      pathPrefix?: string;
    },
  ): Promise<boolean> {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) return false;
    this.pendingApprovals.delete(requestId);

    if (decision.approved && decision.alwaysAllow) {
      await this.upsertAllowlistRule({
        capabilityId: pending.request.capability.id,
        commandPrefix: decision.commandPrefix,
        pathPrefix: decision.pathPrefix,
        scope: decision.alwaysAllow,
        sessionId: decision.alwaysAllow === 'session' ? pending.sessionId : undefined,
      });
      // If this chat was pinned to strict `ask` mode (priority 28), switch the chat to `allowlist` (priority 22)
      // so the allowlist rule the user just approved takes effect for subsequent calls in this chat.
      if (this.sessionModes.get(pending.sessionId) === 'ask') {
        this.setMode('allowlist', pending.sessionId);
      }
    }

    this.emit({ type: 'approval_resolved', sessionId: pending.sessionId, requestId, approved: decision.approved });

    if (decision.approved) {
      pending.resolve({
        approved: true,
        confirmation: {
          inputHash: pending.request.inputHash,
          confirmedBy: this.human.id,
          approverSubject: this.human,
        },
      });
    } else {
      pending.resolve({ approved: false, reason: decision.reason ?? 'User denied' });
    }
    return true;
  }

  cancelSession(sessionId: string): boolean {
    const ac = this.activeControllers.get(sessionId);
    if (!ac) return false;
    ac.abort();
    // Immediately unblock any non-detached pending approvals belonging to this parent chat turn.
    // Detached background subagents keep running and keep their own approval prompts alive.
    for (const [reqId, pending] of this.pendingApprovals) {
      if (pending.sessionId === sessionId && !pending.detached) {
        this.pendingApprovals.delete(reqId);
        this.emit({ type: 'approval_resolved', sessionId, requestId: reqId, approved: false });
        pending.resolve({ approved: false, reason: 'Session cancelled' });
      }
    }
    return true;
  }

  listSubagentRuns(sessionId?: string): SubagentRunRecord[] {
    return this.runtime.subagentJobs?.list(sessionId ? { parentSessionId: sessionId } : undefined) ?? [];
  }

  getSubagentRun(runId: string): SubagentRunRecord | undefined {
    return this.runtime.subagentJobs?.get(runId);
  }

  cancelSubagentRun(runId: string): boolean {
    return this.runtime.subagentJobs?.cancel(runId) ?? false;
  }

  isSessionRunning(sessionId: string): boolean {
    return this.activeControllers.has(sessionId);
  }

  listRunningSessions(): string[] {
    return [...this.activeControllers.keys()];
  }

  private closed = false;

  private toQueuedDto(item: QueuedMessageRecord): QueuedMessageDto {
    return {
      id: item.id,
      sessionId: item.sessionId,
      prompt: item.prompt,
      ...(item.attachments && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
      ...(item.approvalMode ? { approvalMode: item.approvalMode } : {}),
      ...(item.modelId ? { modelId: item.modelId } : {}),
      ...(item.model ? { model: item.model } : {}),
      ...(item.thinkingLevel ? { thinkingLevel: item.thinkingLevel } : {}),
      queuedAt: item.queuedAt,
    };
  }

  listQueuedMessages(sessionId: string): QueuedMessageDto[] {
    return (this.queuedMessages.get(sessionId) ?? []).map(item => this.toQueuedDto(item));
  }

  private emitQueueUpdated(sessionId: string): void {
    this.emit({ type: 'queue_updated', sessionId, queue: this.listQueuedMessages(sessionId) });
  }

  async enqueueMessage(options: {
    sessionId?: string;
    prompt: string;
    attachmentIds?: string[];
    maxTurns?: number;
    approvalMode?: ApprovalMode;
    modelId?: string;
    model?: string;
    thinkingLevel?: ThinkingLevel | string;
  }): Promise<
    | { sessionId: string; queued: false; promise: Promise<LoopResult> }
    | { sessionId: string; queued: true; queueItem: QueuedMessageDto; queue: QueuedMessageDto[] }
  > {
    const sessionId = options.sessionId ?? randomUUID();
    const trimmedPrompt = options.prompt.trim();
    const cleanAttachmentIds = Array.isArray(options.attachmentIds)
      ? [...new Set(options.attachmentIds.filter(id => typeof id === 'string' && ATTACHMENT_ID_REGEX.test(id)))].slice(
          0,
          MAX_ATTACHMENTS_PER_MESSAGE,
        )
      : [];
    if (!trimmedPrompt && cleanAttachmentIds.length === 0) {
      throw new Error('PROMPT_OR_ATTACHMENT_REQUIRED');
    }
    let normalizedThinking: ThinkingLevel | undefined;
    if (options.thinkingLevel !== undefined && String(options.thinkingLevel).trim() !== '') {
      normalizedThinking = normalizeThinkingLevel(String(options.thinkingLevel));
      if (!normalizedThinking) {
        throw new Error('INVALID_THINKING_LEVEL: expected default, off, low, medium, high, or max');
      }
    }
    if (!this.activeControllers.has(sessionId)) {
      const started = this.startMessage({
        sessionId,
        prompt: trimmedPrompt,
        attachmentIds: cleanAttachmentIds.length > 0 ? cleanAttachmentIds : undefined,
        maxTurns: options.maxTurns,
        approvalMode: options.approvalMode,
        modelId: options.modelId,
        model: options.model,
        thinkingLevel: normalizedThinking,
      });
      return { sessionId: started.sessionId, queued: false, promise: started.promise };
    }
    const existing = this.queuedMessages.get(sessionId) ?? [];
    if (existing.length >= 20) {
      throw new Error('QUEUE_FULL: Maximum 20 queued messages per chat.');
    }
    const attachments: MessageAttachment[] = [];
    for (const attId of cleanAttachmentIds) {
      const loaded = await this.getAttachment(attId);
      if (loaded) {
        attachments.push({
          id: loaded.meta.id,
          name: loaded.meta.name,
          mimeType: loaded.meta.mimeType,
          sizeBytes: loaded.meta.sizeBytes,
          kind: loaded.meta.kind,
          ...(loaded.meta.workspacePath ? { workspacePath: loaded.meta.workspacePath } : {}),
        });
      }
    }
    const record: QueuedMessageRecord = {
      id: `q_${randomUUID().slice(0, 12)}`,
      sessionId,
      prompt: trimmedPrompt,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(cleanAttachmentIds.length > 0 ? { attachmentIds: cleanAttachmentIds } : {}),
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      ...(options.approvalMode ? { approvalMode: options.approvalMode } : {}),
      ...(options.modelId?.trim() ? { modelId: options.modelId.trim() } : {}),
      ...(options.model?.trim() ? { model: options.model.trim() } : {}),
      ...(normalizedThinking ? { thinkingLevel: normalizedThinking } : {}),
      queuedAt: new Date().toISOString(),
    };
    existing.push(record);
    this.queuedMessages.set(sessionId, existing);
    this.emitQueueUpdated(sessionId);
    return {
      sessionId,
      queued: true,
      queueItem: this.toQueuedDto(record),
      queue: this.listQueuedMessages(sessionId),
    };
  }

  removeQueuedMessage(sessionId: string, queueId: string): boolean {
    const existing = this.queuedMessages.get(sessionId);
    if (!existing) return false;
    const idx = existing.findIndex(item => item.id === queueId);
    if (idx < 0) return false;
    existing.splice(idx, 1);
    if (existing.length === 0) this.queuedMessages.delete(sessionId);
    this.emitQueueUpdated(sessionId);
    return true;
  }

  sendQueuedMessageNow(sessionId: string, queueId: string): boolean {
    const existing = this.queuedMessages.get(sessionId);
    if (!existing) return false;
    const idx = existing.findIndex(item => item.id === queueId);
    if (idx < 0) return false;
    const [item] = existing.splice(idx, 1);
    if (!item) return false;
    if (existing.length === 0) this.queuedMessages.delete(sessionId);
    this.emitQueueUpdated(sessionId);
    if (this.activeControllers.has(sessionId)) {
      this.pendingImmediateDispatch.set(sessionId, item);
      this.cancelSession(sessionId);
    } else {
      const { promise } = this.startMessage({
        sessionId,
        prompt: item.prompt,
        attachmentIds: item.attachmentIds,
        maxTurns: item.maxTurns,
        approvalMode: item.approvalMode,
        modelId: item.modelId,
        model: item.model,
        thinkingLevel: item.thinkingLevel,
        fromQueueId: item.id,
      });
      promise.catch(() => {});
    }
    return true;
  }

  startMessage(options: {
    sessionId?: string;
    prompt: string;
    attachmentIds?: string[];
    maxTurns?: number;
    approvalMode?: ApprovalMode;
    modelId?: string;
    model?: string;
    thinkingLevel?: ThinkingLevel | string;
    fromQueueId?: string;
  }): { sessionId: string; promise: Promise<LoopResult> } {
    const sessionId = options.sessionId ?? randomUUID();
    if (this.activeControllers.has(sessionId)) {
      throw new Error('SESSION_ALREADY_RUNNING: Wait for the current response to finish or stop it before sending another message.');
    }
    let normalizedThinking: ThinkingLevel | undefined;
    if (options.thinkingLevel !== undefined && String(options.thinkingLevel).trim() !== '') {
      normalizedThinking = normalizeThinkingLevel(String(options.thinkingLevel));
      if (!normalizedThinking) {
        throw new Error('INVALID_THINKING_LEVEL: expected default, off, low, medium, high, or max');
      }
    }
    const requestedModelId = options.modelId?.trim() || undefined;
    const requestedModel = options.model?.trim() || undefined;
    const rawAttachmentIds = Array.isArray(options.attachmentIds) ? options.attachmentIds : [];

    if (options.approvalMode && isValidMode(options.approvalMode)) {
      this.sessionModes.set(sessionId, options.approvalMode);
      applySessionApprovalMode(this.grantbound, sessionId, options.approvalMode, this.coder.id);
      this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${sessionId}-`);
      void this.store.upsertSessionMeta(this.coder.id, sessionId, { approvalMode: options.approvalMode }).catch(() => {});
    }
    const effectiveMode = this.getMode(sessionId);
    const ac = new AbortController();
    this.activeControllers.set(sessionId, ac);

    const promise = (async (): Promise<LoopResult> => {
      try {
        const resolvedAtts = rawAttachmentIds.length > 0
          ? await this.resolveAttachmentsForTurn(rawAttachmentIds)
          : { attachments: [], images: [], promptContext: '' };

        this.emit({
          type: 'session_started',
          sessionId,
          mode: effectiveMode,
          ...(requestedModelId ? { modelId: requestedModelId } : {}),
          ...(normalizedThinking ? { thinkingLevel: normalizedThinking } : {}),
          ...(options.fromQueueId ? { fromQueueId: options.fromQueueId, prompt: options.prompt } : {}),
          ...(resolvedAtts.attachments.length > 0 ? { attachments: resolvedAtts.attachments } : {}),
        });

        let turnModel: LanguageModel | undefined;
        let resolvedModelId: string | undefined = requestedModelId;
        let resolvedModelLabel: string | undefined;
        let resolvedThinkingLevel: ThinkingLevel = normalizedThinking ?? 'default';
        let effectiveContextWindow = this.contextWindow;

        if (this.hasInjectedModel && this.model) {
          turnModel =
            normalizedThinking && typeof this.model.withReasoningEffort === 'function'
              ? this.model.withReasoningEffort(normalizedThinking)
              : this.model;
          const savedCfg = await loadUserConfig().catch(() => ({} as UserConfig));
          const matchedProfile = requestedModelId && requestedModelId !== 'default'
            ? savedCfg.models?.find(m => m.id === requestedModelId)
            : savedCfg.defaultModelId
              ? savedCfg.models?.find(m => m.id === savedCfg.defaultModelId)
              : undefined;
          resolvedModelId = matchedProfile?.id ?? requestedModelId;
          resolvedModelLabel = matchedProfile?.label ?? requestedModel ?? requestedModelId;
          if (!normalizedThinking && matchedProfile?.defaultThinking) {
            resolvedThinkingLevel = matchedProfile.defaultThinking;
            if (typeof this.model.withReasoningEffort === 'function') {
              turnModel = this.model.withReasoningEffort(resolvedThinkingLevel);
            }
          }
        } else {
          const modelOverrides: ModelConfigOverrides = {};
          if (requestedModelId && requestedModelId !== 'default') {
            modelOverrides.profileId = requestedModelId;
          }
          if (requestedModel) {
            modelOverrides.model = requestedModel;
          }
          if (normalizedThinking) {
            modelOverrides.thinkingLevel = normalizedThinking;
          }
          const hasOverrides = Object.keys(modelOverrides).length > 0;
          const resolvedCfg = resolveModelConfig(hasOverrides ? modelOverrides : undefined, this.workspace.root);
          if (!resolvedCfg) {
            if (modelOverrides.profileId) {
              const savedCfg = await loadUserConfig().catch(() => ({} as UserConfig));
              const exists = savedCfg.models?.some(m => m.id === modelOverrides.profileId);
              if (!exists) {
                throw new Error(`MODEL_NOT_FOUND: Configured model "${modelOverrides.profileId}" was not found.`);
              }
              throw new Error(
                `MODEL_NOT_CONFIGURED: Model "${modelOverrides.profileId}" is missing credentials. Add an API key or verify CLI availability in Settings -> General & Models.`,
              );
            }
            throw new Error(
              'MODEL_NOT_CONFIGURED: Configure an OpenAI, Anthropic, local Ollama, or Claude/Codex CLI provider in Settings -> General & Models.',
            );
          }
          turnModel = createModel(hasOverrides ? modelOverrides : undefined, this.workspace.root);
          if (!turnModel) {
            throw new Error(
              'MODEL_NOT_CONFIGURED: Configure an OpenAI, Anthropic, local Ollama, or Claude/Codex CLI provider in Settings -> General & Models.',
            );
          }
          if (!hasOverrides && !this.model) {
            this.model = turnModel;
            this.runtime.model = turnModel;
          }
          resolvedModelId = resolvedCfg.profileId ?? requestedModelId ?? 'default';
          resolvedModelLabel = resolvedCfg.label ?? (resolvedCfg.model || resolvedCfg.provider || 'default');
          resolvedThinkingLevel = normalizeThinkingLevel(resolvedCfg.reasoningEffort) ?? normalizedThinking ?? 'default';
          effectiveContextWindow = resolvedCfg.contextWindow ?? this.contextWindow;
        }

        const state = await loadHarnessState(this.workspace, this.store, this.coder.id);
        const session = new SessionLog(this.workspace, sessionId, this.store, this.coder.id);
        const secrets = this.getSecrets();
        const hooks = createDefaultHooks({
          workspace: this.workspace,
          grantbound: this.grantbound,
          subject: this.coder,
          postEditCommand: this.postEditCommand,
          verifyOnStopCommand: this.verifyOnStopCommand,
          redact: text => secrets.redactText(text),
          osSandbox: this.runtime.osSandbox ?? 'auto',
        });

        // Reconstruct prior conversation messages & persisted provenance when continuing an existing sessionId.
        // Always omit options.prompt from the system message so multi-turn sessions keep a byte-identical
        // system prompt prefix for KV prompt caching across turns.
        const provenanceSet = new Set<string>();
        const priorMeta = await this.store.getSessionMeta(this.coder.id, sessionId).catch(() => undefined);
        if (priorMeta?.provenance && priorMeta.provenance.length > 0) {
          for (const tag of priorMeta.provenance) provenanceSet.add(tag);
        }
        const sessionSubagentRuns = this.listSubagentRuns(sessionId);
        for (const run of sessionSubagentRuns) {
          for (const tag of run.provenance) provenanceSet.add(tag);
        }
        const initialProvenance = provenanceSet.size > 0 ? [...provenanceSet] : undefined;
        const history: ChatMessage[] = [];
        if (options.sessionId) {
          const priorEvents = await this.store.readSessionRaw(this.coder.id, sessionId).catch(() => []);
          let pendingAssistantParts: string[] = [];
          const flushAssistant = () => {
            if (pendingAssistantParts.length === 0) return;
            history.push({ role: 'assistant', content: pendingAssistantParts.join('\n') });
            pendingAssistantParts = [];
          };
          for (const ev of priorEvents as Array<{
            kind?: string;
            text?: string;
            attachments?: MessageAttachment[];
            name?: string;
            observation?: string;
          }>) {
            if (ev.kind === 'user' && (ev.text || (ev.attachments && ev.attachments.length > 0))) {
              flushAssistant();
              const attSummary = ev.attachments && ev.attachments.length > 0
                ? `\n[Attached files: ${ev.attachments.map(a => a.workspacePath ? `${a.name} (${a.workspacePath})` : a.name).join(', ')}]`
                : '';
              history.push({ role: 'user', content: `${ev.text ?? ''}${attSummary}`.trim() });
            } else if (ev.kind === 'assistant' && ev.text) {
              pendingAssistantParts.push(ev.text);
            } else if (ev.kind === 'tool' && ev.name) {
              const snippet = String(ev.observation ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
              pendingAssistantParts.push(`[prior tool ${ev.name}]: ${snippet}`);
            }
          }
          flushAssistant();
        }
        const initialMessages: ChatMessage[] = [
          { role: 'system', content: buildSystemPrompt(state, this.workspace.root) },
          ...history,
        ];

        const basePrompt = options.prompt.trim();
        const subagentSummaryContext = sessionSubagentRuns.length > 0
          ? `\n\n[Background subagents for this chat (call harness.subagent.status for full output or to wait): ${sessionSubagentRuns
              .slice(0, 8)
              .map(r => `${r.name} (${r.runId}): ${r.status}${r.turns ? `, ${r.turns} turns` : ''}${r.status === 'completed' && r.text ? ` — ${r.text.replace(/\s+/g, ' ').slice(0, 140)}` : ''}`)
              .join('; ')}]`
          : '';
        const modelPrompt = `${resolvedAtts.promptContext ? `${basePrompt || 'Please inspect the attached file(s).'}${resolvedAtts.promptContext}` : basePrompt}${subagentSummaryContext}`;

        const memoryTruncated = isMemoryPreviewTruncated(state.memory);
        const hasFeatures = Array.isArray(state.featureList) && state.featureList.length > 0;
        const mentionsMemory = /\b(memory|progress|remember|persist)\b/i.test(basePrompt);
        const mentionsAudit = /\b(audit|receipt|receipts|history|checkpoint|checkpoints|undo|revert|verify|chain|grantbound\.db)\b/i.test(basePrompt);
        const mentionsSubagent = /\b(subagent|sub-agent|specialist|persona|reusable agent|background|worker)\b/i.test(basePrompt);
        const hasSubagentRuns = sessionSubagentRuns.length > 0 || this.listSubagentRuns().length > 0;
        const mentionsArtifact = /\bartifact/i.test(basePrompt);
        const filterCapabilities = (cap: { id: string }): boolean => {
          if (cap.id === 'workspace.revert') return false;
          if (cap.id === 'harness.skill.read' && state.skills.length === 0) return false;
          if (cap.id === 'harness.features.read' && !hasFeatures) return false;
          if (cap.id === 'harness.memory.read' && !memoryTruncated && !mentionsMemory) {
            return false;
          }
          if ((cap.id === 'harness.memory.write_json' || cap.id === 'harness.memory.append_progress') && !mentionsMemory) {
            return false;
          }
          if (cap.id === 'harness.subagent.create' && !mentionsSubagent) return false;
          if ((cap.id === 'harness.subagent.status' || cap.id === 'harness.subagent.cancel') && !hasSubagentRuns && !mentionsSubagent) {
            return false;
          }
          if (cap.id === 'harness.artifact.read' && !mentionsArtifact) return false;
          if (cap.id === 'harness.audit.query' && !mentionsAudit) return false;
          return true;
        };

        const result = await runAgentLoop({
          grantbound: this.grantbound,
          coder: this.coder,
          workspace: this.workspace,
          state,
          model: turnModel,
          goal: basePrompt,
          userPromptForModel: modelPrompt,
          ...(resolvedAtts.attachments.length > 0 ? { userAttachments: resolvedAtts.attachments } : {}),
          ...(resolvedAtts.images.length > 0 ? { userImages: resolvedAtts.images } : {}),
          maxTurns: options.maxTurns ?? this.defaultMaxTurns ?? 40,
          contextWindow: effectiveContextWindow,
          session,
          secrets,
          initialMessages,
          initialProvenance,
          filterCapabilities,
          channel: 'gui',
          onBehalfOf: { id: this.human.id, type: this.human.type },
          checkpoints: this.runtime.checkpoints,
          signal: ac.signal,
          hooks,
          modelMeta: {
            ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
            ...(resolvedModelLabel ? { modelLabel: resolvedModelLabel } : {}),
            thinkingLevel: resolvedThinkingLevel,
          },
          callbacks: {
            onTextDelta: text => this.emit({ type: 'text_delta', sessionId, text }),
            onReasoningDelta: text => this.emit({ type: 'reasoning_delta', sessionId, text }),
            onToolStart: call => this.emit({ type: 'tool_start', sessionId, callId: call.id, name: call.name, arguments: call.arguments }),
            onToolProgress: (callId, chunk) => this.emit({ type: 'tool_progress', sessionId, callId, chunk }),
            onToolEnd: (call, receipt, observation) => this.emit({ type: 'tool_end', sessionId, callId: call.id, name: call.name, receipt, observation }),
            onProvenanceAdded: async provenance => {
              await this.store.upsertSessionMeta(this.coder.id, sessionId, { provenance }).catch(() => {});
            },
            onApprovalRequired: req => this.enqueueApproval(sessionId, req, ac.signal, false),
          },
        });
        if (result.provenance && result.provenance.length > 0) {
          await this.store.upsertSessionMeta(this.coder.id, sessionId, { provenance: result.provenance }).catch(() => {});
        }
        const { messages: _omittedMessages, ...streamResult } = result;
        this.emit({
          type: 'run_finished',
          sessionId,
          result: streamResult,
          ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
          ...(resolvedModelLabel ? { modelLabel: resolvedModelLabel } : {}),
          thinkingLevel: resolvedThinkingLevel,
        });
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.emit({ type: 'error', sessionId, message });
        throw err;
      } finally {
        this.activeControllers.delete(sessionId);
        if (!this.closed) {
          const immediate = this.pendingImmediateDispatch.get(sessionId);
          if (immediate) {
            this.pendingImmediateDispatch.delete(sessionId);
            const nextRun = this.startMessage({
              sessionId,
              prompt: immediate.prompt,
              attachmentIds: immediate.attachmentIds,
              maxTurns: immediate.maxTurns,
              approvalMode: immediate.approvalMode,
              modelId: immediate.modelId,
              model: immediate.model,
              thinkingLevel: immediate.thinkingLevel,
              fromQueueId: immediate.id,
            });
            nextRun.promise.catch(() => {});
          } else if (!ac.signal.aborted) {
            const q = this.queuedMessages.get(sessionId);
            const nextItem = q?.shift();
            if (nextItem) {
              if (q && q.length === 0) this.queuedMessages.delete(sessionId);
              this.emitQueueUpdated(sessionId);
              const nextRun = this.startMessage({
                sessionId,
                prompt: nextItem.prompt,
                attachmentIds: nextItem.attachmentIds,
                maxTurns: nextItem.maxTurns,
                approvalMode: nextItem.approvalMode,
                modelId: nextItem.modelId,
                model: nextItem.model,
                thinkingLevel: nextItem.thinkingLevel,
                fromQueueId: nextItem.id,
              });
              nextRun.promise.catch(() => {});
            }
          }
        }
      }
    })();

    return { sessionId, promise };
  }

  close(): void {
    this.closed = true;
    this.queuedMessages.clear();
    this.pendingImmediateDispatch.clear();
    this.unsubView();
    this.unsubSubagentJobs?.();
    this.runtime.subagentJobs?.cancelAll();
    if (this.voiceInstallAbort) {
      this.voiceInstallAbort.abort();
      this.voiceInstallAbort = null;
    }
    for (const name of [...this.mountedConnectors.keys()]) {
      this.unmountConnector(name);
    }
    for (const [reqId, pending] of this.pendingApprovals) {
      this.pendingApprovals.delete(reqId);
      pending.resolve({ approved: false, reason: 'Controller closed' });
    }
    for (const ac of this.activeControllers.values()) ac.abort();
    this.store.close();
  }
}
