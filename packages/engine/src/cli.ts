#!/usr/bin/env node
import './sqlite-warning.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { AtifTrajectoryWriter } from './atif.js';
import { DEFAULT_MAX_TURNS } from './constants.js';
import { isMemoryPreviewTruncated } from './context.js';
import { openGrantboundStore } from './grantbound-store.js';
import { modeContextFor } from './grants.js';
import { createHarnessCup } from './host.js';
import { ensureHarnessLayout, loadHarnessState } from './harness-state.js';
import { runAgentLoop } from './loop.js';
import { createModel, resolveModelConfig, stripReasoning } from './provider.js';
import { runNamedSubagent } from './run-subagent.js';
import { SecretManager } from './secrets.js';
import { SessionLog } from './session.js';
import { createSubagent, listSubagents, loadSubagent } from './subagent.js';
import { TerminalSessionManager } from './terminal-pty.js';
import { Workspace } from './workspace.js';

interface CliOptions {
  command: string;
  subcommand: string;
  name: string;
  prompt: string;
  workspace: string;
  maxTurns: number;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  promptFile?: string;
  taskFile?: string;
  reasoningEffort?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  osSandbox?: 'auto' | 'strict' | 'off';
  atifPath?: string;
  allow?: string;
  help: boolean;
  unknownCommand?: string;
}

export const HARNESS_COMMANDS = ['run', 'init', 'tools', 'subagent'] as const;

export function parseHarnessArgv(argv: string[]): CliOptions {
  const options: CliOptions = {
    command: 'run',
    subcommand: '',
    name: '',
    prompt: '',
    workspace: process.cwd(),
    maxTurns: DEFAULT_MAX_TURNS,
    help: false,
  };
  const rest: string[] = [];
  let commandParsed = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token) continue;
    if (token === '--help' || token === '-h') { options.help = true; continue; }
    if (token === '--workspace' || token === '-C') {
      options.workspace = argv[++i] ?? options.workspace;
      continue;
    }
    if (token === '--max-turns') {
      options.maxTurns = Number(argv[++i] ?? DEFAULT_MAX_TURNS);
      continue;
    }
    if (token === '--api-key') {
      options.apiKey = argv[++i];
      continue;
    }
    if (token === '--base-url') {
      options.baseUrl = argv[++i];
      continue;
    }
    if (token === '--model') {
      options.model = argv[++i];
      continue;
    }
    if (token === '--prompt') {
      options.promptFile = argv[++i];
      continue;
    }
    if (token === '--task-file') {
      options.taskFile = argv[++i];
      continue;
    }
    if (token === '--reasoning-effort' || token === '--thinking' || token === '-t') {
      options.reasoningEffort = argv[++i];
      continue;
    }
    if (token === '--context-window') {
      const val = Number(argv[++i]);
      if (Number.isFinite(val) && val > 0) options.contextWindow = Math.floor(val);
      continue;
    }
    if (token === '--max-output-tokens') {
      const val = Number(argv[++i]);
      if (Number.isFinite(val) && val > 0) options.maxOutputTokens = Math.floor(val);
      continue;
    }
    if (token === '--os-sandbox') {
      const v = argv[++i];
      if (v === 'auto' || v === 'strict' || v === 'off') options.osSandbox = v;
      continue;
    }
    if (token === '--atif-trajectory' || token === '--atif') {
      options.atifPath = argv[++i];
      continue;
    }
    if (token === '--allow') {
      options.allow = argv[++i];
      continue;
    }
    if (token === '--all-tools') {
      continue;
    }
    if (
      !token.startsWith('-') &&
      !commandParsed &&
      rest.length === 0
    ) {
      if ((HARNESS_COMMANDS as readonly string[]).includes(token)) {
        options.command = token;
        commandParsed = true;
        continue;
      }
      options.command = 'unknown';
      options.unknownCommand = token;
      commandParsed = true;
      continue;
    }
    rest.push(token);
  }
  if (options.command === 'subagent') {
    options.subcommand = rest.shift() ?? '';
    if (options.subcommand === 'create' || options.subcommand === 'run') {
      options.name = rest.shift() ?? '';
    }
  }
  options.prompt = rest.join(' ').trim();
  return options;
}

