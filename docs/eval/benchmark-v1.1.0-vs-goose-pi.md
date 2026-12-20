# Grantbound v1.1.0 vs. v1.0.0 vs. Pi 1.10.0 vs. Goose 1.64.0 — Head-to-Head Benchmark

**Date:** December 20, 2026  
**Model:** `gemini-3.6-flash` (Google AI Studio OpenAI-compatible endpoint; $0.75/1M input, $0.075/1M cached input, $3.75/1M output including thinking tokens)  
**Methodology:** Fresh temporary `HOME` and fresh workspace per run with zero pre-existing skills, memory, or sessions. All tokens, thinking tokens, KV cache hits, latency, and USD cost are measured externally by the same local metering proxy. Pi `1.10.0` and Goose `1.64.0` baselines are carried forward verbatim from the identical proxy setup in [`benchmark-v1.0.0-vs-goose-pi.md`](benchmark-v1.0.0-vs-goose-pi.md).

---

## 1. Overall Matched Comparison (24 Tasks: `hard` 8 + `repo` 6 + `HumanEval` 10)

| Harness | Resolve Rate | Total Wall Time | Avg Wall | LLM Calls | Total Cost | Cost / Pass | vs. Grantbound `v1.1.0` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **Grantbound `v1.1.0`** | **24/24 (100%)** | **701.7s** | **29.2s** | **160** | **$0.8649** | **$0.0360** | Baseline (`#1` speed, `#1` cost, `#1` calls) |
| **Grantbound `v1.0.0`** | 24/24 (100%) | 849.8s | 35.4s | 194 | $0.9649 | $0.0402 | `v1.1.0` is **17.4% faster, 10.4% cheaper, 17.5% fewer calls** |
| **Pi `1.10.0`** | 24/24 (100%) | 1,001.2s | 41.7s | 224 | $1.0940 | $0.0456 | `v1.1.0` is **29.9% faster, 20.9% cheaper, 28.6% fewer calls** |
| **Goose `1.64.0`** | 24/24 (100%) | 1,059.1s | 44.1s | 220 | $1.2397 | $0.0517 | `v1.1.0` is **33.7% faster, 30.2% cheaper, 27.3% fewer calls** |

*(Note: `v1.1.0` also passed 6 additional `HumanEval` tasks `10..15` for **30/30 (100%)** overall; `MultiPL-E TS` was not re-run on `v1.1.0` to stay inside a $10.00 cumulative evaluation budget. Full 34-task / 102-run results including `MultiPL-E TS` remain archived in [`benchmark-v1.0.0-vs-goose-pi.md`](benchmark-v1.0.0-vs-goose-pi.md).)*

---

## 2. Multi-File & Agentic Engineering (`hard` + `repo`, 14 Tasks)

| Harness | Resolve Rate | Total Wall Time | Avg Wall | LLM Calls | Total Cost | Cost / Pass |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Grantbound `v1.1.0`** | **14/14 (100%)** | **609.1s** | **43.5s** | **103** | **$0.7068** | **$0.0505** |
| **Grantbound `v1.0.0`** | 14/14 (100%) | 656.4s | 46.9s | 131 | $0.8118 | $0.0580 |
| **Pi `1.10.0`** | 14/14 (100%) | 857.1s *(+41%)* | 61.2s | 173 | $0.9823 *(+39%)* | $0.0702 |
| **Goose `1.64.0`** | 14/14 (100%) | 909.4s *(+49%)* | 65.0s | 158 | $1.0239 *(+45%)* | $0.0731 |

### Per-Suite Summary

| Suite | Grantbound `v1.1.0` | Grantbound `v1.0.0` | Pi `1.10.0` | Goose `1.64.0` |
| :--- | :--- | :--- | :--- | :--- |
| **`hard` (8 tasks)** | **8/8 · 91.8s · 50c · $0.1295** | 8/8 · 133.2s · 60c · $0.1496 | 8/8 · 164.8s · 77c · $0.1721 | 8/8 · 192.2s · 65c · $0.2188 |
| **`repo` (6 tasks)** | **6/6 · 517.3s · 53c · $0.5773** | 6/6 · 523.2s · 71c · $0.6621 | 6/6 · 692.3s · 96c · $0.8101 | 6/6 · 717.2s · 93c · $0.8051 |
| **`HumanEval` (10 matched)** | **10/10 · 92.6s** · 57c · $0.1581 | 10/10 · 193.4s · 63c · $0.1532 | 10/10 · 144.1s · **51c · $0.1118** | 10/10 · 149.7s · 62c · $0.2158 |

### Per-Task `repo` Results (`v1.1.0` vs. `v1.0.0`)

| Task | Grantbound `v1.1.0` | Grantbound `v1.0.0` | Pi `1.10.0` | Goose `1.64.0` |
| :--- | :--- | :--- | :--- | :--- |
| `repo_csv_rfc4180_parser` | PASS · 66.0s · 8c · $0.0746 | PASS · 45.2s · **7c** · $0.0683 | PASS · **43.8s** · 11c · **$0.0610** | PASS · 119.1s · 14c · $0.1214 |
| `repo_semver_resolver` | PASS · 112.7s · **8c** · **$0.1375** | PASS · **94.5s** · 10c · $0.1415 | PASS · 150.8s · 12c · $0.1844 | PASS · 120.2s · 11c · $0.1588 |
| `repo_multifile_rate_limiter_bug` | PASS · 123.1s · **12c** · **$0.1136** | PASS · **114.5s** · 22c · $0.1601 | PASS · 165.8s · 29c · $0.2092 | PASS · 130.0s · 18c · $0.1453 |
| `repo_async_pool_concurrency` | PASS · 61.3s · **9c** · $0.0655 | PASS · **41.4s** · 11c · **$0.0533** | PASS · 93.6s · 12c · $0.0955 | PASS · 55.9s · 13c · $0.0666 |
| `repo_template_engine_refactor` | PASS · **88.7s** · **7c** · **$0.1057** | PASS · 122.0s · 11c · $0.1326 | PASS · 120.4s · 18c · $0.1533 | PASS · 159.4s · 19c · $0.1637 |
| `repo_ini_config_roundtrip` | PASS · **65.5s** · **9c** · **$0.0804** | PASS · 105.5s · 10c · $0.1063 | PASS · 117.8s · 14c · $0.1066 | PASS · 132.6s · 18c · $0.1494 |

