import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defineCapability, subject } from '@grantbound/core';
import * as engineBarrel from '../src/index.js';
import { runCli } from '../src/cli.js';
import {
  APPROVAL_MODES,
  EXTENDED_MUTATING_CAPABILITIES,
  EXTENDED_READONLY_CAPABILITIES,
  applyApprovalMode,
  applySessionApprovalMode,
  clearSessionApprovalMode,
} from '../src/grants.js';
import { createHarnessCup } from '../src/host.js';
import type { SandboxedCommandOptions, SandboxedCommandResult } from '../src/sandbox.js';
import { loadSubagent } from '../src/subagent.js';
import { SwarmBoard } from '../src/swarm-board.js';
import { createWorkspaceTools } from '../src/tools.js';
import { Workspace } from '../src/workspace.js';

function findRepoRoot(startDir: string): string {
  let current = startDir;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(current, 'src', 'bin.ts')) && existsSync(join(current, 'node_modules', '.bin'))) {
      return current;
    }
    const parent = resolve(current, '..');
    if (parent === current) break;
    current = parent;
  }
  return resolve(startDir, '../../..');
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = findRepoRoot(HERE);

async function withTempWorkspace<T>(prefix: string, fn: (dir: string, workspace: Workspace) => Promise<T>): Promise<T> {
  const dir = join(tmpdir(), `${prefix}-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  try {
    return await fn(dir, new Workspace(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('plan, explore, and debug approval modes compile purely as Grantbound policies below Priority-50 guardrails', async () => {
  await withTempWorkspace('wave2-modes', async (_dir, workspace) => {
    const { grantbound, coder } = createHarnessCup(workspace, {
      approvalMode: 'autonomous',
      enableExtendedTools: true,
      osSandbox: 'off',
    });

    for (const mode of ['plan', 'explore', 'debug'] as const) {
      applyApprovalMode(grantbound, mode, coder.id);

      // Every non-system policy must remain strictly below Priority-50 external-input guardrails
      for (const pol of grantbound.policy.list()) {
        if (!pol.system) {
          assert.ok(pol.priority < 50, `mode=${mode} non-system policy ${pol.id} has priority ${pol.priority} >= 50`);
        }
      }

      // All 21 new read-only extended capabilities + core reads are allowed without confirmation
      for (const capId of ['workspace.read', 'workspace.grep', ...EXTENDED_READONLY_CAPABILITIES]) {
        const dec = await grantbound.authorize({
          subject: coder,
          operation: 'execute',
          resource: { id: capId },
          context: { purpose: 'coding' },
        });
        assert.equal(dec.effect, 'allow', `${capId} should be allowed in ${mode} mode`);
        assert.equal(dec.obligations.length, 0, `${capId} should have zero confirmation obligations in ${mode} mode`);
      }

      // Core + extended mutating capabilities are explicitly denied (except harness.evaluator.run in debug mode)
      const expectedDenied = [
        'workspace.write',
        'workspace.edit',
        'workspace.revert',
        'workspace.bash',
        'workspace.exec',
        ...EXTENDED_MUTATING_CAPABILITIES.filter(c => !(mode === 'debug' && c === 'harness.evaluator.run')),
      ];
      for (const capId of expectedDenied) {
        const dec = await grantbound.authorize({
          subject: coder,
          operation: 'execute',
          resource: { id: capId },
          context: { purpose: 'coding' },
        });
        assert.equal(dec.effect, 'deny', `${capId} should be denied in ${mode} mode`);
        assert.equal(dec.reasonCode, 'EXPLICIT_DENY');
      }

      // harness.evaluator.run is specifically allowed in debug mode and denied in plan/explore
      const evalDec = await grantbound.authorize({
        subject: coder,
        operation: 'execute',
        resource: { id: 'harness.evaluator.run' },
        context: { purpose: 'coding' },
      });
      if (mode === 'debug') {
        assert.equal(evalDec.effect, 'allow');
      } else {
        assert.equal(evalDec.effect, 'deny');
      }
    }

    // Session-scoped 'plan' mode overrides workspace 'autonomous' without affecting other sessions
    applyApprovalMode(grantbound, 'autonomous', coder.id);
    applySessionApprovalMode(grantbound, 'sess-plan', 'plan', coder.id);
    const inPlanSess = await grantbound.authorize({
      subject: coder,
      operation: 'execute',
      resource: { id: 'workspace.write' },
      context: { purpose: 'coding', sessionId: 'sess-plan' },
    });
    assert.equal(inPlanSess.effect, 'deny');
    assert.equal(inPlanSess.reasonCode, 'EXPLICIT_DENY');

    // Other sessions still inherit workspace 'autonomous' allow
    const otherSess = await grantbound.authorize({
      subject: coder,
      operation: 'execute',
      resource: { id: 'workspace.write' },
      context: { purpose: 'coding', sessionId: 'sess-other' },
    });
    assert.equal(otherSess.effect, 'allow');
    assert.equal(otherSess.obligations.length, 0);

    // Clearing session 'plan' mode restores autonomous allow for sess-plan
    clearSessionApprovalMode(grantbound, 'sess-plan', coder.id);
    const afterClear = await grantbound.authorize({
      subject: coder,
      operation: 'execute',
      resource: { id: 'workspace.write' },
      context: { purpose: 'coding', sessionId: 'sess-plan' },
    });
    assert.equal(afterClear.effect, 'allow');

    // Switching workspace from 'plan' to 'ask' removes plan deny and enforces confirmation on core + extended mutating caps
    applyApprovalMode(grantbound, 'plan', coder.id);
    applyApprovalMode(grantbound, 'ask', coder.id);
    for (const capId of ['workspace.bash', 'workspace.git_commit', 'workspace.bg_start', 'browser.navigate', 'harness.schedule.create']) {
      const dec = await grantbound.authorize({
        subject: coder,
        operation: 'execute',
        resource: { id: capId },
        context: { purpose: 'coding' },
      });
      assert.equal(dec.effect, 'allow', `${capId} should be allowed with confirmation in ask mode`);
      assert.ok(
        dec.obligations.some(o => o.type === 'require_confirmation'),
        `${capId} must require confirmation in ask mode`,
      );
    }

    // Session-level 'explore' mode overrides workspace 'turbo' mode
    applyApprovalMode(grantbound, 'turbo', coder.id);
    applySessionApprovalMode(grantbound, 'sess-explore', 'explore', coder.id);
    const exploreWrite = await grantbound.authorize({
      subject: coder,
      operation: 'execute',
      resource: { id: 'workspace.git_commit' },
      context: { purpose: 'coding', sessionId: 'sess-explore' },
    });
    assert.equal(exploreWrite.effect, 'deny');

    // Priority-50 external-input guardrail still escalates mutating extended capabilities in turbo mode
    for (const capId of ['workspace.git_commit', 'workspace.bg_start', 'browser.navigate', 'harness.schedule.create', 'harness.evaluator.run']) {
      const tainted = await grantbound.authorize({
        subject: coder,
        operation: 'execute',
        resource: { id: capId },
        context: { purpose: 'coding', provenance: ['untrusted_external'] },
      });
      assert.ok(
        tainted.obligations.some(o => o.type === 'human_review'),
        `${capId} must escalate to human_review under untrusted_external provenance even in turbo mode`,
      );
    }
  });
});

test('createHarnessCup preserves default backward compatibility and registers all Wave 1 capabilities under deny-by-default when enableExtendedTools is true', async () => {
  await withTempWorkspace('wave2-host-caps', async (_dir, workspace) => {
    // 1. Default createHarnessCup does NOT register Wave 1 extended capabilities
    const baseCup = createHarnessCup(workspace, { osSandbox: 'off' });
    const baseIds = new Set(baseCup.grantbound.listCapabilities().map(c => c.id));
    assert.equal(baseIds.has('workspace.read'), true);
    assert.equal(baseIds.has('workspace.git_worktree_list'), false);
    assert.equal(baseIds.has('browser.navigate'), false);
    assert.equal(baseIds.has('harness.plan.write'), false);
    assert.equal(baseIds.has('harness.schedule.create'), false);
    assert.equal(baseIds.has('workspace.diagnostics'), false);
    assert.equal(baseIds.has('workspace.bg_start'), false);
    assert.equal(baseIds.has('harness.skill.resource'), false);
    assert.equal(baseIds.has('harness.swarm.post'), false);

    // 2. Passing an individual manager registers only that capability group
    const customBoard = new SwarmBoard({ dbPath: ':memory:' });
    try {
      const partialCup = createHarnessCup(workspace, { swarmBoard: customBoard, osSandbox: 'off' });
      const partialIds = new Set(partialCup.grantbound.listCapabilities().map(c => c.id));
      assert.equal(partialIds.has('harness.swarm.post'), true);
      assert.equal(partialIds.has('harness.swarm.read'), true);
      assert.equal(partialIds.has('browser.navigate'), false);
      assert.equal(partialIds.has('workspace.diagnostics'), false);
    } finally {
      customBoard.close();
    }

    // 3. enableExtendedTools: true registers ALL 8 Wave 1 capability groups under deny-by-default
    const extCup = createHarnessCup(workspace, {
      enableExtendedTools: true,
      approvalMode: 'autonomous',
      osSandbox: 'off',
    });
    const extIds = new Set(extCup.grantbound.listCapabilities().map(c => c.id));
    const expectedNewCaps = [
      ...EXTENDED_READONLY_CAPABILITIES,
      ...EXTENDED_MUTATING_CAPABILITIES,
    ];
    for (const capId of expectedNewCaps) {
      assert.equal(extIds.has(capId), true, `expected ${capId} to be registered when enableExtendedTools=true`);
    }

    // Unauthorized stranger is denied-by-default on every new capability
    const stranger = subject('agent:stranger', { role: 'guest' }, true);
    for (const capId of expectedNewCaps) {
      const dec = await extCup.grantbound.authorize({
        subject: stranger,
        operation: 'execute',
        resource: { id: capId },
        context: { purpose: 'coding' },
      });
      assert.equal(dec.effect, 'deny', `stranger must be denied ${capId} under deny-by-default`);
    }

    // Turbo mode still refuses unauthorized custom capabilities
    extCup.grantbound.register(defineCapability({
      id: 'admin.secret_drop',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'restricted',
      schema: { type: 'object' },
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      sideEffects: ['destroy'],
      risk: 'critical',
      confirmation: 'none',
      idempotency: 'none',
      reversibility: 'irreversible',
      handler: async () => ({ ok: true }),
    }));
    applyApprovalMode(extCup.grantbound, 'turbo', extCup.coder.id);
    const dropDec = await extCup.grantbound.authorize({
      subject: extCup.coder,
      operation: 'execute',
      resource: { id: 'admin.secret_drop' },
      context: { purpose: 'coding' },
    });
    assert.equal(dropDec.effect, 'deny');

    // End-to-end execution of newly registered capability through Grantbound
    const planRes = await extCup.grantbound.executeWithResult({
      subject: extCup.coder,
      capability: 'harness.plan.write',
      input: { title: 'Wave 2 Plan', markdown: '# Steps\n- Wire host & CLI', status: 'draft' },
      purpose: 'coding',
      context: { sessionId: 's-ext' },
    });
    assert.equal(planRes.receipt.status, 'succeeded');

    const swarmRes = await extCup.grantbound.executeWithResult({
      subject: extCup.coder,
      capability: 'harness.swarm.post',
      input: { text: '@verifier Wave 2 extended tools online' },
      purpose: 'coding',
      context: { sessionId: 's-ext' },
    });
    assert.equal(swarmRes.receipt.status, 'succeeded');
  });
});

test('createWorkspaceTools and createHarnessCup forward allowNetwork and rlimits into runSandboxedCommand', async () => {
  await withTempWorkspace('wave2-sandbox-fwd', async (_dir, workspace) => {
    await workspace.writeText('script.js', 'console.log("ok");\n');

    const recordedDefault: SandboxedCommandOptions[] = [];
    const fakeRunner = (bucket: SandboxedCommandOptions[]) => async (opts: SandboxedCommandOptions): Promise<SandboxedCommandResult> => {
      bucket.push(opts);
      return {
        stdout: 'ok\n',
        stderr: '',
        exitCode: 0,
        timedOut: false,
        aborted: false,
        signal: null,
        timeoutMs: 30_000,
        sandbox: 'none',
      };
    };

    // Default: allowNetwork=false, rlimits=undefined
    const defaultTools = createWorkspaceTools(workspace, { runSandboxed: fakeRunner(recordedDefault) });
    const defaultBash = defaultTools.find(c => c.id === 'workspace.bash')!;
    const defaultExec = defaultTools.find(c => c.id === 'workspace.exec')!;
    const ctx = { requestId: 'req-1', actorId: 'agent:coder', purpose: 'coding' } as never;
    await defaultBash.handler({ command: 'echo hi' }, ctx);
    await defaultExec.handler({ path: 'script.js', runner: 'node' }, ctx);

    assert.equal(recordedDefault.length, 2);
    assert.equal(recordedDefault[0]?.allowNetwork, false);
    assert.equal(recordedDefault[0]?.rlimits, undefined);
    assert.equal(recordedDefault[1]?.allowNetwork, false);
    assert.equal(recordedDefault[1]?.rlimits, undefined);

    // Custom: allowNetwork=true, rlimits={ cpuSeconds: 12, maxFiles: 128 }
    const recordedCustom: SandboxedCommandOptions[] = [];
    const customTools = createWorkspaceTools(workspace, {
      allowNetwork: true,
      rlimits: { cpuSeconds: 12, maxFiles: 128 },
      runSandboxed: fakeRunner(recordedCustom),
    });
    const customBash = customTools.find(c => c.id === 'workspace.bash')!;
    const customExec = customTools.find(c => c.id === 'workspace.exec')!;
    await customBash.handler({ command: 'echo net' }, ctx);
    await customExec.handler({ path: 'script.js', runner: 'node' }, ctx);

    assert.equal(recordedCustom.length, 2);
    assert.equal(recordedCustom[0]?.allowNetwork, true);
    assert.deepEqual(recordedCustom[0]?.rlimits, { cpuSeconds: 12, maxFiles: 128 });
    assert.equal(recordedCustom[1]?.allowNetwork, true);
    assert.deepEqual(recordedCustom[1]?.rlimits, { cpuSeconds: 12, maxFiles: 128 });

    // End-to-end through createHarnessCup with real shell execution verifying rlimits (ulimit -n)
    if (process.platform !== 'win32') {
      const { grantbound, coder } = createHarnessCup(workspace, {
        approvalMode: 'autonomous',
        osSandbox: 'off',
        allowNetwork: false,
        rlimits: { maxFiles: 256 },
      });
      const res = await grantbound.executeWithResult({
        subject: coder,
        capability: 'workspace.bash',
        input: { command: 'ulimit -n' },
        purpose: 'coding',
        context: {},
      });
      assert.equal(res.receipt.status, 'succeeded');
      const stdout = String((res.result as { stdout?: string }).stdout ?? '').trim();
      const fdLimit = Number.parseInt(stdout, 10);
      assert.ok(Number.isFinite(fdLimit) && fdLimit <= 256, `expected ulimit -n <= 256, got "${stdout}"`);
    }
  });
});

test('CLI subagent create accepts and persists --model flag', async () => {
  await withTempWorkspace('wave2-cli-subagent', async (dir, workspace) => {
    const promptPath = join(dir, 'reviewer-prompt.md');
    await writeFile(promptPath, 'You are a careful code reviewer.\n', 'utf8');

    let output = '';
    const code = await runCli(
      [
        'subagent',
        'create',
        'reviewer',
        '--workspace',
        dir,
        '--prompt',
        promptPath,
        '--allow',
        'workspace.read,workspace.grep',
        '--model',
        'claude-sonnet-4',
      ],
      text => {
        output += text;
      },
    );

    assert.equal(code, 0);
    assert.match(output, /Created subagent reviewer/);
    assert.match(output, /model:\s*claude-sonnet-4/);

    const loaded = await loadSubagent(workspace, 'reviewer');
    assert.equal(loaded.spec.model, 'claude-sonnet-4');
    assert.deepEqual(loaded.spec.allow, ['workspace.read', 'workspace.grep']);
  });
});

test('index.ts barrel re-exports all Wave 1 modules and Wave 2 additions', () => {
  const expectedExports = [
    // Wave 2 grants / tools additions
    'APPROVAL_MODES',
    'EXTENDED_READONLY_CAPABILITIES',
    'EXTENDED_MUTATING_CAPABILITIES',
    'READONLY_MODE_CAPABILITIES',
    'isReadOnlyMode',
    'installExternalInputGuardrailForCapability',
    'createWorkspaceTools',
    // git-worktrees.js
    'computeLineDiff',
    'parseUnifiedDiff',
    'getGitStatusDetailed',
    'getGitDiffStructured',
    'listWorktrees',
    'createWorktree',
    'registerGitWorktreeCapabilities',
    // browser-agent.js
    'BrowserSessionManager',
    'validateBrowserUrl',
    'probeLocalPorts',
    'registerBrowserCapabilities',
    // workflow-tools.js
    'WORKFLOW_MODE_NAMES',
    'buildWorkflowModePolicies',
    'WorkflowStateStore',
    'AskUserManager',
    'registerWorkflowCapabilities',
    // scheduler.js
    'parseCronExpression',
    'getNextCronDate',
    'AutomationStore',
    'AutomationScheduler',
    'registerScheduleCapabilities',
    // pricing.js
    'DEFAULT_MODEL_PRICING',
    'resolveModelPricing',
    'estimateUsageCost',
    'getModelContextWindow',
    'computeContextFill',
    // lsp-client.js
    'LspClient',
    'WorkspaceCodeIntelligence',
    'parseTscDiagnostics',
    'registerCodeIntelCapabilities',
    // bg-tasks.js
    'BackgroundTaskManager',
    'detectLocalUrls',
    'registerBackgroundTaskCapabilities',
    // rules-hooks.js
    'DECLARATIVE_HOOK_EVENTS',
    'loadHooksConfig',
    'resolveActiveRules',
    'discoverHierarchicalAgentsMd',
    'registerSkillResourceCapability',
    // acp.js
    'ACP_PROTOCOL_VERSION',
    'AcpServer',
    // swarm-board.js
    'SwarmBoard',
    'extractMentions',
    'registerSwarmBoardCapabilities',
    // mcp-stdio.js
    'StdioMcpClient',
    'mountStdioMcpServer',
    'MCP_CONNECTOR_CATALOG',
    // terminal-pty.js
    'TerminalSessionManager',
    'detectPtyBackend',
  ] as const;

  const bag = engineBarrel as Record<string, unknown>;
  for (const name of expectedExports) {
    assert.notEqual(bag[name], undefined, `expected "${name}" to be exported from packages/engine/src/index.ts`);
  }
  assert.deepEqual([...APPROVAL_MODES], ['ask', 'allowlist', 'autonomous', 'turbo', 'plan', 'explore', 'debug']);
});

test('grantbound acp subcommand speaks JSON-RPC 2.0 ACP over stdio', async () => {
  await withTempWorkspace('wave2-acp-bin', async dir => {
    const binPath = join(REPO_ROOT, 'src', 'bin.ts');
    const child = spawn(process.execPath, ['--import', 'tsx', binPath, 'acp', '--workspace', dir, '--mode', 'plan'], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    const responses: Array<Record<string, unknown>> = [];
    let buffer = '';
    let stderr = '';

    const waitForMessages = (count: number, timeoutMs = 15_000): Promise<void> =>
      new Promise((resolveWait, rejectWait) => {
        if (responses.length >= count) {
          resolveWait();
          return;
        }
        const timer = setTimeout(() => {
          rejectWait(new Error(`Timed out waiting for ${count} ACP messages (got ${responses.length}). stderr=${stderr}`));
        }, timeoutMs);
        const onData = (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          let nl: number;
          while ((nl = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            responses.push(JSON.parse(line) as Record<string, unknown>);
            if (responses.length >= count) {
              clearTimeout(timer);
              child.stdout.off('data', onData);
              resolveWait();
            }
          }
        };
        child.stdout.on('data', onData);
      });

    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
    });

    try {
      const waitInit = waitForMessages(1);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`);
      await waitInit;

      const initResp = responses[0] as { id: number; result: { protocolVersion: number; agentInfo: { name: string } } };
      assert.equal(initResp.id, 1);
      assert.equal(initResp.result.protocolVersion, 1);
      assert.equal(initResp.result.agentInfo.name, 'grantbound');

      const waitNew = waitForMessages(2);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir, mode: 'plan' } })}\n`);
      await waitNew;

      const newResp = responses[1] as {
        id: number;
        result: { sessionId: string; modes: { currentModeId: string; availableModes: Array<{ id: string }> } };
      };
      assert.equal(newResp.id, 2);
      assert.ok(typeof newResp.result.sessionId === 'string' && newResp.result.sessionId.length > 0);
      assert.equal(newResp.result.modes.currentModeId, 'plan');
      assert.ok(newResp.result.modes.availableModes.some(m => m.id === 'explore'));
      assert.ok(newResp.result.modes.availableModes.some(m => m.id === 'debug'));

      // session/set_mode emits a notification + response (2 more messages)
      const waitMode = waitForMessages(4);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/set_mode', params: { sessionId: newResp.result.sessionId, modeId: 'debug' } })}\n`);
      await waitMode;

      const modeResp = responses.find(r => r.id === 3) as { result?: { modeId: string } } | undefined;
      assert.equal(modeResp?.result?.modeId, 'debug');

      // session/set_model
      const waitModel = waitForMessages(5);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/set_model', params: { sessionId: newResp.result.sessionId, modelId: 'gpt-5' } })}\n`);
      await waitModel;
      const modelResp = responses.find(r => r.id === 4) as { result?: { modelId: string } } | undefined;
      assert.equal(modelResp?.result?.modelId, 'gpt-5');

      child.stdin.end();
      await new Promise<void>(resolveExit => {
        child.once('exit', () => resolveExit());
        setTimeout(() => {
          child.kill('SIGTERM');
          resolveExit();
        }, 3000).unref();
      });
    } finally {
      if (!child.killed && child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  });
});
