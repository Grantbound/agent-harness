# Longitudinal Growing-Workspace Benchmark: Grantbound (`92abcbf`) vs. Pi `0.73.1` vs. Goose `1.64.0`

**Date:** December 21–22, 2026  
**Model:** `gemini-3.6-flash` (Google AI Studio OpenAI-compatible endpoint; $0.75/1M uncached input, $0.075/1M cached input, $3.75/1M output including thinking tokens)  
**Scope:** 9 sequential workspace-growth tasks (`T0`–`T8`, growing from `0 → 55` files across `packages/*`, `services/*`, `skills/`, and `docs/`) × 3 harnesses = **27 externally metered runs**, including 3 structurally matched calibration probes at **Early (`T1`)**, **Mid (`T5`)**, and **Late (`T8`)** workspace sizes to measure how efficiency changes as a project space grows.  
**Isolation & Fairness:** Each harness started in its own empty workspace and fresh `HOME`, received identical harness-agnostic prompts, and had execution order rotated per task (`GB→Pi→Goose`, `Pi→Goose→GB`, `Goose→GB→Pi`) to neutralize API latency drift. All tokens, thinking tokens, KV cache hits, latency, and USD cost were measured externally by the same local metering proxy.

*(Note: Pi `0.73.1`'s `openai-completions` client omits Gemini's `extra_content.google.thought_signature` on tool-call replay; the metering proxy transparently captured and replayed signatures (`1,974` replays across 9 tasks vs. `0` for Grantbound and Goose) so Pi could complete every task.)*

---

## 1. Matched Calibration Probes (`T1 Early` → `T5 Mid` → `T8 Late`)

Three equal-complexity, self-contained module + `node:test` calibration tasks (`LruTtlCache`, `HybridRateLimiter`, `CircuitBreaker`) inserted as the workspace grew `10×` (`5 → 30 → 53` files):

| Harness (Combined Probes `T1` + `T5` + `T8`) | Pass | Total Wall | Total Calls | Total Prompt Tokens | KV Cache % | Total Cost | Cost / Probe | Drift (`T1 → T8` Cost) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Grantbound `v1.1.3` (`92abcbf`)** | **3/3** | **190.32s** | **30** | **326,092** | `60.8%` | **$0.2420** | **$0.0807** | `+34.1%` ($0.0616 → $0.0826) |
| **Goose `1.64.0`** | **3/3** | 215.83s *(+13%)* | 37 *(+23%)* | 552,178 *(+69%)* | **68.0%** | $0.3173 *(+31%)* | $0.1058 | `+31.6%` ($0.0743 → $0.0978*) |
| **Pi `0.73.1`** | **3/3** | 250.59s *(+32%)* | 33 *(+10%)* | 451,106 *(+38%)* | `63.4%` | $0.3472 *(+43%)* | $0.1157 | `+42.4%` ($0.0838 → $0.1193) |

*\*Goose ran `T8` on `43` files (vs. Grantbound `53` / Pi `52`) because Goose timed out at 360s during `T6`.*

### Per-Probe Breakdown

| Calibration Probe | Grantbound (`92abcbf`) | Pi `0.73.1` | Goose `1.64.0` |
| :--- | :--- | :--- | :--- |
| **`T1-probe1-early`** (`5→7` files) | **51.35s · 9c · 70.2k tok · $0.0616** | 79.83s · 9c · 102.5k tok · $0.0838 | 61.21s · 10c · 104.9k tok · $0.0743 |
| **`T5-probe2-mid`** (`30→32` files) | **80.62s · 9c · 113.5k tok · $0.0977** | 82.91s · 12c · 170.7k tok · $0.1440 | 99.88s · 15c · 297.0k tok · $0.1453 |
| **`T8-probe3-late`** (`53→55` files) | 58.35s · **12c · 142.3k tok · $0.0826** | 87.85s · 12c · 178.0k tok · $0.1193 | **54.74s*** · 12c · 150.4k tok · $0.0978 |

**Key finding:** On matched single-module work across a growing workspace, Grantbound (`92abcbf`) finished **#1 on speed (-24% vs. Pi, -12% vs. Goose), #1 on calls, #1 on prompt tokens (-28% vs. Pi, -41% vs. Goose), and #1 on cost (-30% vs. Pi, -24% vs. Goose)** — winning #1 cost and #1 prompt tokens on all three probes.

---

## 2. Full 9-Task Longitudinal Totals (`T0`–`T8`, `0 → 55` Files)