const USAGE = `Usage: harness <run|init|tools|subagent> [prompt] [options]

Coding agent CLI. Tools and policy go through Grantbound. The loop, context, and session live here.

Commands:
  run <prompt>    run the agent (requires an API key)
  init            create .harness layout in the workspace
  tools           list Grantbound-authorized tools for agent:coder
  subagent create <name> --prompt <file> [--allow a,b,c] [--model <id>]
                  save a reusable, Grantbound-scoped subagent (own subject + memory)
  subagent list   list saved subagents and their allowed capabilities
  subagent run <name> <goal>
                  run a saved subagent as its own subject (requires an API key)

Unknown first tokens are errors (they are not treated as a run prompt).
Autoresearch and benchmark batteries live under research/ (node research/eval/run.mjs), not as harness verbs.

Options (run):
  --workspace <dir>       workspace root (default: cwd)
  --max-turns <n>         turn budget (default: 40)
  --api-key <key>         API key (overrides OPENAI_API_KEY)
  --base-url <url>        OpenAI-compatible API root (overrides OPENAI_BASE_URL)
  --model <id>            configured model profile id or wire model id
  --thinking <level>      thinking level: default | off | low | medium | high | max
  --reasoning-effort <l>  alias for --thinking

Options (subagent):
  --prompt <file>         system prompt file for 'subagent create'
  --allow a,b,c           comma-separated capability ids the subagent may use
  --model <id>            optional model override for 'subagent create' / 'subagent run'
  --workspace <dir>       workspace root (default: cwd)

Env (OpenAI-compatible providers, including OpenRouter):
  OPENAI_API_KEY          default https://api.openai.com/v1 when OPENAI_BASE_URL is unset
  OPENAI_BASE_URL         e.g. https://openrouter.ai/api/v1
  OPENAI_MODEL            e.g. anthropic/claude-sonnet-4 on OpenRouter
  GRANTBOUND_THINKING_LEVEL  default | off | low | medium | high | max

Example (OpenRouter):
  harness run "fix tests" \\
    --base-url https://openrouter.ai/api/v1 \\
    --api-key "$OPENROUTER_API_KEY" \\
    --model anthropic/claude-sonnet-4 \\
    --thinking high
`;

