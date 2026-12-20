# Grantbound v1.0.0 vs. Goose 1.64.0 vs. Pi 1.10.0 — Head-to-Head Benchmark

**Date:** December 19, 2026  
**Model:** `gemini-3.6-flash` (Google AI Studio OpenAI-compatible endpoint; $0.75/1M input, $0.075/1M cached input, $3.75/1M output including thinking tokens)  
**Scope:** 34 tasks across 4 suites × 3 harnesses = **102 apples-to-apples runs**  
**Isolation:** Every run executes in a fresh temporary `HOME` and fresh workspace with zero pre-existing skills, memory, or sessions. Harness order is rotated per task to neutralize API latency drift. All tokens, thinking tokens, KV cache hits, latency, and USD cost are measured externally by the same local metering proxy.

---

## Overall Summary (All 34 Tasks / 102 Runs)

| Harness | Resolve Rate | Total Wall Time | Avg Wall | LLM Calls | KV Cache Hit | Total Cost | Cost / Pass | Native Gemini Tool Replay |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Grantbound `v1.0.0`** | **34/34 (100%)** | **1,142.6s** | **33.60s** | **285** | 48.2% | **$1.2619** | **$0.0371** | **Yes** (`0` replays needed) |
| **Pi `1.10.0`** | 34/34 (100%) | 1,181.2s | 34.74s | 293 | **52.8%** | $1.2887 | $0.0379 | **No** (1,653 proxy replays required) |
| **Goose `1.64.0`** | 34/34 (100%) | 1,280.2s | 37.65s | 302 | 47.3% | $1.5727 | $0.0463 | **Yes** (`0` replays needed) |

> **Key takeaway:** Even with full `@grantbound/core` deny-by-default capability governance, workspace path jailing, secret scrubbing, and durable SQLite audit receipts active on every tool call, **Grantbound `v1.0.0` finishes #1 overall on speed, #1 on cost, and #1 on LLM call efficiency** — **20% cheaper and 11% faster than Goose**, and both faster and cheaper than Pi while working 100% natively on Gemini without proxy workarounds.

---

## Multi-File & Agentic Engineering Workloads (`hard` + `repo`, 14 Tasks)

Where agent harnesses genuinely separate (multi-file refactors, distractor-resistant edits, debugging, and RFC/spec implementations):

| Harness | Resolve Rate | Total Wall Time | Avg Wall | LLM Calls | KV Cache Hit | Total Cost | Cost / Pass |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Grantbound `v1.0.0`** | **14/14 (100%)** | **656.4s** | **46.89s** | **131** | **64.2%** | **$0.8118** | **$0.0580** |
| **Pi `1.10.0`** | 14/14 (100%) | 857.1s (+31%) | 61.22s | 173 | 62.6% | $0.9823 (+21%) | $0.0702 |
| **Goose `1.64.0`** | 14/14 (100%) | 909.4s (+39%) | 64.96s | 158 | 62.5% | $1.0239 (+26%) | $0.0731 |

---

## Per-Suite Breakdown

### 1. `hard` — Tight Agentic Editing & Refactoring (8 Tasks)

| Harness | Resolve | Total Wall | Avg Wall | Local Overhead | Calls | Total Cost | Cost / Pass |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Grantbound `v1.0.0`** | **8/8 (100%)** | **133.2s** | **16.66s** | 0.80s | **60** | **$0.1496** | **$0.0187** |
| **Pi `1.10.0`** | 8/8 (100%) | 164.8s | 20.60s | 0.87s | 77 | $0.1721 | $0.0215 |
| **Goose `1.64.0`** | 8/8 (100%) | 192.2s | 24.02s | **0.22s** | 65 | $0.2188 | $0.0274 |

### 2. `repo` — Multi-File Software Engineering & Hidden-Test Verification (6 Tasks)

| Harness | Resolve | Total Wall | Avg Wall | Calls | KV Cache Hit | Total Cost | Cost / Pass |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Grantbound `v1.0.0`** | **6/6 (100%)** | **523.2s** | **87.19s** | **71** | 72.9% | **$0.6621** | **$0.1104** |
| **Goose `1.64.0`** | 6/6 (100%) | 717.2s | 119.54s | 93 | **73.2%** | $0.8051 | $0.1342 |
| **Pi `1.10.0`** | 6/6 (100%) | 692.3s | 115.38s | 96 | 71.6% | $0.8101 | $0.1350 |

| Task | Grantbound `v1.0.0` | Goose `1.64.0` | Pi `1.10.0` |
| --- | --- | --- | --- |
| `repo_csv_rfc4180_parser` | PASS · 45.2s · 7c · $0.0683 | PASS · 119.1s · 14c · $0.1214 | PASS · **43.8s** · 11c · **$0.0610** |
| `repo_semver_resolver` | PASS · **94.5s** · **10c** · **$0.1415** | PASS · 120.2s · 11c · $0.1588 | PASS · 150.8s · 12c · $0.1844 |
| `repo_multifile_rate_limiter_bug` | PASS · **114.5s** · 22c · $0.1601 | PASS · 130.0s · **18c** · **$0.1453** | PASS · 165.8s · 29c · $0.2092 |
| `repo_async_pool_concurrency` | PASS · **41.4s** · **11c** · **$0.0533** | PASS · 55.9s · 13c · $0.0666 | PASS · 93.6s · 12c · $0.0955 |
| `repo_ini_config_roundtrip` | PASS · **105.5s** · **10c** · **$0.1063** | PASS · 132.6s · 18c · $0.1494 | PASS · 117.8s · 14c · $0.1066 |
| `repo_template_engine_refactor` | PASS · 122.0s · **11c** · **$0.1326** | PASS · 159.4s · 19c · $0.1637 | PASS · **120.4s** · 18c · $0.1533 |

### 3. `humaneval` (10 Python Tasks) & `multiplts` (10 TypeScript Tasks)

| Suite | Grantbound `v1.0.0` | Goose `1.64.0` | Pi `1.10.0` |
| --- | --- | --- | --- |
| **HumanEval (Python, 10)** | 10/10 · 193.4s · 63c · $0.1532 | 10/10 · 149.7s · 62c · $0.2158 | 10/10 · **144.1s** · **51c** · **$0.1118** |
| **MultiPL-E (TS, 10)** | 10/10 · 292.8s · 91c · $0.2970 | 10/10 · 221.1s · 82c · $0.3330 | 10/10 · **180.0s** · **69c** · **$0.1947** |

*(On single-file synthesis, Grantbound beats Goose by 20% on cost; Pi uses fewer calls because its 4-tool prompt skips verification commands more frequently, whereas Grantbound verifies changes before stopping.)*

---

## v0.3.6 Baseline → v1.0.0 Optimization Impact (`hard` Suite)

| Grantbound Build (`hard`, 8 tasks) | Resolve | Total Wall | Input Tokens (avg/call) | Total Cost | Cost / Pass |
| --- | :---: | :---: | :---: | :---: | :---: |
| `v0.3.6` baseline (16 tools, eager observation masking, double-spawn CLI) | 5/8 (62.5%) | 106.4s *(3 capped early)* | 256.7k (3,949/call) | $0.2071 | $0.0414 |
| **`v1.0.0`** (8 headless tools, append-only KV cache fast path, native `thought_signature`/`reasoning_content` + parallel SSE fix, single-process CLI) | **8/8 (100%)** | **133.2s** | **158.2k (2,637/call, -33%)** | **$0.1496** | **$0.0187 (-55%)** |