---

## 3. Parallel Multi-Service Workload (`MicroMesh`: 4 Independent Microservices)

Diagnose and fix production bugs across 4 independent services (`auth`, `billing`, `rate-limit`, `webhook`), pass all test suites, and write a root `AUDIT_REPORT.md` (6/6 verification checks):

| Harness | Checks | Wall Time | Prompt Tokens | Total Cost | Architecture / Governance |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **Grantbound `v1.1.0`** | **6/6** | **101.95s** | **473.5k** | $0.2965 | 4 parallel scoped subagents, 95 hash-chained receipts, 9 checkpoints, `0` proxy replays |
| **Goose `1.64.0`** | 6/6 | 136.38s *(+34%)* | 855.7k | **$0.1847** | Single sequential thread (high KV cache reuse on long context), `0` proxy replays |
| **Pi `1.10.0`** | 6/6 | 182.55s *(+79%)* | 1,528.1k | $0.2990 | Single thread, `666` proxy thought-signature replays required |

---

## 4. Strengths & Honest Trade-offs

### Where Grantbound `v1.1.0` Excels
1. **Multi-file & agentic engineering efficiency:** Across the 14 `hard` + `repo` tasks, `v1.1.0` finishes **29% faster, 28% cheaper, and in 41% fewer LLM calls than Pi**, and **33% faster, 31% cheaper, and in 35% fewer calls than Goose** — even with full `@grantbound/core` deny-by-default authorization, `.harness/` read+write isolation, and SQLite audit receipts active on every tool call.
2. **Parallel sub-agent wall-clock speed:** On multi-service monorepos (`MicroMesh`), Grantbound's 1-wave parallel sub-agents cut wall time by **44% vs. Pi** and **25% vs. Goose** while reducing prompt tokens by **69% vs. Pi** and **45% vs. Goose**, with each sub-agent holding narrowed, auto-revoking grants.
3. **Verifiable governance, isolation, and safe rollback:** Every edit saves a content-hashed, Git-branch-aware checkpoint in `.harness/grantbound.db` (preventing out-of-order clobbering or cross-branch overwrites), `.harness/` is masked from shell reads and writes (`bwrap` read-only tmpfs + Seatbelt read/write deny + command guard), and agents inspect history only through the actor-scoped `harness.audit.query` capability.
4. **Native Gemini tool replay:** Zero proxy thought-signature workarounds required (`0` vs. Pi's `1,653` on the 34-task suite and `666` on `MicroMesh`).

### Current Weaknesses & Trade-offs
1. **Tiny single-file algorithmic puzzles (`HumanEval` / `MultiPL-E`):** On small 1-file Python (`HumanEval`) and TypeScript (`MultiPL-E`) exercises, **Pi is cheaper per pass** ($0.1118 vs. Grantbound's $0.1581 on 10-task `HumanEval`, and $0.1947 vs. $0.2957 on `v1.0.0` `MultiPL-E`) because Pi exposes a minimal 4-tool surface with shorter framing. Grantbound `v1.1.0` closed the wall-time gap on `HumanEval` (92.6s vs. Pi's 144.1s), but for trivial single-file scripts where security, undo, and audit trails are unnecessary, a minimal harness uses slightly fewer tokens.
2. **Parallel sub-agents trade API cost for wall-clock speed:** On `MicroMesh`, spawning 4 parallel sub-agents cut wall time by 25% vs. Goose, **but cost more than Goose's single sequential thread** ($0.2965 vs. $0.1847, matching Pi's $0.2990) because each parallel worker pays for its own uncached system prompt and thinking tokens. Parallelism is best reserved for genuinely independent modules where wall time and per-service permission scoping matter.
3. **Shell commands (`workspace.bash`) are irreversible:** File writes/edits support single-receipt and atomic LIFO session rollback, but arbitrary shell side effects (`rm`, `git`, package installs, external calls) cannot be automatically reversed by file checkpoints. For full rollback across shell commands too, run inside a dedicated `git worktree`.
4. **Node 22 startup overhead vs. native Rust:** Grantbound's bundled Node 22 SEA binary adds ~0.8s of local process startup per invocation compared to Goose's ~0.2s native Rust binary (negligible on 30–90s coding tasks, noticeable on sub-second micro-tasks).
5. **Single-model benchmark coverage so far:** All head-to-head runs to date used `gemini-3.6-flash`, and `v1.1.0` re-verified 24 of the 34 tasks (`hard` + `repo` + `HumanEval`) plus `MicroMesh` under a $10 total test cap. Broader multi-model evaluation (Anthropic, OpenAI, and open-weight models via Harbor / Hugging Face Harness Leaderboard) is planned next.
