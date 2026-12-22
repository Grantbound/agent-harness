import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AnthropicModel,
  anthropicThinkingBudget,
  claudeCliEffortFlag,
  CliModel,
  codexCliEffortConfig,
  createModel,
  listConfiguredModels,
  modelProfileSecretName,
  normalizeThinkingLevel,
  openAiReasoningEffort,
  parseHarnessArgv,
  redactUserConfig,
  removeModelProfile,
  resolveModelConfig,
  runDoctor,
  SecretManager,
  setDefaultModelProfile,
  upsertModelProfile,
  userConfigPath,
} from '../src/index.js';

test('thinking level normalization and provider-specific mappers validate strictly', () => {
  assert.equal(normalizeThinkingLevel('default'), 'default');
  assert.equal(normalizeThinkingLevel('auto'), 'default');
  assert.equal(normalizeThinkingLevel('none'), 'off');
  assert.equal(normalizeThinkingLevel('off'), 'off');
  assert.equal(normalizeThinkingLevel('minimal'), 'low');
  assert.equal(normalizeThinkingLevel('low'), 'low');
  assert.equal(normalizeThinkingLevel('med'), 'medium');
  assert.equal(normalizeThinkingLevel('medium'), 'medium');
  assert.equal(normalizeThinkingLevel('high'), 'high');
  assert.equal(normalizeThinkingLevel('max'), 'max');
  assert.equal(normalizeThinkingLevel('xhigh'), 'max');
  assert.equal(normalizeThinkingLevel('ultra'), undefined);
  assert.equal(normalizeThinkingLevel(''), undefined);

  assert.equal(anthropicThinkingBudget('off'), undefined);
  assert.equal(anthropicThinkingBudget('default'), undefined);
  assert.equal(anthropicThinkingBudget('low'), 2048);
  assert.equal(anthropicThinkingBudget('medium'), 8192);
  assert.equal(anthropicThinkingBudget('high'), 16384);
  assert.equal(anthropicThinkingBudget('max'), 32768);

  assert.equal(openAiReasoningEffort('off'), undefined);
  assert.equal(openAiReasoningEffort('default'), undefined);
  assert.equal(openAiReasoningEffort('low'), 'low');
  assert.equal(openAiReasoningEffort('medium'), 'medium');
  assert.equal(openAiReasoningEffort('high'), 'high');
  assert.equal(openAiReasoningEffort('max'), 'high');
  assert.equal(openAiReasoningEffort('xhigh'), 'xhigh');

  assert.equal(claudeCliEffortFlag('off'), undefined);
  assert.equal(claudeCliEffortFlag('high'), 'high');
  assert.equal(claudeCliEffortFlag('max'), 'max');

  assert.equal(codexCliEffortConfig('off'), undefined);
  assert.equal(codexCliEffortConfig('medium'), 'medium');
  assert.equal(codexCliEffortConfig('max'), 'xhigh');
});