| Harness (All 9 Tasks) | Resolve Rate | Final Suite Tests (Pass) | Total Wall | LLM Calls (Subagent) | Prompt Tokens | KV Cache % | Output Tokens | Total Cost | Proxy Sig Replays | State Footprint |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **Grantbound (`92abcbf`)** | **9/9 (100%)** | **178 / 178** (`55` files) | 831.2s | 230 (`118` sub) | 3.13M | 67.9% | 245.9k | $1.8343 | **0** | `2.9 MB` SQLite (`351` receipts, `0` broken links, `68` checkpoints, `2` saved subagents) |
| **Pi `0.73.1`** | **9/9 (100%)** | 105 / 105 (`54` files) | **797.6s** | **176** (`0` sub) | **3.10M** | **78.1%** | **148.5k** | **$1.2487** | 1,974 | `784 KB` `.pi/` JSONL |
| **Goose `1.64.0`** | 8/9 (88.9%) | 149 / 149 (`45` files) | 1,158.9s | 212 (`0` sub) | 4.15M | 75.5% | 224.8k | $1.8398 | **0** | `13 MB` `.local/share/goose` |

### Complete Per-Task Comparison

| Task | Grantbound (`92abcbf`) | Pi `0.73.1` | Goose `1.64.0` |
| :--- | :--- | :--- | :--- |
| **`T0-bootstrap`** (`0→5`) | **PASS · 25.7s · 5c · $0.0318** | PASS · 37.6s · 10c · $0.0584 | PASS · 36.1s · 9c · $0.0600 |
| **`T1-probe1-early`** (`5→7`) | **PASS · 51.4s · 9c · $0.0616** | PASS · 79.8s · 9c · $0.0838 | PASS · 61.2s · 10c · $0.0743 |
| **`T2-domains-memory-subagents`** (`7→14`) | **PASS · 72.3s · 16c · $0.1088** | PASS · 86.9s · 23c · $0.1310 | PASS · 87.3s · 19c · $0.1454 |
| **`T3-parallel-services`** (`14→23`) | PASS · 111.5s · 42c (33 sub) · $0.2598 | **PASS · 85.8s · 23c · $0.1329** | PASS · 247.0s · 47c · $0.3982 |
| **`T4-skills-nested-audit`** (`23→30`) | PASS · 142.9s · 25c (4 sub) · $0.1803 | PASS · 104.2s · 22c · $0.1590 | **PASS · 92.3s · 24c · $0.1605** |
| **`T5-probe2-mid`** (`30→32`) | **PASS · 80.6s · 9c · $0.0977** | PASS · 82.9s · 12c · $0.1440 | PASS · 99.9s · 15c · $0.1453 |
| **`T6-heavy-parallel-expansion`** (`32→49`) | PASS · 205.1s · 67c (55 sub) · $0.7590 | **PASS · 138.2s · 33c · $0.2408** | **FAIL (360s timeout)** · 41c · $0.5227 |
| **`T7-cross-cutting-refactor`** (`49→53`) | **PASS · 83.4s** · 45c (26 sub) · $0.2527 | PASS · 94.2s · 32c · $0.1796 | PASS · 120.3s · 35c · $0.2357 |
| **`T8-probe3-late`** (`53→55`) | PASS · 58.4s · **12c · $0.0826** | PASS · 87.9s · 12c · $0.1193 | **PASS · 54.7s*** · 12c · $0.0978 |

---

## 3. Wave 1 Optimization Impact (`efd49a9` → `92abcbf`)

Before the head-to-head run, a clean-install baseline of `efd49a9` exposed 8 longitudinal efficiency issues (multi-turn TUI KV-cache invalidation, unprompted memory/progress writes, prefix-sliced `progress`, permanently persisted inline subagents, uncompacted passing TAP test output, small-file observation masking, npm 12 git-dep docs, and concurrent SQLite `gb_receipts.seq` race). Commit `92abcbf` (plus `@grantbound/core` `648b2c2`) produced the following full-series gains:

| Grantbound Longitudinal Metric | Pre-Fix (`efd49a9`) | Post-Wave-1 (`92abcbf`) | Improvement |
| :--- | :---: | :---: | :---: |
| **Full 9-Task Total Cost (`T0`–`T8`)** | $3.25 | **$1.83** | **-43.6%** |
| **Full 9-Task Wall Time (`T0`–`T8`)** | 1,157.4s | **831.2s** | **-28.2%** |
| **Persisted `.harness/agents/` Subagents at `T8`** | 13 | **2** (`pkg-builder`, `qa-auditor`) | **-84.6%** |
| **`T8` System Prompt Chars / Turn-1 Prompt Tokens** | 12,290 chars / 5,743 tok | **8,543 chars / 4,374 tok** | **-30.5% / -23.8%** |
| **`T5-probe2-mid` Wall / Prompt Tok / Cost** | 113.6s / 430.4k / $0.1588 | **80.6s / 113.5k / $0.0977** | **-29% / -74% / -39%** |
| **`T6-heavy-parallel-expansion` Wall / Cost** | 395.0s / $1.7850 | **205.1s / $0.7590** | **-48% / -58%** |
| **`T7-cross-cutting-refactor` Wall / Cost** | 128.2s / $0.3655 | **83.4s / $0.2527** | **-35% / -31%** |
| **SQLite DB Size & Receipt Integrity** | 6.38 MB | **2.9 MB (`351` receipts, `0` broken links)** | **-55% DB** |

---

## 4. Identified Bottlenecks Driving Wave 2 Optimizations

Granular metering of the tasks where Grantbound (`92abcbf`) did **not** finish #1 explains exactly where the remaining efficiency gap lives:

| Task | Harness | Calls (Sub) | Tools / Call | Input Cost | Output Cost (Think + Comp) | Peak Prompt |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **`T3-parallel-services`** | Grantbound | 42 (33) | `1.02` | $0.1304 | $0.1294 (`18.9k` think + `15.6k` comp) | `17,587` |
| **`T3-parallel-services`** | Pi | 23 (0) | `0.96` | $0.0755 | $0.0574 (`5.0k` think + `10.3k` comp) | `28,268` |
| **`T4-skills-nested-audit`** | Grantbound | 25 (4) | `1.28` | $0.0918 | $0.0884 (`15.0k` think + `8.6k` comp) | `28,170` |
| **`T4-skills-nested-audit`** | Goose | 24 (0) | `0.92` | $0.1037 | $0.0568 (`9.1k` think + `6.1k` comp) | `41,755` |
| **`T6-heavy-parallel-expansion`** | Grantbound | 67 (55) | `0.99` | $0.3276 | **$0.4314** (`72.5k` think + `42.5k` comp) | `39,047` |
| **`T6-heavy-parallel-expansion`** | Pi | 33 (0) | `0.97` | $0.1392 | **$0.1016** (`11.3k` think + `15.8k` comp) | `45,052` |
| **`T8-probe3-late`** | Grantbound | 12 (0) | `0.92` | **$0.0437** | **$0.0390** (`6.6k` think + `3.8k` comp) | **18,741** |
| **`T8-probe3-late`** | Pi | 12 (0) | `0.92` | $0.0547 | $0.0646 (`13.5k` think + `3.7k` comp) | `32,431` |

### Root Causes Targeted in Wave 2
1. **Unbatched Subagent File Writes & Uncapped Subagent Thinking (`T3`, `T6`):** `T3` + `T6` accounted for **+$0.645** (more than 100% of Pi's $0.586 total-cost lead). Subagents averaged `~1.0` tool call/turn (writing 1 file per turn) and burned **6.4× more thinking tokens** on `T6` than Pi (`72.5k` vs. `11.3k`).
2. **Synchronous Parent-Subagent Blocking (`T4`):** Running a single read-only `qa-auditor` subagent blocked the parent turn instead of executing concurrently with disjoint parent file writes.
3. **Eager TUI/Server Imports in `src/bin.ts` (`~583 ms` Cold Startup):** `src/bin.ts` statically imported `@grantbound/harness-server` and `@grantbound/harness-tui` (React + Ink + Yoga) on every headless `grantbound run`/`tools` invocation.
4. **Prompt Prefix Ordering & Always-On Auxiliary Tools (`T8` `4,374` Turn-1 Tokens):** Dynamic workspace metadata (`## Workspace`, `## AGENTS.md`) preceded static rules in `buildSystemPrompt`, and `harness.artifact.read` / `harness.subagent.create` stayed projected on routine tasks that never needed them.
5. **Redundant Unchanged-File Re-Reads & Single-Hunk Edits:** Agents occasionally re-read tiny unchanged files already in context (`packages/core/src/index.mjs`) and issued multiple sequential `workspace.edit` turns for multi-hunk refactors.
