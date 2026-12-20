// Karpathy-style autoresearch ratchet for the agent-harness (v2).
// Improvements over v1:
//   - Targets live monorepo paths under packages/engine/src/* (not stale root src/*).
//   - Uses surgical SEARCH/REPLACE edit hunks instead of full-file rewrites so large
//     files (e.g. loop.ts) never truncate or silently drop unrelated logic.
//   - Feeds failed task tails plus slowest/costliest task outliers into the researcher.
//   - Scores candidates on (passes, costUsd, wallMs, totalTurns) and checks out cleanly on regression.
//
// Env: OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_MODEL (researcher + evaluator model).
// Config: RESEARCH_ITERATIONS (default 6), RESEARCH_TARGETS (comma list), RESEARCH_TRIALS (default 1).
import { execFile } from 'node:child_process';
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const HARNESS_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS = join(HARNESS_ROOT, 'research', 'results.tsv');
const PROGRAM = join(HARNESS_ROOT, 'research', 'program.md');

const ITERATIONS = Number(process.env.RESEARCH_ITERATIONS ?? 6);
const TRIALS = Math.max(1, Number(process.env.RESEARCH_TRIALS ?? 1));
const TARGETS = (
  process.env.RESEARCH_TARGETS
  ?? 'packages/engine/src/loop.ts,packages/engine/src/tools.ts,packages/engine/src/context.ts,packages/engine/src/provider.ts,packages/engine/src/compaction.ts,packages/engine/src/cli.ts'
).split(',').map(s => s.trim()).filter(Boolean);

function log(msg) { process.stdout.write(`[loop] ${msg}\n`); }

async function sh(cmd, cwd = HARNESS_ROOT) {
  return execFileP('bash', ['-lc', cmd], { cwd, maxBuffer: 64 * 1024 * 1024 });
}

async function tryBuildAndTest() {
  try {
    await sh('npm run build');
    await sh('npm test');
    return true;
  } catch (error) {
    log(`build/test failed: ${String(error.stderr ?? error.message).slice(-350)}`);
    return false;
  }
}

async function runEvalOnce() {
  const { stdout } = await sh('node research/eval/run.mjs');
  const line = stdout.trim().split('\n').filter(Boolean).pop();
  return JSON.parse(line);
}

async function runEval() {
  const runs = [];
  for (let t = 0; t < TRIALS; t++) {
    // eslint-disable-next-line no-await-in-loop
    runs.push(await runEvalOnce());
  }
  if (runs.length === 1) return runs[0];
  const avg = (fn) => runs.reduce((s, r) => s + fn(r), 0) / runs.length;
  return {
    ...runs[runs.length - 1],
    passes: Number(avg(r => r.passes).toFixed(2)),
    totalTurns: Number(avg(r => r.totalTurns).toFixed(2)),
    totalWallMs: Math.round(avg(r => r.totalWallMs ?? 0)),
    totalCostUsd: Number(avg(r => r.totalCostUsd ?? 0).toFixed(6)),
    cacheHitRate: Number(avg(r => r.cacheHitRate ?? 0).toFixed(4)),
    trials: runs.length,
  };
}

// Primary: passes (higher is better).
// Tie-breaker when passes are equal: lower cost (>2% improvement), else faster wall time / fewer turns.
function better(candidate, best) {
  if (candidate.passes !== best.passes) return candidate.passes > best.passes;
  const candCost = candidate.totalCostUsd ?? 0;
  const bestCost = best.totalCostUsd ?? 0;
  if (bestCost > 0 && candCost > 0) {
    const costDeltaPct = (bestCost - candCost) / bestCost;
    if (Math.abs(costDeltaPct) >= 0.02) return candCost < bestCost;
  }
  if (candidate.totalTurns !== best.totalTurns) return candidate.totalTurns < best.totalTurns;
  return (candidate.totalWallMs ?? Infinity) < (best.totalWallMs ?? Infinity);
}

function summarizeDiagnostics(metric) {
  const tasks = Array.isArray(metric.tasks) ? metric.tasks : [];
  const fails = tasks.filter(t => !t.pass);
  const slowest = [...tasks].sort((a, b) => (b.wallMs ?? 0) - (a.wallMs ?? 0)).slice(0, 3);
  const costliest = [...tasks].sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0)).slice(0, 3);
  const lines = [
    `passes=${metric.passes}/${metric.total} turns=${metric.totalTurns} wallMs=${metric.totalWallMs ?? 0} costUsd=$${(metric.totalCostUsd ?? 0).toFixed(5)} cacheHit=${((metric.cacheHitRate ?? 0) * 100).toFixed(1)}%`,
  ];
  if (fails.length > 0) {
    lines.push('Failed tasks:');
    for (const f of fails.slice(0, 5)) {
      lines.push(`  - ${f.name} (stop=${f.stopReason}, turns=${f.turns}, wallMs=${f.wallMs}): ${(f.tail ?? '').replace(/\s+/g, ' ').slice(0, 220)}`);
    }
  }
  if (costliest.length > 0) {
    lines.push('Costliest tasks:');
    for (const c of costliest) {
      lines.push(`  - ${c.name}: $${(c.costUsd ?? 0).toFixed(5)} (in=${c.inputTokens}, cached=${c.cachedTokens}, out=${c.outputTokens}, turns=${c.turns})`);
    }
  }
  if (slowest.length > 0) {
    lines.push('Slowest tasks:');
    for (const s of slowest) {
      lines.push(`  - ${s.name}: ${((s.wallMs ?? 0) / 1000).toFixed(2)}s (turns=${s.turns})`);
    }
  }
  return lines.join('\n');
}

function parsePatchBlocks(content) {
  const blocks = [];
  const re = /<<<<<<< SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>> REPLACE/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    blocks.push({ search: m[1], replace: m[2] });
  }
  return blocks;
}