test('AnthropicModel applies extended thinking budgets, scales max_tokens, omits on off, and clones cleanly in withReasoningEffort', async () => {
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        content: [{ type: 'thinking', thinking: 'step by step' }, { type: 'text', text: 'Answer' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 20 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const base = new AnthropicModel({ apiKey: 'sk-ant-test', model: 'claude-opus-5-5', maxTokens: 8192 });
    await base.complete([{ role: 'user', content: 'hi' }], []);
    assert.equal('thinking' in bodies[0]!, false);
    assert.equal(bodies[0]?.max_tokens, 8192);

    const maxModel = base.withReasoningEffort('max');
    const turn = await maxModel.complete([{ role: 'user', content: 'hard question' }], []);
    assert.deepEqual(bodies[1]?.thinking, { type: 'enabled', budget_tokens: 32768 });
    assert.equal(bodies[1]?.max_tokens, 32768 + 4096);
    assert.equal(turn.reasoning, 'step by step');
    assert.equal(turn.text, 'Answer');

    const offModel = maxModel.withReasoningEffort?.('off');
    assert.ok(offModel);
    await offModel.complete([{ role: 'user', content: 'fast question' }], []);
    assert.equal('thinking' in bodies[2]!, false);
    assert.equal(bodies[2]?.max_tokens, 8192);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('CliModel passes allowlisted effort flags for claude-cli and codex-cli and clones in withReasoningEffort', async () => {
  const capturedClaude: string[][] = [];
  const claudeBase = new CliModel({
    provider: 'claude-cli',
    model: 'opus',
    runner: async ({ args }) => {
      capturedClaude.push(args);
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    },
  });

  await claudeBase.complete([{ role: 'user', content: 'hi' }], []);
  assert.equal(capturedClaude[0]?.includes('--effort'), false);

  await claudeBase.withReasoningEffort('high').complete([{ role: 'user', content: 'think hard' }], []);
  const effortIdx = capturedClaude[1]!.indexOf('--effort');
  assert.ok(effortIdx >= 0);
  assert.equal(capturedClaude[1]![effortIdx + 1], 'high');

  await claudeBase.withReasoningEffort('off').complete([{ role: 'user', content: 'no think' }], []);
  assert.equal(capturedClaude[2]?.includes('--effort'), false);

  const capturedCodex: string[][] = [];
  const codexBase = new CliModel({
    provider: 'codex-cli',
    model: 'gpt-6.2-sol',
    runner: async ({ args }) => {
      capturedCodex.push(args);
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    },
  });

  await codexBase.withReasoningEffort('max').complete([{ role: 'user', content: 'deep' }], []);
  assert.ok(capturedCodex[0]?.includes('model_reasoning_effort=xhigh'));

  await codexBase.withReasoningEffort('low').complete([{ role: 'user', content: 'quick' }], []);
  assert.ok(capturedCodex[1]?.includes('model_reasoning_effort=low'));
});

test('multi-model user config CRUD, per-model vault keys, redaction, profile resolution, and CLI --thinking parsing', async () => {
  const cfgDir = join(tmpdir(), `gb-multi-cfg-${randomUUID()}`);
  await mkdir(cfgDir, { recursive: true });
  const prevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;

  try {
    process.env.GRANTBOUND_CONFIG_DIR = cfgDir;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;

    const sm = new SecretManager();
    const geminiSecret = modelProfileSecretName('gemini-pro');
    const claudeSecret = modelProfileSecretName('claude-opus');
    await sm.setSecret(geminiSecret, 'AIza-test-gemini-key', { scope: 'global', allow: [] });
    await sm.setSecret(claudeSecret, 'sk-ant-test-claude-key', { scope: 'global', allow: [] });

    await upsertModelProfile({
      id: 'gemini-pro',
      label: 'Gemini 3.1 Pro',
      provider: 'openai',
      model: 'gemini-3.1-pro-preview',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKeySecret: geminiSecret,
      defaultThinking: 'medium',
      contextWindow: 1_000_000,
    });

    await upsertModelProfile(
      {
        id: 'claude-opus',
        label: 'Claude Opus 5.5',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        apiKeySecret: claudeSecret,
        defaultThinking: 'high',
      },
      { setDefault: true },
    );

    const listed = await listConfiguredModels();
    assert.equal(listed.length, 2);
    assert.equal(listed.find(m => m.id === 'claude-opus')?.isDefault, true);
    assert.equal(listed.find(m => m.id === 'gemini-pro')?.configured, true);
    assert.equal(listed.find(m => m.id === 'claude-opus')?.configured, true);

    // Default resolution picks defaultModelId (claude-opus)
    const defaultCfg = resolveModelConfig();
    assert.equal(defaultCfg?.profileId, 'claude-opus');
    assert.equal(defaultCfg?.provider, 'anthropic');
    assert.equal(defaultCfg?.apiKey, 'sk-ant-test-claude-key');
    assert.equal(defaultCfg?.reasoningEffort, 'high');

    // Selecting secondary profile by profileId uses its own vault secret, baseUrl, contextWindow, and defaultThinking
    const geminiCfg = resolveModelConfig({ profileId: 'gemini-pro' });
    assert.equal(geminiCfg?.profileId, 'gemini-pro');
    assert.equal(geminiCfg?.provider, 'openai');
    assert.equal(geminiCfg?.apiKey, 'AIza-test-gemini-key');
    assert.equal(geminiCfg?.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
    assert.equal(geminiCfg?.reasoningEffort, 'medium');
    assert.equal(geminiCfg?.contextWindow, 1_000_000);

    // CLI `--model gemini-pro --thinking off` matches profile id and overrides defaultThinking
    const cliOpts = parseHarnessArgv(['run', 'hello', '--model', 'gemini-pro', '--thinking', 'off']);
    assert.equal(cliOpts.model, 'gemini-pro');
    assert.equal(cliOpts.reasoningEffort, 'off');
    const overrideCfg = resolveModelConfig({ model: cliOpts.model, thinkingLevel: cliOpts.reasoningEffort });
    assert.equal(overrideCfg?.profileId, 'gemini-pro');
    assert.equal(overrideCfg?.reasoningEffort, 'off');

    // Unknown explicit profileId does not silently fall back to another model
    assert.equal(resolveModelConfig({ profileId: 'nonexistent' }), undefined);
    assert.equal(createModel({ profileId: 'nonexistent' }), undefined);

    // Switch default and verify config redaction
    await setDefaultModelProfile('gemini-pro');
    const nextDefault = resolveModelConfig();
    assert.equal(nextDefault?.profileId, 'gemini-pro');

    const rawConfig = await readFile(userConfigPath(), 'utf8');
    assert.doesNotMatch(rawConfig, /AIza-test-gemini-key/);
    assert.doesNotMatch(rawConfig, /sk-ant-test-claude-key/);

    const redacted = redactUserConfig({
      models: [{ id: 'x', label: 'X', provider: 'openai', model: 'm', apiKey: 'sk-1234567890abcd' }],
    });
    assert.equal((redacted.models as Array<{ apiKey?: string }>)[0]?.apiKey, 'sk-1...abcd');

    // Doctor recognizes multi-model vault configuration
    const doctor = await runDoctor({ forceRefresh: true });
    assert.equal(doctor.providerConfigured, true);

    // Removing default promotes remaining model
    const rem = await removeModelProfile('gemini-pro');
    assert.equal(rem.removed, true);
    assert.equal(rem.config.defaultModelId, 'claude-opus');
  } finally {
    if (prevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
    else process.env.GRANTBOUND_CONFIG_DIR = prevCfgDir;
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
    await rm(cfgDir, { recursive: true, force: true });
  }
});