export async function runCli(argv: string[], write: (text: string) => void = text => { process.stdout.write(text); }): Promise<number> {
  const options = parseHarnessArgv(argv);
  if (options.help) {
    write(USAGE);
    return 0;
  }
  if (options.command === 'unknown') {
    write(`Unknown command: ${options.unknownCommand}\n`);
    write('Research/eval scripts live under research/, not as harness verbs.\n');
    write(USAGE);
    return 1;
  }
  const workspace = new Workspace(options.workspace);
  await workspace.ensureRoot();
  if (options.command === 'init') {
    await ensureHarnessLayout(workspace);
    const store = openGrantboundStore(workspace);
    await store.ready;
    store.close();
    write(`Initialized harness files under ${workspace.join('.harness')}\n`);
    return 0;
  }
  if (options.command === 'tools') {
    const { grantbound, coder } = createHarnessCup(workspace);
    const view = await grantbound.project({
      subject: coder,
      goal: options.prompt || 'list tools',
      context: { purpose: 'coding', channel: 'cli', workspace: workspace.root },
    });
    for (const capability of view.capabilities) {
      write(`${capability.id}\t${capability.risk}\n`);
    }
    return 0;
  }
  if (options.command === 'subagent') {
    return runSubagentCommand(options, workspace, write);
  }
  let goalPrompt = options.prompt;
  if (!goalPrompt && options.taskFile) {
    if (options.taskFile === '-') {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      goalPrompt = Buffer.concat(chunks).toString('utf8').trim();
    } else {
      goalPrompt = (await readFile(options.taskFile, 'utf8')).trim();
    }
  }
  if (!goalPrompt) {
    write('A prompt is required for run (pass a prompt or --task-file <path>).\n');
    write(USAGE);
    return 1;
  }
  const modelOverrides = {
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    maxTokens: options.maxOutputTokens,
  };
  const resolvedConfig = resolveModelConfig(modelOverrides, workspace.root);
  const model = resolvedConfig ? createModel(modelOverrides, workspace.root) : undefined;
  if (!model) {
    write('An API key is required for run (OPENAI_API_KEY, `grantbound secret set OPENAI_API_KEY`, `grantbound models add`, or --api-key).\n');
    return 1;
  }
  const envOsSandbox = process.env.GRANTBOUND_OS_SANDBOX;
  const osSandbox: 'auto' | 'strict' | 'off' =
    options.osSandbox
    ?? (envOsSandbox === 'auto' || envOsSandbox === 'strict' || envOsSandbox === 'off' ? envOsSandbox : 'auto');
  const envCtxWin = process.env.GRANTBOUND_CONTEXT_WINDOW ? Number(process.env.GRANTBOUND_CONTEXT_WINDOW) : undefined;
  const contextWindow = options.contextWindow
    ?? (envCtxWin && Number.isFinite(envCtxWin) && envCtxWin > 0 ? Math.floor(envCtxWin) : undefined)
    ?? resolvedConfig?.contextWindow;
  const atifPath = options.atifPath ?? process.env.GRANTBOUND_ATIF_PATH;

  await ensureHarnessLayout(workspace);
  const store = openGrantboundStore(workspace);
  await store.ready;
  const secrets = new SecretManager(workspace.root);
  const terminals = new TerminalSessionManager(workspace, { secrets });
  let activeCup: ReturnType<typeof createHarnessCup>['grantbound'] | undefined;
  try {
    const { grantbound, coder, runtime } = createHarnessCup(workspace, {
      receipts: store.receiptSink,
      store,
      secrets,
      terminals,
      osSandbox,
    });
    activeCup = grantbound;
    // Hydrate persisted workspace deny/allowlist policies (preserving ALL built-in policies, clamping custom priority <= 25, and rejecting wildcard ** / secret:* allow policies)
    const initialBuiltIns = grantbound.policy.list();
    const builtInById = new Map(initialBuiltIns.map(p => [p.id, p]));
    await grantbound.hydrate();
    for (const pol of grantbound.policy.list()) {
      const builtIn = builtInById.get(pol.id);
      if (builtIn) {
        if (builtIn.system) grantbound.policy.registerSystemPolicy(builtIn);
        else {
          if (pol.system) grantbound.policy.remove(pol.id, { allowSystem: true });
          grantbound.policy.replace(builtIn);
        }
        continue;
      }
      const isStrayProtected =
        pol.id.startsWith('external-input-guard-')
        || pol.id.startsWith('prompt-injection-guard-')
        || pol.id.startsWith('taint-guard-')
        || pol.id.endsWith('-owner-all')
        || pol.id.startsWith('mode-')
        || pol.id.startsWith('session-mode-')
        || pol.id.startsWith('workflow-mode-')
        || pol.id.startsWith('sub-mode-')
        || pol.id.startsWith('mcp-confirm-');
      const resources: string[] = [];
      if (typeof pol.resource?.id === 'string') resources.push(pol.resource.id);
      if (Array.isArray(pol.resource?.ids)) {
        for (const rid of pol.resource.ids) {
          if (typeof rid === 'string') resources.push(rid);
        }
      }
      const hasOverbroadAllow =
        pol.effect === 'allow'
        && resources.some(r => {
          const s = r.trim();
          return s === '*' || s === '**' || s.startsWith('secret:') || s.includes('**');
        });
      if (isStrayProtected || hasOverbroadAllow) {
        grantbound.policy.remove(pol.id, { allowSystem: true });
        continue;
      }
      const { system: _strippedSystem, ...cleanPol } = pol;
      const clampedPriority = typeof cleanPol.priority === 'number' && Number.isFinite(cleanPol.priority)
        ? Math.min(cleanPol.priority, 25)
        : 20;
      if (pol.system) {
        grantbound.policy.remove(pol.id, { allowSystem: true });
      }
      grantbound.policy.replace({ ...cleanPol, priority: clampedPriority });
    }
    // Re-register any built-in policy that hydration might have omitted
    for (const builtIn of initialBuiltIns) {
      if (builtIn.system) grantbound.policy.registerSystemPolicy(builtIn);
      else grantbound.policy.replace(builtIn);
    }
    runtime.model = model;
    const state = await loadHarnessState(workspace, store, coder.id);
    const sessionId = randomUUID();
    const session = new SessionLog(workspace, sessionId, store, coder.id);
    const atifWriter = atifPath
      ? new AtifTrajectoryWriter(atifPath, {
          sessionId,
          version: process.env.GRANTBOUND_CLI_VERSION ?? '1.5.3',
          modelName: resolvedConfig?.model,
        })
      : undefined;
    const allToolsFlag = argv.includes('--all-tools');
    const memoryTruncated = isMemoryPreviewTruncated(state.memory);
    const hasFeatures = Array.isArray(state.featureList) && state.featureList.length > 0;
    const mentionsMemory = /\b(memory|progress|remember|persist)\b/i.test(goalPrompt);
    const mentionsAudit = /\b(audit|receipt|receipts|history|checkpoint|checkpoints|undo|revert|verify|chain|grantbound\.db)\b/i.test(goalPrompt);
    const mentionsSubagentCreate = /\b(subagent|sub-agent|specialist|persona|reusable agent)\b/i.test(goalPrompt);
    const mentionsArtifact = /\bartifact/i.test(goalPrompt);
    const filterCapabilities = allToolsFlag
      ? undefined
      : (cap: { id: string }): boolean => {
          if (cap.id === 'harness.view.emit') return false;
          if (cap.id === 'workspace.exec') return false;
          if (cap.id === 'workspace.revert') return false;
          if (cap.id === 'harness.skill.read' && state.skills.length === 0) return false;
          if (cap.id === 'harness.features.read' && !hasFeatures) return false;
          if (cap.id === 'harness.memory.read' && !memoryTruncated && !mentionsMemory) {
            return false;
          }
          if ((cap.id === 'harness.memory.write_json' || cap.id === 'harness.memory.append_progress') && !mentionsMemory) {
            return false;
          }
          if (cap.id === 'harness.subagent.create' && !mentionsSubagentCreate) return false;
          if (cap.id === 'harness.artifact.read' && !mentionsArtifact) return false;
          if (cap.id === 'harness.audit.query' && !mentionsAudit) return false;
          return true;
        };
    const result = await runAgentLoop({
      grantbound,
      coder,
      workspace,
      state,
      model,
      goal: goalPrompt,
      maxTurns: options.maxTurns,
      session,
      checkpoints: runtime.checkpoints,
      secrets: runtime.secrets,
      extraContext: () => modeContextFor(runtime.approvalMode),
      filterCapabilities,
      contextWindow,
      atifWriter,
      modelMeta: {
        ...(resolvedConfig?.profileId ? { modelId: resolvedConfig.profileId } : {}),
        ...(resolvedConfig?.label || resolvedConfig?.model ? { modelLabel: resolvedConfig.label ?? resolvedConfig.model } : {}),
        ...(resolvedConfig?.reasoningEffort ? { thinkingLevel: resolvedConfig.reasoningEffort } : {}),
      },
    });
    const u = result.usage;
    const usageStr = u ? ` in=${u.inputTokens} cached=${u.cachedTokens} out=${u.outputTokens}` : '';
    write(`${stripReasoning(result.text)}\n\n[stop=${result.stopReason} turns=${result.turns}${usageStr} session=${result.sessionId}]\n`);
    return 0;
  } finally {
    await terminals.killAll().catch(() => {});
    await activeCup?.flushPersistence().catch(() => {});
    store.close();
  }
}

