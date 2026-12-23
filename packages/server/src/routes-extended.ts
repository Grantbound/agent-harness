import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  APPROVAL_MODES,
  generateDaemonSpec,
  isSensitiveHostPath,
  type ApprovalMode,
  type AskUserAnswers,
  type AutomationScheduleType,
  type AutomationSessionMode,
  type AutomationState,
  type CreateAutomationInput,
  type DeclarativeHooksConfig,
  type GitDiffScope,
  type PlanComment,
  type PlanStatus,
  type SecretScope,
  type SwarmTaskStatus,
  type UpdateAutomationInput,
} from '@grantbound/harness-engine';
import type { HarnessSessionController } from './controller.js';

const execFileAsync = promisify(execFile);

const VALID_APPROVAL_MODES: ReadonlySet<string> = new Set<ApprovalMode>(APPROVAL_MODES);
const MAX_PREVIEW_PORTS = 20;

const VALID_GIT_DIFF_SCOPES: ReadonlySet<string> = new Set<GitDiffScope>([
  'uncommitted',
  'staged',
  'branch',
  'commit',
]);

const VALID_PLAN_STATUSES: ReadonlySet<string> = new Set<PlanStatus>([
  'draft',
  'awaiting_approval',
  'approved',
  'rejected',
]);

const VALID_SWARM_TASK_STATUSES: ReadonlySet<string> = new Set<SwarmTaskStatus>([
  'pending',
  'in_progress',
  'done',
  'blocked',
]);

const VALID_AUTOMATION_SCHEDULE_TYPES: ReadonlySet<string> = new Set<AutomationScheduleType>([
  'cron',
  'one_off',
]);

const VALID_AUTOMATION_STATES: ReadonlySet<string> = new Set<AutomationState>([
  'active',
  'paused',
  'completed',
  'error',
]);

const VALID_AUTOMATION_SESSION_MODES: ReadonlySet<string> = new Set<AutomationSessionMode>([
  'new',
  'same',
]);

export interface DaemonStatusDto {
  platform: NodeJS.Platform;
  manager: 'launchd' | 'systemd' | 'unsupported';
  supported: boolean;
  installed: boolean;
  running: boolean;
  unitPath: string;
  template: string;
  installHint: string;
  uninstallHint: string;
}

export interface RemotePairingDto {
  url: string;
  host: string;
  port: number;
  loopbackOnly: boolean;
  lanAddresses: string[];
  lanUrls: string[];
  authRequired: boolean;
  tokenHint: { configured: boolean; hint: string | null; length: number };
}

export interface ExtendedRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  path: string;
  urlObj: URL;
  controller: HarnessSessionController;
  allowedOrigins: Set<string>;
  host: string;
  port: number;
  authToken?: string;
  readJsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  sendJson: (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    body: unknown,
    allowedOrigins: Set<string>,
  ) => void;
  safeDecodeParam: (value: string) => string;
}

function isLoopbackHost(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, '');
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

function parseOptionalInt(raw: string | null, min: number, max: number): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function parseOptionalStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  return val.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim());
}

function parseOptionalStringRecord(val: unknown): Record<string, string> | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function isWithinRoot(candidateReal: string, rootReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  if (!rel) return true;
  if (isAbsolute(rel) || rel.split(sep)[0] === '..') return false;
  const segments = rel.split(sep).filter(Boolean).map(s => s.toLowerCase());
  if (segments.includes('.git') || segments.includes('.harness')) return false;
  return true;
}

async function resolveOptionalCwd(
  raw: unknown,
  controller: HarnessSessionController,
): Promise<{ cwd?: string; error?: { status: number; message: string } }> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'string') {
    return { error: { status: 400, message: 'cwd must be a string' } };
  }
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const workspaceRoot = controller.workspace.root;
  const resolved = resolve(workspaceRoot, trimmed);
  if (isSensitiveHostPath(resolved)) {
    return { error: { status: 403, message: 'Refusing to access sensitive host directory' } };
  }
  const candidateReal = await realpath(resolved).catch(() => resolved);
  if (isSensitiveHostPath(candidateReal)) {
    return { error: { status: 403, message: 'Refusing to access sensitive host directory' } };
  }
  // Allow verified git worktrees attached to this workspace (including .harness/worktrees/*)
  const worktrees = await controller.listWorktrees().catch(() => []);
  for (const wt of worktrees) {
    const wtReal = await realpath(wt.path).catch(() => resolve(wt.path));
    if (isWithinRoot(candidateReal, wtReal)) {
      return { cwd: candidateReal };
    }
  }
  const rootReal = await realpath(workspaceRoot).catch(() => resolve(workspaceRoot));
  if (isWithinRoot(candidateReal, rootReal)) {
    return { cwd: candidateReal };
  }
  return {
    error: {
      status: 403,
      message: 'OUTSIDE_WORKSPACE: cwd must reside within the active workspace or one of its verified git worktrees',
    },
  };
}

function classifyErrorStatus(err: unknown, defaultStatus = 400): number {
  const msg = err instanceof Error ? err.message : String(err);
  if (
    msg.includes('WORKSPACE_INTERNAL_PATH_DENIED')
    || msg.includes('WORKSPACE_WRITE_DENIED')
    || msg.includes('SUBAGENT_RECURSIVE_DELEGATION_DENIED')
    || msg.includes('SENSITIVE_HOST_PATH')
    || msg.includes('FORBIDDEN')
    || msg.includes('SSRF')
    || msg.includes('PATH_TRAVERSAL')
    || msg.includes('OUTSIDE_WORKSPACE')
    || msg.includes('outside allowed')
  ) {
    return 403;
  }
  if (
    msg.includes('NOT_FOUND')
    || msg.includes('ENOENT')
    || /not found/i.test(msg)
    || /unknown (terminal|background task|task|automation)/i.test(msg)
  ) {
    return 404;
  }
  if (msg.includes('CONFLICT') || /already running/i.test(msg)) {
    return 409;
  }
  return defaultStatus;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

async function detectDaemonStatus(
  controller: HarnessSessionController,
  port: number,
): Promise<DaemonStatusDto> {
  const platform = process.platform;
  const supported = platform === 'darwin' || platform === 'linux';
  const manager: DaemonStatusDto['manager'] = platform === 'darwin'
    ? 'launchd'
    : platform === 'linux'
      ? 'systemd'
      : 'unsupported';

  // Never include live authToken in the generated template returned over HTTP
  const spec = generateDaemonSpec({
    platform: platform === 'darwin' ? 'darwin' : 'linux',
    binPath: process.argv[1] || 'grantbound',
    workspaceDir: controller.workspace.root,
    port,
    mode: controller.getMode(),
  });

  const installed = supported && existsSync(spec.unitPath);
  let running = false;

  if (installed) {
    if (platform === 'linux') {
      try {
        const { stdout } = await execFileAsync(
          'systemctl',
          ['--user', 'is-active', 'grantbound-studio.service'],
          { timeout: 1_500 },
        );
        running = stdout.trim() === 'active';
      } catch {
        running = false;
      }
    } else if (platform === 'darwin') {
      try {
        const { stdout } = await execFileAsync(
          'launchctl',
          ['list', 'dev.grantbound.studio'],
          { timeout: 1_500 },
        );
        running = stdout.includes('dev.grantbound.studio');
      } catch {
        running = false;
      }
    }
  }

  return {
    platform,
    manager,
    supported,
    installed,
    running,
    unitPath: spec.unitPath,
    template: spec.content,
    installHint: spec.installHint,
    uninstallHint: spec.uninstallHint,
  };
}

function buildRemotePairingInfo(host: string, port: number, authToken?: string): RemotePairingDto {
  const displayHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const url = `http://${displayHost}:${port}`;
  const lanSet = new Set<string>();
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.address) {
        lanSet.add(info.address);
      }
    }
  }
  const lanAddresses = [...lanSet].sort();
  const lanUrls = lanAddresses.map(ip => `http://${ip}:${port}`);
  const configured = Boolean(authToken);
  // Never expose raw prefix/suffix characters of authToken over the API
  const hint = configured ? '••••...••••' : null;

  return {
    url,
    host,
    port,
    loopbackOnly: isLoopbackHost(host),
    lanAddresses,
    lanUrls,
    authRequired: configured,
    tokenHint: {
      configured,
      hint,
      length: authToken?.length ?? 0,
    },
  };
}

