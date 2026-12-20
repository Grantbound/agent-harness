// Fixed evaluator: runs the harness `run` loop over the battery and prints a
// single JSON metric including resolve rate, speed, token usage, cache hits, and cost.
// Integrity-protected: the autoresearch loop must not edit this file or battery.mjs.
// Usage: EVAL_BATTERY=hard node research/eval/run.mjs
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { apiKeyPresent, researchEvalOutcome } from '../../dist/src/eval-score.js';

const ALLOWED_BATTERIES = {
  battery: './battery.mjs',
  hard: './hard.mjs',
  humaneval: './humaneval.mjs',
  humanevalplus: './humanevalplus.mjs',
  multiplts: './multipl_ts.mjs',
};
const batteryKey = process.env.EVAL_BATTERY ?? 'battery';
const batterySpec = ALLOWED_BATTERIES[batteryKey];
if (!batterySpec) {
  process.stderr.write(`Unknown EVAL_BATTERY=${batteryKey}; allowed: ${Object.keys(ALLOWED_BATTERIES).join(', ')}\n`);
  process.exit(2);
}
const { TASKS } = await import(batterySpec);

const execFileP = promisify(execFile);
const HARNESS_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = join(HARNESS_ROOT, 'dist', 'src', 'bin.js');
const TASK_TIMEOUT_MS = Number(process.env.EVAL_TASK_TIMEOUT_MS ?? 240000);
const MAX_TURNS_OVERRIDE = process.env.EVAL_MAX_TURNS ? Number(process.env.EVAL_MAX_TURNS) : undefined;
const PRICE_IN_PER_M = Number(process.env.EVAL_PRICE_IN_PER_M ?? 0.75);
const PRICE_CACHED_PER_M = Number(process.env.EVAL_PRICE_CACHED_PER_M ?? 0.075);
const PRICE_OUT_PER_M = Number(process.env.EVAL_PRICE_OUT_PER_M ?? 3.75);

function parseSummary(stdout) {
  const turnsMatch = stdout.match(/turns=(\d+)/);
  const stopMatch = stdout.match(/stop=([^\s\]]+)/);
  const inMatch = stdout.match(/\bin=(\d+)/);
  const cachedMatch = stdout.match(/\bcached=(\d+)/);
  const outMatch = stdout.match(/\bout=(\d+)/);
  return {
    turns: turnsMatch ? Number(turnsMatch[1]) : NaN,
    stopReason: stopMatch ? stopMatch[1] : undefined,
    inputTokens: inMatch ? Number(inMatch[1]) : 0,
    cachedTokens: cachedMatch ? Number(cachedMatch[1]) : 0,
    outputTokens: outMatch ? Number(outMatch[1]) : 0,
  };
}

function estimateCostUsd(inputTokens, cachedTokens, outputTokens) {
  const uncached = Math.max(0, inputTokens - cachedTokens);
  return (
    (uncached / 1e6) * PRICE_IN_PER_M
    + (cachedTokens / 1e6) * PRICE_CACHED_PER_M
    + (outputTokens / 1e6) * PRICE_OUT_PER_M
  );
}

async function runTask(task) {
  const dir = await mkdtemp(join(tmpdir(), `eval-${task.name}-`));
  await task.setup(dir);
  const maxTurns = MAX_TURNS_OVERRIDE ?? task.maxTurns;
  let stdout = '';
  let crashed = false;
  const startedAt = Date.now();
  try {
    const res = await execFileP(
      'node',
      [CLI, 'run', task.prompt, '--workspace', dir, '--max-turns', String(maxTurns)],
      { cwd: HARNESS_ROOT, timeout: TASK_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
    );
    stdout = res.stdout + res.stderr;
  } catch (error) {
    crashed = true;
    stdout = `${error.stdout ?? ''}${error.stderr ?? ''}${error.message ?? ''}`;
  }
  const wallMs = Date.now() - startedAt;
  const pass = crashed ? false : await task.grade(dir, execFileP);
  const parsed = parseSummary(stdout);
  const costUsd = estimateCostUsd(parsed.inputTokens, parsed.cachedTokens, parsed.outputTokens);
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  return {
    name: task.name,
    pass,
    turns: Number.isNaN(parsed.turns) ? maxTurns : parsed.turns,
    crashed,
    wallMs,
    stopReason: parsed.stopReason ?? (crashed ? 'crashed' : 'unknown'),
    inputTokens: parsed.inputTokens,
    cachedTokens: parsed.cachedTokens,
    outputTokens: parsed.outputTokens,
    costUsd: Number(costUsd.toFixed(6)),
    ...(!pass ? { tail: stdout.slice(-400).trim() } : {}),
  };
}

async function main() {
  const results = [];
  for (const task of TASKS) {
    // eslint-disable-next-line no-await-in-loop
    results.push(await runTask(task));
  }
  const passes = results.filter(r => r.pass).length;
  const totalTurns = results.reduce((sum, r) => sum + r.turns, 0);
  const totalWallMs = results.reduce((sum, r) => sum + r.wallMs, 0);
  const totalInputTokens = results.reduce((sum, r) => sum + r.inputTokens, 0);
  const totalCachedTokens = results.reduce((sum, r) => sum + r.cachedTokens, 0);
  const totalOutputTokens = results.reduce((sum, r) => sum + r.outputTokens, 0);
  const totalCostUsd = Number(results.reduce((sum, r) => sum + r.costUsd, 0).toFixed(6));
  const cacheHitRate = totalInputTokens > 0 ? Number((totalCachedTokens / totalInputTokens).toFixed(4)) : 0;
  const metric = {
    battery: batteryKey,
    model: process.env.OPENAI_MODEL ?? '(default)',
    passes,
    total: results.length,
    totalTurns,
    totalWallMs,
    totalInputTokens,
    totalCachedTokens,
    totalOutputTokens,
    cacheHitRate,
    totalCostUsd,
    tasks: results,
  };
  const outcome = researchEvalOutcome(metric, apiKeyPresent(process.env));
  if (outcome.message) process.stderr.write(`${outcome.message}\n`);
  process.stdout.write(JSON.stringify(metric) + '\n');
  process.exitCode = outcome.code;
}

main().catch(error => {
  process.stderr.write(String(error?.stack ?? error) + '\n');
  process.exit(1);
});