function applyPatchBlocks(original, blocks) {
  let updated = original;
  for (const { search, replace } of blocks) {
    const idx = updated.indexOf(search);
    if (idx === -1) return null;
    if (updated.indexOf(search, idx + search.length) !== -1) return null; // ambiguous match
    updated = updated.slice(0, idx) + replace + updated.slice(idx + search.length);
  }
  return updated;
}

async function callResearcher(programText, targetPath, currentCode, best) {
  const system =
    'You are an autoresearch agent improving a TypeScript coding-agent harness. '
    + 'Propose ONE focused, high-leverage improvement to the target file based on the benchmark diagnostics. '
    + 'Return one or more exact SEARCH/REPLACE edit blocks using this exact format:\n'
    + '<<<<<<< SEARCH\n<exact existing lines>\n=======\n<replacement lines>\n>>>>>>> REPLACE\n'
    + 'Keep changes minimal, typed, non-interactive, add no new dependencies, and never weaken Grantbound policy/jail invariants.';
  const user =
    `# Research brief\n${programText}\n\n`
    + `# Current best benchmark diagnostics\n${summarizeDiagnostics(best)}\n\n`
    + `# Target file: ${targetPath}\n\`\`\`ts\n${currentCode}\n\`\`\`\n\n`
    + `Return ONLY SEARCH/REPLACE blocks for ${targetPath}.`;
  const res = await fetch(`${process.env.OPENAI_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL,
      temperature: 0,
      max_tokens: 4096,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    }),
  });
  if (!res.ok) throw new Error(`researcher HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  const content = json.choices?.[0]?.message?.content ?? '';
  const blocks = parsePatchBlocks(content);
  if (blocks.length === 0) return null;
  return applyPatchBlocks(currentCode, blocks);
}

async function main() {
  await writeFile(RESULTS, 'iter\ttarget\tbuild_tests\tpasses\ttotalTurns\twallMs\tcostUsd\tcacheHit\tdecision\n');
  const programText = await readFile(PROGRAM, 'utf8');

  log('building baseline...');
  if (!(await tryBuildAndTest())) throw new Error('baseline does not build/test');
  let best = await runEval();
  log(`baseline: ${summarizeDiagnostics(best).split('\n')[0]}`);
  await appendFile(
    RESULTS,
    `0\t(baseline)\tok\t${best.passes}\t${best.totalTurns}\t${best.totalWallMs ?? 0}\t${(best.totalCostUsd ?? 0).toFixed(6)}\t${best.cacheHitRate ?? 0}\tbaseline\n`,
  );

  for (let i = 1; i <= ITERATIONS; i++) {
    const target = TARGETS[(i - 1) % TARGETS.length];
    log(`iteration ${i}/${ITERATIONS} target=${target}`);
    const before = await readFile(join(HARNESS_ROOT, target), 'utf8');
    let proposal = null;
    try {
      proposal = await callResearcher(programText, target, before, best);
    } catch (error) {
      log(`researcher error: ${error.message}`);
    }
    if (!proposal || proposal.trim() === before.trim()) {
      log('no usable patch; skipping');
      await appendFile(
        RESULTS,
        `${i}\t${target}\tskip\t${best.passes}\t${best.totalTurns}\t${best.totalWallMs ?? 0}\t${(best.totalCostUsd ?? 0).toFixed(6)}\t${best.cacheHitRate ?? 0}\tno_proposal\n`,
      );
      continue;
    }
    await writeFile(join(HARNESS_ROOT, target), proposal);
    const buildOk = await tryBuildAndTest();
    if (!buildOk) {
      await sh(`git checkout -- ${target}`);
      await tryBuildAndTest();
      await appendFile(
        RESULTS,
        `${i}\t${target}\tfail\t${best.passes}\t${best.totalTurns}\t${best.totalWallMs ?? 0}\t${(best.totalCostUsd ?? 0).toFixed(6)}\t${best.cacheHitRate ?? 0}\trevert_build\n`,
      );
      continue;
    }
    let candidate;
    try {
      candidate = await runEval();
    } catch (error) {
      log(`eval error: ${error.message}`);
      await sh(`git checkout -- ${target}`);
      await tryBuildAndTest();
      await appendFile(RESULTS, `${i}\t${target}\tok\t?\t?\t?\t?\t?\trevert_eval_error\n`);
      continue;
    }
    if (better(candidate, best)) {
      await sh(
        `git add ${target} && git commit -m "autoresearch(${target}): passes=${candidate.passes} cost=$${(candidate.totalCostUsd ?? 0).toFixed(5)} turns=${candidate.totalTurns}"`,
      );
      best = candidate;
      log(`ACCEPT: ${summarizeDiagnostics(candidate).split('\n')[0]}`);
      await appendFile(
        RESULTS,
        `${i}\t${target}\tok\t${candidate.passes}\t${candidate.totalTurns}\t${candidate.totalWallMs ?? 0}\t${(candidate.totalCostUsd ?? 0).toFixed(6)}\t${candidate.cacheHitRate ?? 0}\taccept\n`,
      );
    } else {
      await sh(`git checkout -- ${target}`);
      await tryBuildAndTest();
      log(`REVERT: ${summarizeDiagnostics(candidate).split('\n')[0]}`);
      await appendFile(
        RESULTS,
        `${i}\t${target}\tok\t${candidate.passes}\t${candidate.totalTurns}\t${candidate.totalWallMs ?? 0}\t${(candidate.totalCostUsd ?? 0).toFixed(6)}\t${candidate.cacheHitRate ?? 0}\trevert\n`,
      );
    }
  }
  log(`done. final: ${summarizeDiagnostics(best).split('\n')[0]}`);
}

main().catch(error => { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exit(1); });