/**
 * Handles all Wave 3 extended API routes.
 * MUST be invoked inside `http.ts` AFTER Host/Origin validation and Bearer/cookie auth!
 * Returns `true` if the route matched and a response was sent, `false` otherwise.
 */
export async function handleExtendedRoutes(ctx: ExtendedRouteContext): Promise<boolean> {
  const {
    req,
    res,
    method,
    path,
    urlObj,
    controller,
    allowedOrigins,
    host,
    port,
    authToken,
    readJsonBody,
    sendJson,
    safeDecodeParam,
  } = ctx;

  const reply = (status: number, body: unknown) => sendJson(req, res, status, body, allowedOrigins);
  const replyErr = (err: unknown, fallback: string, defaultStatus = 400) => {
    reply(classifyErrorStatus(err, defaultStatus), { error: errorMessage(err, fallback) });
  };

  // =========================================================================
  // 1. Inbox & Workspace
  // =========================================================================

  if (method === 'GET' && path === '/api/inbox') {
    reply(200, await controller.getInboxSummary());
    return true;
  }

  if (method === 'GET' && path === '/api/workspace/tree') {
    const maxDepth = parseOptionalInt(urlObj.searchParams.get('maxDepth'), 1, 12);
    const maxEntries = parseOptionalInt(urlObj.searchParams.get('maxEntries'), 1, 5_000);
    try {
      const tree = await controller.getWorkspaceFileTree(maxDepth, maxEntries);
      reply(200, { workspace: controller.workspace.root, tree });
    } catch (err) {
      replyErr(err, 'Unable to read workspace tree');
    }
    return true;
  }

  if (method === 'PUT' && path === '/api/workspace/file') {
    const body = await readJsonBody(req);
    const filePath = typeof body.path === 'string' ? body.path.trim() : '';
    if (!filePath || typeof body.content !== 'string') {
      reply(400, { error: 'path and content strings are required' });
      return true;
    }
    try {
      const result = await controller.writeWorkspaceFile(filePath, body.content);
      reply(200, result);
    } catch (err) {
      replyErr(err, 'Unable to write workspace file');
    }
    return true;
  }

  if (method === 'GET' && path === '/api/workspace/search') {
    const q = (urlObj.searchParams.get('q') ?? '').trim();
    const limit = parseOptionalInt(urlObj.searchParams.get('limit'), 1, 200);
    if (!q) {
      reply(200, { query: '', results: [] });
      return true;
    }
    try {
      const results = await controller.searchSessionsFullText(q, limit);
      reply(200, { query: q, results });
    } catch (err) {
      replyErr(err, 'Search failed');
    }
    return true;
  }

  if (method === 'GET' && path === '/api/workspace/trust') {
    reply(200, await controller.getWorkspaceTrust());
    return true;
  }

  if (method === 'PUT' && path === '/api/workspace/trust') {
    const body = await readJsonBody(req);
    if (typeof body.trusted !== 'boolean') {
      reply(400, { error: 'trusted boolean is required' });
      return true;
    }
    reply(200, await controller.setWorkspaceTrust(body.trusted));
    return true;
  }

  if (method === 'GET' && path === '/api/usage') {
    reply(200, await controller.getWorkspaceUsageSummary());
    return true;
  }

  // =========================================================================
  // 2. Session Ergonomics
  // =========================================================================

  const steerMatch = path.match(/^\/api\/sessions\/([^/]+)\/steer$/);
  if (method === 'POST' && steerMatch) {
    const sid = safeDecodeParam(steerMatch[1]!);
    const body = await readJsonBody(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) {
      reply(400, { error: 'text is required' });
      return true;
    }
    try {
      reply(200, controller.steerSession(sid, text));
    } catch (err) {
      replyErr(err, 'Unable to queue steer message');
    }
    return true;
  }

  const sideQuestionMatch = path.match(/^\/api\/sessions\/([^/]+)\/side-question$/);
  if (method === 'POST' && sideQuestionMatch) {
    const sid = safeDecodeParam(sideQuestionMatch[1]!);
    const body = await readJsonBody(req);
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question) {
      reply(400, { error: 'question is required' });
      return true;
    }
    try {
      const result = await controller.askSideQuestion(sid, question, {
        modelId: typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : undefined,
        model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
        thinkingLevel: typeof body.thinkingLevel === 'string' && body.thinkingLevel.trim() ? body.thinkingLevel.trim() : undefined,
      });
      reply(200, result);
    } catch (err) {
      const msg = errorMessage(err, 'Side question failed');
      const status = msg.startsWith('MODEL_NOT_FOUND')
        ? 404
        : msg.startsWith('MODEL_NOT_CONFIGURED') || msg.startsWith('INVALID_THINKING_LEVEL') || msg.startsWith('SIDE_QUESTION_REQUIRED')
          ? 400
          : 502;
      reply(status, { error: msg });
    }
    return true;
  }

  const rewindMatch = path.match(/^\/api\/sessions\/([^/]+)\/rewind$/);
  if (method === 'POST' && rewindMatch) {
    const sid = safeDecodeParam(rewindMatch[1]!);
    const body = await readJsonBody(req);
    const upTo = body.upToMessageIndex;
    if (typeof upTo !== 'number' || !Number.isInteger(upTo) || upTo < -1) {
      reply(400, { error: 'upToMessageIndex must be an integer >= -1' });
      return true;
    }
    if (controller.isSessionRunning(sid)) {
      reply(409, { error: 'Cannot rewind a session while it is running' });
      return true;
    }
    try {
      const result = await controller.rewindSession(sid, upTo, {
        revertFiles: body.revertFiles === true,
      });
      reply(200, result);
    } catch (err) {
      replyErr(err, 'Rewind failed');
    }
    return true;
  }

  const editRegenMatch = path.match(/^\/api\/sessions\/([^/]+)\/edit-regenerate$/);
  if (method === 'POST' && editRegenMatch) {
    const sid = safeDecodeParam(editRegenMatch[1]!);
    const body = await readJsonBody(req);
    const messageIndex = body.messageIndex;
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (typeof messageIndex !== 'number' || !Number.isInteger(messageIndex) || messageIndex < 0) {
      reply(400, { error: 'messageIndex must be a non-negative integer' });
      return true;
    }
    if (!content) {
      reply(400, { error: 'content is required' });
      return true;
    }
    if (controller.isSessionRunning(sid)) {
      reply(409, { error: 'This chat is already running. Stop the current response before editing and regenerating.' });
      return true;
    }
    try {
      const { sessionId, promise } = await controller.editAndRegenerateMessage(sid, messageIndex, content);
      promise.catch(() => {});
      reply(202, { sessionId });
    } catch (err) {
      replyErr(err, 'Edit and regenerate failed');
    }
    return true;
  }

  const compactMatch = path.match(/^\/api\/sessions\/([^/]+)\/compact$/);
  if (method === 'POST' && compactMatch) {
    const sid = safeDecodeParam(compactMatch[1]!);
    const body = await readJsonBody(req);
    const fromIndex = body.fromIndex;
    const upToIndex = body.upToIndex;
    if (fromIndex !== undefined && (typeof fromIndex !== 'number' || !Number.isInteger(fromIndex) || fromIndex < 0)) {
      reply(400, { error: 'fromIndex must be a non-negative integer' });
      return true;
    }
    if (upToIndex !== undefined && (typeof upToIndex !== 'number' || !Number.isInteger(upToIndex) || upToIndex < 0)) {
      reply(400, { error: 'upToIndex must be a non-negative integer' });
      return true;
    }
    try {
      const result = await controller.compactSession(sid, {
        fromIndex: fromIndex as number | undefined,
        upToIndex: upToIndex as number | undefined,
      });
      reply(200, result);
    } catch (err) {
      replyErr(err, 'Compact failed');
    }
    return true;
  }

  const sessionUsageMatch = path.match(/^\/api\/sessions\/([^/]+)\/usage$/);
  if (method === 'GET' && sessionUsageMatch) {
    const sid = safeDecodeParam(sessionUsageMatch[1]!);
    const usage = await controller.getSessionUsage(sid);
    reply(200, { sessionId: sid, usage: usage ?? null });
    return true;
  }

  const atifMatch = path.match(/^\/api\/sessions\/([^/]+)\/atif$/);
  if (method === 'GET' && atifMatch) {
    const sid = safeDecodeParam(atifMatch[1]!);
    try {
      const trajectory = await controller.exportSessionAtif(sid);
      const download = urlObj.searchParams.get('download') === '1' || urlObj.searchParams.get('download') === 'true';
      if (download) {
        const safeName = sid.replace(/[^a-zA-Z0-9._-]/g, '_');
        res.setHeader('content-disposition', `attachment; filename="session-${safeName}.atif.json"`);
      }
      reply(200, trajectory);
    } catch (err) {
      replyErr(err, 'Unable to export ATIF trajectory');
    }
    return true;
  }

  const sessionWorktreeMatch = path.match(/^\/api\/sessions\/([^/]+)\/worktree$/);
  if (sessionWorktreeMatch) {
    const sid = safeDecodeParam(sessionWorktreeMatch[1]!);
    if (method === 'GET') {
      reply(200, { sessionId: sid, worktreePath: controller.getSessionWorktree(sid) ?? null });
      return true;
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      const rawPath = body.worktreePath;
      if (rawPath !== null && rawPath !== undefined && typeof rawPath !== 'string') {
        reply(400, { error: 'worktreePath must be a string or null' });
        return true;
      }
      let validatedPath: string | null = null;
      if (typeof rawPath === 'string' && rawPath.trim()) {
        const cwdCheck = await resolveOptionalCwd(rawPath, controller);
        if (cwdCheck.error) {
          reply(cwdCheck.error.status, { error: cwdCheck.error.message });
          return true;
        }
        validatedPath = cwdCheck.cwd ?? null;
      }
      try {
        reply(200, controller.setSessionWorktree(sid, validatedPath));
      } catch (err) {
        replyErr(err, 'Unable to update session worktree');
      }
      return true;
    }
  }

  const planApproveMatch = path.match(/^\/api\/sessions\/([^/]+)\/plan\/approve$/);
  if (method === 'POST' && planApproveMatch) {
    const sid = safeDecodeParam(planApproveMatch[1]!);
    try {
      reply(200, controller.approveSessionPlan(sid));
    } catch (err) {
      replyErr(err, 'Unable to approve session plan');
    }
    return true;
  }

  const planCommentItemMatch = path.match(/^\/api\/sessions\/([^/]+)\/plan\/comments\/([^/]+)$/);
  if (method === 'PATCH' && planCommentItemMatch) {
    const sid = safeDecodeParam(planCommentItemMatch[1]!);
    const commentId = safeDecodeParam(planCommentItemMatch[2]!);
    const body = await readJsonBody(req);
    const resolved = body.resolved === undefined ? true : Boolean(body.resolved);
    const comment = controller.resolvePlanComment(sid, commentId, resolved);
    if (!comment) {
      reply(404, { error: 'Plan comment not found' });
      return true;
    }
    reply(200, { comment });
    return true;
  }

  const planCommentsMatch = path.match(/^\/api\/sessions\/([^/]+)\/plan\/comments$/);
  if (method === 'POST' && planCommentsMatch) {
    const sid = safeDecodeParam(planCommentsMatch[1]!);
    const body = await readJsonBody(req);
    const lineStart = body.lineStart;
    const commentBody = typeof body.body === 'string' ? body.body.trim() : '';
    if (typeof lineStart !== 'number' || !Number.isInteger(lineStart) || lineStart < 1) {
      reply(400, { error: 'lineStart must be a positive integer' });
      return true;
    }
    if (!commentBody) {
      reply(400, { error: 'body is required' });
      return true;
    }
    const lineEnd = body.lineEnd;
    if (lineEnd !== undefined && (typeof lineEnd !== 'number' || !Number.isInteger(lineEnd) || lineEnd < lineStart)) {
      reply(400, { error: 'lineEnd must be an integer >= lineStart' });
      return true;
    }
    try {
      const comment = controller.addPlanComment(sid, {
        id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined,
        lineStart,
        lineEnd: lineEnd as number | undefined,
        quote: typeof body.quote === 'string' ? body.quote : undefined,
        body: commentBody,
      });
      reply(201, { comment });
    } catch (err) {
      replyErr(err, 'Unable to add plan comment');
    }
    return true;
  }

  const planMatch = path.match(/^\/api\/sessions\/([^/]+)\/plan$/);
  if (planMatch) {
    const sid = safeDecodeParam(planMatch[1]!);
    if (method === 'GET') {
      reply(200, { sessionId: sid, plan: controller.getSessionPlan(sid) ?? null });
      return true;
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      if (body.status !== undefined && (typeof body.status !== 'string' || !VALID_PLAN_STATUSES.has(body.status))) {
        reply(400, { error: 'invalid plan status (expected draft, awaiting_approval, approved, or rejected)' });
        return true;
      }
      try {
        const plan = controller.saveSessionPlan(sid, {
          title: typeof body.title === 'string' ? body.title : undefined,
          markdown: typeof body.markdown === 'string' ? body.markdown : undefined,
          status: body.status as PlanStatus | undefined,
          comments: Array.isArray(body.comments) ? (body.comments as PlanComment[]) : undefined,
        });
        reply(200, { plan });
      } catch (err) {
        replyErr(err, 'Unable to save plan');
      }
      return true;
    }
  }

  const stepsMatch = path.match(/^\/api\/sessions\/([^/]+)\/steps$/);
  if (method === 'GET' && stepsMatch) {
    const sid = safeDecodeParam(stepsMatch[1]!);
    reply(200, { sessionId: sid, steps: controller.getSessionSteps(sid) ?? null });
    return true;
  }

  // =========================================================================
  // 3. AskUser
  // =========================================================================

  if (method === 'GET' && path === '/api/questions') {
    const sessionId = urlObj.searchParams.get('sessionId')?.trim() || undefined;
    reply(200, { questions: controller.listPendingQuestions(sessionId) });
    return true;
  }

  const questionAnswerMatch = path.match(/^\/api\/questions\/([^/]+)\/answer$/);
  if (method === 'POST' && questionAnswerMatch) {
    const qid = safeDecodeParam(questionAnswerMatch[1]!);
    const body = await readJsonBody(req);
    if (!body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers)) {
      reply(400, { error: 'answers object is required' });
      return true;
    }
    const answered = controller.answerQuestion(qid, body.answers as AskUserAnswers);
    reply(answered ? 200 : 404, answered ? { answered: true } : { answered: false, error: 'Question not found' });
    return true;
  }

  const questionSkipMatch = path.match(/^\/api\/questions\/([^/]+)\/skip$/);
  if (method === 'POST' && questionSkipMatch) {
    const qid = safeDecodeParam(questionSkipMatch[1]!);
    const skipped = controller.skipQuestion(qid);
    reply(skipped ? 200 : 404, skipped ? { skipped: true } : { skipped: false, error: 'Question not found' });
    return true;
  }

  // =========================================================================
  // 4. Git & Worktrees
  // =========================================================================

  if (method === 'GET' && path === '/api/git/status') {
    const cwdCheck = await resolveOptionalCwd(urlObj.searchParams.get('cwd') ?? undefined, controller);
    if (cwdCheck.error) {
      reply(cwdCheck.error.status, { error: cwdCheck.error.message });
      return true;
    }
    try {
      reply(200, await controller.getGitStatus(cwdCheck.cwd));
    } catch (err) {
      replyErr(err, 'Failed to read git status');
    }
    return true;
  }

  if (method === 'GET' && path === '/api/git/diff') {
    const cwdCheck = await resolveOptionalCwd(urlObj.searchParams.get('cwd') ?? undefined, controller);
    if (cwdCheck.error) {
      reply(cwdCheck.error.status, { error: cwdCheck.error.message });
      return true;
    }
    const rawScope = urlObj.searchParams.get('scope')?.trim() || undefined;
    if (rawScope && !VALID_GIT_DIFF_SCOPES.has(rawScope)) {
      reply(400, { error: 'invalid scope (expected uncommitted, staged, branch, or commit)' });
      return true;
    }
    const baseRef = urlObj.searchParams.get('baseRef')?.trim() || undefined;
    const diffPath = urlObj.searchParams.get('path')?.trim() || undefined;
    const contextLines = parseOptionalInt(urlObj.searchParams.get('contextLines'), 0, 50);
    const includeUntrackedParam = urlObj.searchParams.get('includeUntracked');
    const includeUntracked = includeUntrackedParam === null
      ? undefined
      : includeUntrackedParam === '1' || includeUntrackedParam === 'true';
    try {
      const files = await controller.getGitDiff({
        scope: rawScope as GitDiffScope | undefined,
        baseRef,
        path: diffPath,
        contextLines,
        includeUntracked,
        cwd: cwdCheck.cwd,
      });
      reply(200, { files });
    } catch (err) {
      replyErr(err, 'Failed to compute git diff');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/git/stage') {
    const body = await readJsonBody(req);
    const paths = parseOptionalStringArray(body.paths);
    if (!paths || paths.length === 0) {
      reply(400, { error: 'paths array is required' });
      return true;
    }
    const cwdCheck = await resolveOptionalCwd(body.cwd, controller);
    if (cwdCheck.error) {
      reply(cwdCheck.error.status, { error: cwdCheck.error.message });
      return true;
    }
    try {
      reply(200, await controller.gitStage(paths, cwdCheck.cwd));
    } catch (err) {
      replyErr(err, 'Failed to stage files');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/git/unstage') {
    const body = await readJsonBody(req);
    const paths = parseOptionalStringArray(body.paths);
    if (!paths || paths.length === 0) {
      reply(400, { error: 'paths array is required' });
      return true;
    }
    const cwdCheck = await resolveOptionalCwd(body.cwd, controller);
    if (cwdCheck.error) {
      reply(cwdCheck.error.status, { error: cwdCheck.error.message });
      return true;
    }
    try {
      reply(200, await controller.gitUnstage(paths, cwdCheck.cwd));
    } catch (err) {
      replyErr(err, 'Failed to unstage files');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/git/discard') {
    const body = await readJsonBody(req);
    const paths = parseOptionalStringArray(body.paths);
    if (!paths || paths.length === 0) {
      reply(400, { error: 'paths array is required' });
      return true;
    }
    const cwdCheck = await resolveOptionalCwd(body.cwd, controller);
    if (cwdCheck.error) {
      reply(cwdCheck.error.status, { error: cwdCheck.error.message });
      return true;
    }
    try {
      reply(200, await controller.gitDiscard(paths, cwdCheck.cwd));
    } catch (err) {
      replyErr(err, 'Failed to discard changes');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/git/stage-hunk') {
    const body = await readJsonBody(req);
    const patch = typeof body.patch === 'string' ? body.patch : '';
    if (!patch.trim()) {
      reply(400, { error: 'patch string is required' });
      return true;
    }
    const cwdCheck = await resolveOptionalCwd(body.cwd, controller);
    if (cwdCheck.error) {
      reply(cwdCheck.error.status, { error: cwdCheck.error.message });
      return true;
    }
    try {
      reply(200, await controller.gitStageHunk(patch, cwdCheck.cwd));
    } catch (err) {
      replyErr(err, 'Failed to stage hunk');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/git/commit') {
    const body = await readJsonBody(req);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) {
      reply(400, { error: 'commit message is required' });
      return true;
    }
    const cwdCheck = await resolveOptionalCwd(body.cwd, controller);
    if (cwdCheck.error) {
      reply(cwdCheck.error.status, { error: cwdCheck.error.message });
      return true;
    }
    try {
      reply(
        200,
        await controller.gitCommit(message, {
          amend: body.amend === true,
          allowEmpty: body.allowEmpty === true,
          cwd: cwdCheck.cwd,
        }),
      );
    } catch (err) {
      replyErr(err, 'Failed to commit');
    }
    return true;
  }

  if (method === 'GET' && path === '/api/git/branches') {
    const cwdCheck = await resolveOptionalCwd(urlObj.searchParams.get('cwd') ?? undefined, controller);
    if (cwdCheck.error) {
      reply(cwdCheck.error.status, { error: cwdCheck.error.message });
      return true;
    }
    try {
      reply(200, { branches: await controller.gitListBranches(cwdCheck.cwd) });
    } catch (err) {
      replyErr(err, 'Failed to list git branches');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/git/checkout') {
    const body = await readJsonBody(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {
      reply(400, { error: 'branch name is required' });
      return true;
    }
    const cwdCheck = await resolveOptionalCwd(body.cwd, controller);
    if (cwdCheck.error) {
      reply(cwdCheck.error.status, { error: cwdCheck.error.message });
      return true;
    }
    try {
      const baseRef = typeof body.baseRef === 'string' && body.baseRef.trim() ? body.baseRef.trim() : undefined;
      reply(200, await controller.gitCheckoutBranch(name, body.create === true, baseRef, cwdCheck.cwd));
    } catch (err) {
      replyErr(err, 'Failed to checkout branch');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/git/push') {
    const body = await readJsonBody(req);
    const cwdCheck = await resolveOptionalCwd(body.cwd, controller);
    if (cwdCheck.error) {
      reply(cwdCheck.error.status, { error: cwdCheck.error.message });
      return true;
    }
    const remote = typeof body.remote === 'string' && body.remote.trim() ? body.remote.trim() : undefined;
    const branch = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined;
    try {
      reply(
        200,
        await controller.gitPush(remote, branch, {
          setUpstream: body.setUpstream === true,
          forceWithLease: body.forceWithLease === true,
          cwd: cwdCheck.cwd,
        }),
      );
    } catch (err) {
      replyErr(err, 'Failed to push branch');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/git/pr') {
    const body = await readJsonBody(req);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) {
      reply(400, { error: 'PR title is required' });
      return true;
    }
    const cwdCheck = await resolveOptionalCwd(body.cwd, controller);
    if (cwdCheck.error) {
      reply(cwdCheck.error.status, { error: cwdCheck.error.message });
      return true;
    }
    try {
      reply(
        201,
        await controller.gitCreatePr({
          title,
          body: typeof body.body === 'string' ? body.body : undefined,
          base: typeof body.base === 'string' && body.base.trim() ? body.base.trim() : undefined,
          head: typeof body.head === 'string' && body.head.trim() ? body.head.trim() : undefined,
          draft: body.draft === true,
          cwd: cwdCheck.cwd,
        }),
      );
    } catch (err) {
      replyErr(err, 'Failed to create pull request');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/git/worktrees/merge') {
    const body = await readJsonBody(req);
    const worktreePath = typeof body.path === 'string' ? body.path.trim() : '';
    if (!worktreePath) {
      reply(400, { error: 'worktree path is required' });
      return true;
    }
    const strategy = body.strategy === 'squash' || body.squash === true
      ? 'squash'
      : body.strategy === 'merge'
        ? 'merge'
        : undefined;
    const removeAfterMerge = body.removeAfterMerge !== undefined
      ? Boolean(body.removeAfterMerge)
      : body.removeAfter !== undefined
        ? Boolean(body.removeAfter)
        : undefined;
    try {
      const result = await controller.mergeWorktree(worktreePath, {
        targetBranch: typeof body.targetBranch === 'string' && body.targetBranch.trim() ? body.targetBranch.trim() : undefined,
        strategy,
        commitMessage: typeof body.commitMessage === 'string' ? body.commitMessage : undefined,
        noFastForward: body.noFastForward === true,
        abortOnConflict: body.abortOnConflict === undefined ? undefined : Boolean(body.abortOnConflict),
        removeAfterMerge,
        deleteBranchAfterMerge: body.deleteBranchAfterMerge === true,
      });
      reply(result.merged ? 200 : 409, result);
    } catch (err) {
      replyErr(err, 'Failed to merge worktree');
    }
    return true;
  }

  if (path === '/api/git/worktrees') {
    if (method === 'GET') {
      try {
        reply(200, { worktrees: await controller.listWorktrees() });
      } catch (err) {
        replyErr(err, 'Failed to list worktrees');
      }
      return true;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const name = typeof body.name === 'string' && body.name.trim()
        ? body.name.trim()
        : typeof body.slug === 'string' && body.slug.trim()
          ? body.slug.trim()
          : undefined;
      const includeFiles = body.includeFiles !== undefined
        ? Boolean(body.includeFiles)
        : body.copyIncluded !== undefined
          ? Boolean(body.copyIncluded)
          : undefined;
      const location = body.location === 'sibling' || body.location === 'harness' ? body.location : undefined;
      try {
        const result = await controller.createWorktree({
          name,
          branch: typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined,
          baseRef: typeof body.baseRef === 'string' && body.baseRef.trim() ? body.baseRef.trim() : undefined,
          createBranch: body.createBranch === undefined ? undefined : Boolean(body.createBranch),
          location,
          includeFiles,
        });
        reply(201, result);
      } catch (err) {
        replyErr(err, 'Failed to create worktree');
      }
      return true;
    }
    if (method === 'DELETE') {
      const body = await readJsonBody(req);
      const worktreePath = (typeof body.path === 'string' && body.path.trim()
        ? body.path.trim()
        : (urlObj.searchParams.get('path')?.trim() ?? ''));
      if (!worktreePath) {
        reply(400, { error: 'worktree path is required' });
        return true;
      }
      const force = body.force === true || urlObj.searchParams.get('force') === '1' || urlObj.searchParams.get('force') === 'true';
      const deleteBranch = body.deleteBranch === true
        || urlObj.searchParams.get('deleteBranch') === '1'
        || urlObj.searchParams.get('deleteBranch') === 'true';
      try {
        const result = await controller.removeWorktree(worktreePath, {
          force,
          deleteBranch,
          forceDeleteBranch: body.forceDeleteBranch === true,
        });
        reply(200, result);
      } catch (err) {
        replyErr(err, 'Failed to remove worktree');
      }
      return true;
    }
  }

  // =========================================================================
  // 5. Subagents Extended
  // =========================================================================

  if (method === 'GET' && path === '/api/subagent-runs/hierarchy') {
    const sessionId = urlObj.searchParams.get('sessionId')?.trim() || undefined;
    reply(200, { hierarchy: controller.getSubagentHierarchy(sessionId) });
    return true;
  }

  if (method === 'POST' && path === '/api/subagent-runs/launch') {
    const body = await readJsonBody(req);
    const goal = typeof body.goal === 'string' ? body.goal.trim() : '';
    if (!goal) {
      reply(400, { error: 'goal is required' });
      return true;
    }
    try {
      const run = await controller.launchSubagent({
        name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined,
        displayName: typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim() : undefined,
        goal,
        prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
        capabilities: parseOptionalStringArray(body.capabilities),
        model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
        worktree: body.worktree === true,
        parentSessionId: typeof body.parentSessionId === 'string' && body.parentSessionId.trim() ? body.parentSessionId.trim() : undefined,
        parentRunId: typeof body.parentRunId === 'string' && body.parentRunId.trim() ? body.parentRunId.trim() : undefined,
        maxTurns: typeof body.maxTurns === 'number' && Number.isFinite(body.maxTurns) ? body.maxTurns : undefined,
        resumeSessionId: typeof body.resumeSessionId === 'string' && body.resumeSessionId.trim() ? body.resumeSessionId.trim() : undefined,
        existingWorktreePath: typeof body.existingWorktreePath === 'string' && body.existingWorktreePath.trim() ? body.existingWorktreePath.trim() : undefined,
      });
      reply(202, { run });
    } catch (err) {
      replyErr(err, 'Failed to launch subagent');
    }
    return true;
  }

  const subagentTranscriptMatch = path.match(/^\/api\/subagent-runs\/([^/]+)\/transcript$/);
  if (method === 'GET' && subagentTranscriptMatch) {
    const runId = safeDecodeParam(subagentTranscriptMatch[1]!);
    try {
      reply(200, await controller.getSubagentTranscript(runId));
    } catch (err) {
      replyErr(err, 'Subagent run not found');
    }
    return true;
  }

  const subagentMessageMatch = path.match(/^\/api\/subagent-runs\/([^/]+)\/message$/);
  if (method === 'POST' && subagentMessageMatch) {
    const runId = safeDecodeParam(subagentMessageMatch[1]!);
    const body = await readJsonBody(req);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) {
      reply(400, { error: 'message is required' });
      return true;
    }
    try {
      reply(200, await controller.steerSubagent(runId, message));
    } catch (err) {
      replyErr(err, 'Unable to message subagent');
    }
    return true;
  }

  // =========================================================================
  // 6. Browser & Localhost Preview
  // =========================================================================

  if (method === 'GET' && path === '/api/browser/state') {
    const sessionId = urlObj.searchParams.get('sessionId')?.trim() || undefined;
    reply(200, { state: controller.getBrowserState(sessionId) ?? null });
    return true;
  }

  if (method === 'POST' && path === '/api/browser/navigate') {
    const body = await readJsonBody(req);
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    if (!url) {
      reply(400, { error: 'url is required' });
      return true;
    }
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
    try {
      reply(200, await controller.browserNavigate(url, sessionId));
    } catch (err) {
      replyErr(err, 'Browser navigation failed');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/browser/click') {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
    const selector = typeof body.selector === 'string' && body.selector.trim() ? body.selector.trim() : undefined;
    const hasCoords = typeof body.x === 'number' && Number.isFinite(body.x) && typeof body.y === 'number' && Number.isFinite(body.y);
    if (!selector && !hasCoords) {
      reply(400, { error: 'selector or numeric x/y coordinates are required' });
      return true;
    }
    try {
      const target = selector ?? { x: body.x as number, y: body.y as number };
      reply(200, await controller.browserClick(target, sessionId));
    } catch (err) {
      replyErr(err, 'Browser click failed');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/browser/type') {
    const body = await readJsonBody(req);
    const selector = typeof body.selector === 'string' ? body.selector.trim() : '';
    if (!selector || typeof body.text !== 'string') {
      reply(400, { error: 'selector and text strings are required' });
      return true;
    }
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
    try {
      reply(200, await controller.browserType(selector, body.text, sessionId));
    } catch (err) {
      replyErr(err, 'Browser type failed');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/browser/screenshot') {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
    try {
      reply(200, await controller.browserScreenshot(sessionId));
    } catch (err) {
      replyErr(err, 'Browser screenshot failed');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/browser/control') {
    const body = await readJsonBody(req);
    if (typeof body.active !== 'boolean') {
      reply(400, { error: 'active boolean is required' });
      return true;
    }
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
    try {
      reply(200, { state: controller.browserSetHumanControl(body.active, sessionId) });
    } catch (err) {
      replyErr(err, 'Browser control update failed');
    }
    return true;
  }

  if (method === 'GET' && path === '/api/preview/ports') {
    const rawPorts = urlObj.searchParams.get('ports')?.trim();
    let ports: number[] | undefined;
    if (rawPorts) {
      const uniquePorts = [
        ...new Set(
          rawPorts
            .split(',')
            .map(s => Number(s.trim()))
            .filter(n => Number.isInteger(n) && n >= 1 && n <= 65535),
        ),
      ];
      if (uniquePorts.length === 0) {
        reply(400, { error: 'ports must be a comma-separated list of valid port numbers' });
        return true;
      }
      if (uniquePorts.length > MAX_PREVIEW_PORTS) {
        reply(400, { error: `At most ${MAX_PREVIEW_PORTS} ports may be probed per request` });
        return true;
      }
      ports = uniquePorts;
    }
    try {
      reply(200, { ports: await controller.probePreviewPorts(ports) });
    } catch (err) {
      replyErr(err, 'Failed to probe preview ports');
    }
    return true;
  }

  // =========================================================================
  // 7. Terminals & Background Tasks
  // =========================================================================

  if (path === '/api/terminals') {
    if (method === 'GET') {
      reply(200, { terminals: controller.listTerminals() });
      return true;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const cwdCheck = await resolveOptionalCwd(body.cwd, controller);
      if (cwdCheck.error) {
        reply(cwdCheck.error.status, { error: cwdCheck.error.message });
        return true;
      }
      try {
        const terminal = controller.createTerminal({
          id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          kind: typeof body.kind === 'string' && body.kind.trim() ? (body.kind.trim() as any) : undefined,
          cwd: cwdCheck.cwd,
          cols: typeof body.cols === 'number' && Number.isInteger(body.cols) ? body.cols : undefined,
          rows: typeof body.rows === 'number' && Number.isInteger(body.rows) ? body.rows : undefined,
          shell: typeof body.shell === 'string' && body.shell.trim() ? body.shell.trim() : undefined,
          env: parseOptionalStringRecord(body.env),
        });
        reply(201, { terminal });
      } catch (err) {
        replyErr(err, 'Failed to create terminal');
      }
      return true;
    }
  }

  const terminalBufferMatch = path.match(/^\/api\/terminals\/([^/]+)\/buffer$/);
  if (method === 'GET' && terminalBufferMatch) {
    const id = safeDecodeParam(terminalBufferMatch[1]!);
    try {
      reply(200, { id, buffer: controller.getTerminalBuffer(id) });
    } catch (err) {
      replyErr(err, 'Terminal not found', 404);
    }
    return true;
  }

  const terminalInputMatch = path.match(/^\/api\/terminals\/([^/]+)\/input$/);
  if (method === 'POST' && terminalInputMatch) {
    const id = safeDecodeParam(terminalInputMatch[1]!);
    const body = await readJsonBody(req);
    if (typeof body.data !== 'string') {
      reply(400, { error: 'data string is required' });
      return true;
    }
    try {
      controller.writeTerminal(id, body.data);
      reply(200, { ok: true });
    } catch (err) {
      replyErr(err, 'Terminal not found');
    }
    return true;
  }

  const terminalResizeMatch = path.match(/^\/api\/terminals\/([^/]+)\/resize$/);
  if (method === 'POST' && terminalResizeMatch) {
    const id = safeDecodeParam(terminalResizeMatch[1]!);
    const body = await readJsonBody(req);
    const cols = body.cols;
    const rows = body.rows;
    if (
      typeof cols !== 'number'
      || !Number.isInteger(cols)
      || cols < 1
      || typeof rows !== 'number'
      || !Number.isInteger(rows)
      || rows < 1
    ) {
      reply(400, { error: 'positive integer cols and rows are required' });
      return true;
    }
    try {
      controller.resizeTerminal(id, cols, rows);
      reply(200, { ok: true, cols, rows });
    } catch (err) {
      replyErr(err, 'Terminal not found');
    }
    return true;
  }

  const terminalItemMatch = path.match(/^\/api\/terminals\/([^/]+)$/);
  if (method === 'DELETE' && terminalItemMatch) {
    const id = safeDecodeParam(terminalItemMatch[1]!);
    const killed = await controller.killTerminal(id);
    reply(killed ? 200 : 404, killed ? { killed: true } : { killed: false, error: 'Terminal not found' });
    return true;
  }

  if (path === '/api/bg-tasks') {
    if (method === 'GET') {
      reply(200, { tasks: controller.listBgTasks() });
      return true;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const command = typeof body.command === 'string' ? body.command.trim() : '';
      if (!command) {
        reply(400, { error: 'command is required' });
        return true;
      }
      const cwdCheck = await resolveOptionalCwd(body.cwd, controller);
      if (cwdCheck.error) {
        reply(cwdCheck.error.status, { error: cwdCheck.error.message });
        return true;
      }
      try {
        const task = controller.startBgTask({
          command,
          cwd: cwdCheck.cwd,
          label: typeof body.label === 'string' && body.label.trim() ? body.label.trim() : undefined,
          env: parseOptionalStringRecord(body.env),
        });
        reply(201, { task });
      } catch (err) {
        replyErr(err, 'Failed to start background task');
      }
      return true;
    }
  }

  const bgTaskOutputMatch = path.match(/^\/api\/bg-tasks\/([^/]+)\/output$/);
  if (method === 'GET' && bgTaskOutputMatch) {
    const id = safeDecodeParam(bgTaskOutputMatch[1]!);
    const tailLines = parseOptionalInt(urlObj.searchParams.get('tailLines'), 1, 10_000);
    try {
      reply(200, controller.getBgTaskOutput(id, tailLines));
    } catch (err) {
      replyErr(err, 'Background task not found', 404);
    }
    return true;
  }

  const bgTaskStopMatch = path.match(/^\/api\/bg-tasks\/([^/]+)\/stop$/);
  if (method === 'POST' && bgTaskStopMatch) {
    const id = safeDecodeParam(bgTaskStopMatch[1]!);
    try {
      const task = await controller.stopBgTask(id);
      reply(200, { task });
    } catch (err) {
      replyErr(err, 'Background task not found');
    }
    return true;
  }

  // =========================================================================
  // 8. Automations
  // =========================================================================

  if (method === 'GET' && path === '/api/automations/runs') {
    const automationId = urlObj.searchParams.get('automationId')?.trim() || undefined;
    const limit = parseOptionalInt(urlObj.searchParams.get('limit'), 1, 500);
    reply(200, { runs: controller.listAutomationRuns(automationId, limit) });
    return true;
  }

  if (path === '/api/automations') {
    if (method === 'GET') {
      reply(200, { automations: controller.listAutomations() });
      return true;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const scheduleType = typeof body.scheduleType === 'string' ? body.scheduleType.trim() : '';
      if (!name || !prompt || !VALID_AUTOMATION_SCHEDULE_TYPES.has(scheduleType)) {
        reply(400, { error: 'name, prompt, and scheduleType (cron or one_off) are required' });
        return true;
      }
      if (body.state !== undefined && (typeof body.state !== 'string' || !VALID_AUTOMATION_STATES.has(body.state))) {
        reply(400, { error: 'invalid automation state (expected active, paused, completed, or error)' });
        return true;
      }
      if (
        body.sessionMode !== undefined
        && (typeof body.sessionMode !== 'string' || !VALID_AUTOMATION_SESSION_MODES.has(body.sessionMode))
      ) {
        reply(400, { error: 'invalid sessionMode (expected new or same)' });
        return true;
      }
      if (
        body.approvalMode !== undefined
        && (typeof body.approvalMode !== 'string' || !VALID_APPROVAL_MODES.has(body.approvalMode))
      ) {
        reply(400, { error: `invalid approvalMode (expected ${APPROVAL_MODES.join(', ')})` });
        return true;
      }
      const input: CreateAutomationInput = {
        id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined,
        name,
        prompt,
        scheduleType: scheduleType as AutomationScheduleType,
        cronExpression: typeof body.cronExpression === 'string' ? body.cronExpression : undefined,
        fireAt: typeof body.fireAt === 'string' ? body.fireAt : undefined,
        timeZone: typeof body.timeZone === 'string' ? body.timeZone : undefined,
        state: body.state as AutomationState | undefined,
        sessionMode: body.sessionMode as AutomationSessionMode | undefined,
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
        approvalMode: typeof body.approvalMode === 'string' ? body.approvalMode : undefined,
        scopedAllowlistJson: typeof body.scopedAllowlistJson === 'string' ? body.scopedAllowlistJson : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
        worktree: body.worktree === undefined ? undefined : Boolean(body.worktree),
      };
      try {
        const automation = controller.createAutomation(input);
        reply(201, { automation });
      } catch (err) {
        replyErr(err, 'Failed to create automation');
      }
      return true;
    }
  }

  const automationRunMatch = path.match(/^\/api\/automations\/([^/]+)\/run$/);
  if (method === 'POST' && automationRunMatch) {
    const id = safeDecodeParam(automationRunMatch[1]!);
    try {
      const run = await controller.runAutomationNow(id);
      reply(200, { run });
    } catch (err) {
      replyErr(err, 'Failed to run automation');
    }
    return true;
  }

  const automationItemMatch = path.match(/^\/api\/automations\/([^/]+)$/);
  if (automationItemMatch) {
    const id = safeDecodeParam(automationItemMatch[1]!);
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      if (
        body.scheduleType !== undefined
        && (typeof body.scheduleType !== 'string' || !VALID_AUTOMATION_SCHEDULE_TYPES.has(body.scheduleType))
      ) {
        reply(400, { error: 'invalid scheduleType (expected cron or one_off)' });
        return true;
      }
      if (body.state !== undefined && (typeof body.state !== 'string' || !VALID_AUTOMATION_STATES.has(body.state))) {
        reply(400, { error: 'invalid automation state (expected active, paused, completed, or error)' });
        return true;
      }
      if (
        body.sessionMode !== undefined
        && (typeof body.sessionMode !== 'string' || !VALID_AUTOMATION_SESSION_MODES.has(body.sessionMode))
      ) {
        reply(400, { error: 'invalid sessionMode (expected new or same)' });
        return true;
      }
      if (
        body.approvalMode !== undefined
        && (typeof body.approvalMode !== 'string' || !VALID_APPROVAL_MODES.has(body.approvalMode))
      ) {
        reply(400, { error: `invalid approvalMode (expected ${APPROVAL_MODES.join(', ')})` });
        return true;
      }
      const patch: UpdateAutomationInput = {
        name: typeof body.name === 'string' ? body.name : undefined,
        prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
        scheduleType: body.scheduleType as AutomationScheduleType | undefined,
        cronExpression: typeof body.cronExpression === 'string' ? body.cronExpression : undefined,
        fireAt: typeof body.fireAt === 'string' ? body.fireAt : undefined,
        timeZone: typeof body.timeZone === 'string' ? body.timeZone : undefined,
        state: body.state as AutomationState | undefined,
        sessionMode: body.sessionMode as AutomationSessionMode | undefined,
        sessionId: body.sessionId === null ? null : typeof body.sessionId === 'string' ? body.sessionId : undefined,
        approvalMode: typeof body.approvalMode === 'string' ? body.approvalMode : undefined,
        scopedAllowlistJson:
          body.scopedAllowlistJson === null
            ? null
            : typeof body.scopedAllowlistJson === 'string'
              ? body.scopedAllowlistJson
              : undefined,
        model: body.model === null ? null : typeof body.model === 'string' ? body.model : undefined,
        worktree: body.worktree === undefined ? undefined : Boolean(body.worktree),
      };
      try {
        const automation = controller.updateAutomation(id, patch);
        if (!automation) {
          reply(404, { error: 'Automation not found' });
          return true;
        }
        reply(200, { automation });
      } catch (err) {
        replyErr(err, 'Failed to update automation');
      }
      return true;
    }
    if (method === 'DELETE') {
      const deleted = controller.deleteAutomation(id);
      reply(deleted ? 200 : 404, deleted ? { deleted: true } : { deleted: false, error: 'Automation not found' });
      return true;
    }
  }

  // =========================================================================
  // 9. Code Intel, Hooks, Rules, Skills, Swarm, Connectors Catalog/OAuth,
  //    Secrets Import, MCP Snippet, Daemon & Remote Pairing
  // =========================================================================

  if (method === 'GET' && path === '/api/lsp/diagnostics') {
    const file = urlObj.searchParams.get('file')?.trim() || undefined;
    try {
      reply(200, { diagnostics: await controller.getDiagnostics(file) });
    } catch (err) {
      replyErr(err, 'Failed to read diagnostics');
    }
    return true;
  }

  if (method === 'GET' && path === '/api/lsp/symbols') {
    const q = (urlObj.searchParams.get('q') ?? '').trim();
    const limit = parseOptionalInt(urlObj.searchParams.get('limit'), 1, 500);
    try {
      reply(200, { query: q, symbols: await controller.searchSymbols(q, limit) });
    } catch (err) {
      replyErr(err, 'Failed to search symbols');
    }
    return true;
  }

  if (path === '/api/hooks') {
    if (method === 'GET') {
      reply(200, await controller.getHooksConfig());
      return true;
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      if (!body.hooks || typeof body.hooks !== 'object' || Array.isArray(body.hooks)) {
        reply(400, { error: 'hooks object is required' });
        return true;
      }
      try {
        const saved = await controller.saveHooksConfig({
          hooks: body.hooks as DeclarativeHooksConfig['hooks'],
        });
        reply(200, saved);
      } catch (err) {
        replyErr(err, 'Failed to save hooks config');
      }
      return true;
    }
  }

  if (path === '/api/rules') {
    if (method === 'GET') {
      reply(200, { rules: await controller.listRules() });
      return true;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || typeof body.content !== 'string') {
        reply(400, { error: 'name and content strings are required' });
        return true;
      }
      try {
        const rule = await controller.saveRule(name, body.content);
        reply(201, { rule });
      } catch (err) {
        replyErr(err, 'Failed to save rule');
      }
      return true;
    }
  }

  const ruleDelMatch = path.match(/^\/api\/rules\/([^/]+)$/);
  if (method === 'DELETE' && ruleDelMatch) {
    const name = safeDecodeParam(ruleDelMatch[1]!);
    try {
      const deleted = await controller.deleteRule(name);
      reply(deleted ? 200 : 404, deleted ? { deleted: true } : { deleted: false, error: 'Rule not found' });
    } catch (err) {
      replyErr(err, 'Failed to delete rule');
    }
    return true;
  }

  if (method === 'GET' && path === '/api/skills/scoped') {
    reply(200, { skills: await controller.listScopedSkills() });
    return true;
  }

  const skillResourceMatch = path.match(/^\/api\/skills\/([^/]+)\/resource$/);
  if (method === 'GET' && skillResourceMatch) {
    const name = safeDecodeParam(skillResourceMatch[1]!);
    const relPath = (urlObj.searchParams.get('path') ?? '').trim();
    if (!relPath) {
      reply(400, { error: 'path query parameter is required' });
      return true;
    }
    try {
      reply(200, await controller.readSkillResource(name, relPath));
    } catch (err) {
      replyErr(err, 'Skill resource not found');
    }
    return true;
  }

  if (path === '/api/swarm/messages') {
    if (method === 'GET') {
      const since = parseOptionalInt(urlObj.searchParams.get('since'), 0, Number.MAX_SAFE_INTEGER);
      const channel = urlObj.searchParams.get('channel')?.trim() || undefined;
      const limit = parseOptionalInt(urlObj.searchParams.get('limit'), 1, 500);
      reply(200, { messages: controller.getSwarmMessages(since, channel, limit) });
      return true;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) {
        reply(400, { error: 'text is required' });
        return true;
      }
      const sender = typeof body.sender === 'string' && body.sender.trim() ? body.sender.trim() : 'human';
      const channel = typeof body.channel === 'string' && body.channel.trim() ? body.channel.trim() : undefined;
      try {
        const message = controller.postSwarmMessage(sender, text, channel);
        reply(201, { message });
      } catch (err) {
        replyErr(err, 'Failed to post swarm message');
      }
      return true;
    }
  }

  if (method === 'GET' && path === '/api/swarm/tasks') {
    const channel = urlObj.searchParams.get('channel')?.trim() || undefined;
    const rawStatus = urlObj.searchParams.get('status')?.trim() || undefined;
    if (rawStatus && !VALID_SWARM_TASK_STATUSES.has(rawStatus)) {
      reply(400, { error: 'invalid status (expected pending, in_progress, done, or blocked)' });
      return true;
    }
    reply(200, { tasks: controller.listSwarmTasks(channel, rawStatus as SwarmTaskStatus | undefined) });
    return true;
  }

  if (method === 'GET' && path === '/api/connectors/catalog') {
    reply(200, { catalog: controller.getConnectorCatalog() });
    return true;
  }

  const connectorOAuthMatch = path.match(/^\/api\/connectors\/([^/]+)\/oauth\/start$/);
  if (method === 'POST' && connectorOAuthMatch) {
    const name = safeDecodeParam(connectorOAuthMatch[1]!);
    const body = await readJsonBody(req);
    const redirectUri = typeof body.redirectUri === 'string' ? body.redirectUri : '';
    try {
      const result = await controller.startMcpOAuth(name, redirectUri);
      // Keep PKCE codeVerifier server-side in controller.pendingOAuthStates
      reply(200, {
        url: result.url,
        authorizationUrl: result.url,
        state: result.state,
        codeChallenge: result.codeChallenge,
        codeChallengeMethod: result.codeChallengeMethod,
      });
    } catch (err) {
      replyErr(err, 'Failed to start connector OAuth');
    }
    return true;
  }

  if (method === 'POST' && path === '/api/secrets/import') {
    const body = await readJsonBody(req);
    if (typeof body.dotenv !== 'string') {
      reply(400, { error: 'dotenv string is required' });
      return true;
    }
    const scope: SecretScope = body.scope === 'global' ? 'global' : 'workspace';
    const allow = parseOptionalStringArray(body.allow);
    try {
      reply(200, await controller.importSecretsDotenv(body.dotenv, { scope, allow }));
    } catch (err) {
      replyErr(err, 'Failed to import secrets');
    }
    return true;
  }

  if (method === 'GET' && path === '/api/mcp/snippet') {
    reply(200, controller.getMcpServerSnippet({ host, port }));
    return true;
  }

  if (method === 'GET' && path === '/api/daemon/status') {
    reply(200, await detectDaemonStatus(controller, port));
    return true;
  }

  if (method === 'GET' && path === '/api/remote/pairing') {
    reply(200, buildRemotePairingInfo(host, port, authToken));
    return true;
  }

  return false;
}