async function runSubagentCommand(
  options: CliOptions,
  workspace: Workspace,
  write: (text: string) => void,
): Promise<number> {
  await ensureHarnessLayout(workspace);
  if (options.subcommand === 'create') {
    if (!options.name) {
      write('A subagent name is required: harness subagent create <name> --prompt <file>\n');
      return 1;
    }
    if (!options.promptFile) {
      write('A prompt file is required: harness subagent create <name> --prompt <file>\n');
      return 1;
    }
    const promptText = await readFile(options.promptFile, 'utf8');
    const allow = options.allow
      ? options.allow.split(',').map(item => item.trim()).filter(Boolean)
      : undefined;
    const spec = await createSubagent(workspace, {
      name: options.name,
      promptText,
      allow,
      ...(options.model?.trim() ? { model: options.model.trim() } : {}),
    });
    write(`Created subagent ${spec.name} (${spec.id})\n`);
    write(`  allow: ${spec.allow.join(', ')}\n`);
    if (spec.model) {
      write(`  model: ${spec.model}\n`);
    }
    return 0;
  }
  if (options.subcommand === 'list') {
    const specs = await listSubagents(workspace);
    if (specs.length === 0) {
      write('No subagents saved.\n');
      return 0;
    }
    for (const spec of specs) {
      write(`${spec.name}\t${spec.allow.join(', ')}\n`);
    }
    return 0;
  }
  if (options.subcommand === 'run') {
    if (!options.name) {
      write('A subagent name is required: harness subagent run <name> <goal>\n');
      return 1;
    }
    if (!options.prompt) {
      write('A goal is required: harness subagent run <name> <goal>\n');
      return 1;
    }
    const { spec } = await loadSubagent(workspace, options.name);
    const model = createModel({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      model: options.model ?? spec.model,
      reasoningEffort: options.reasoningEffort,
      maxTokens: options.maxOutputTokens,
    }, workspace.root);
    if (!model) {
      write('An API key is required for run (OPENAI_API_KEY or --api-key).\n');
      return 1;
    }
    const envOsSandbox = process.env.GRANTBOUND_OS_SANDBOX;
    const osSandbox: 'auto' | 'strict' | 'off' =
      options.osSandbox
      ?? (envOsSandbox === 'auto' || envOsSandbox === 'strict' || envOsSandbox === 'off' ? envOsSandbox : 'auto');
    const store = openGrantboundStore(workspace);
    await store.ready;
    const secrets = new SecretManager(workspace.root);
    const terminals = new TerminalSessionManager(workspace, { secrets });
    let activeCup: ReturnType<typeof createHarnessCup>['grantbound'] | undefined;
    try {
      const { grantbound, runtime } = createHarnessCup(workspace, {
        receipts: store.receiptSink,
        store,
        secrets,
        terminals,
        osSandbox,
      });
      activeCup = grantbound;
      runtime.model = model;
      const result = await runNamedSubagent({
        workspace,
        name: options.name,
        goal: options.prompt,
        grantbound,
        model,
        store,
        checkpoints: runtime.checkpoints,
        secrets: runtime.secrets,
        maxTurns: options.maxTurns,
        reasoningEffort: options.reasoningEffort,
      });
      write(`${stripReasoning(result.text)}\n\n[stop=${result.stopReason} turns=${result.turns} session=${result.sessionId}]\n`);
      return 0;
    } finally {
      await terminals.killAll().catch(() => {});
      await activeCup?.flushPersistence().catch(() => {});
      store.close();
    }
  }
  write(`Unknown subagent subcommand: ${options.subcommand || '(none)'}\n`);
  write(USAGE);
  return 1;
}

