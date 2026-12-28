# System Context & Production Profile — Grantbound Agent Harness & Studio

> Concise operational profile (~65 lines) for coding agents. Pair with auto-generated `docs/code-map.md` and `PSP.md`.

## 1. Current Scale, Stage & Budgets

<!-- PROD-STATS:START -->
| Metric | Current Reality | 6-Month Target |
|---|---|---|
| **Architecture Stage** | Stage 1 (Local-first CLI, TUI, Headless Server, Web/Desktop Studio v1.5.3) | Stage 2 (Broad developer adoption + Harness Leaderboard) |
| **Active Users (DAU / MAU)** | Local developer workstations & CI/eval runners (zero central multi-tenant cloud) | Multi-OS developer installs (macOS/Linux/Windows) |
| **Traffic (Avg / Peak RPS)** | Single-developer localhost HTTP/SSE + parallel read-only tools & up to ~4-8 concurrent subagents | Sub-second local tool dispatch + parallel subagents |
| **Primary Data Size** | Per-workspace `.harness/grantbound.db` SQLite (sessions, `gb_receipts`, `harness_checkpoints`) + `~/.config/grantbound/` (`0600`) | Thousands of receipts/checkpoints per repo |
| **Latency Budget (p50 / p95 / p99)** | CLI SEA startup ~0.8s; local API <20ms; matched benchmark avg 43.5s/task (`hard`+`repo`) | Reduce SEA cold start; maintain benchmark speed |
| **Availability SLO & Error Budget** | Local-first binary/app (governed by cross-OS Linux + Windows CI & release notarization) | Zero-regression Linux/macOS/Windows CI |
| **Telemetry & Error Providers** | None (zero telemetry; local hash-chained SQLite receipts + optional ATIF-v1.6 exports) | Zero phone-home telemetry |
| **Monthly Infra & AI Budget** | $0 central runtime (BYOM developer API keys or local Ollama/vLLM/Claude/Codex CLIs) | Developer-controlled BYOM spend |
<!-- PROD-STATS:END -->

**Scale Rule for Agents:** Optimize for single-machine local reliability across macOS, Linux, and Windows, fast multi-file tool throughput, append-only KV-cache reuse, and strict `.harness/` SQLite concurrency safety (`BEGIN IMMEDIATE` across parallel subagents).

## 2. Local Runtime & Distribution Topology

| Surface / Package | Runtime & Packaging | Concurrency / Isolation Model | State / External Connections |
|---|---|---|---|
| CLI & Ink TUI (`src/`, `packages/tui`) | Node.js >= 22.5 or standalone Node 22 SEA binary (`grantbound` / `gb`) | Single process + parallel read-only tools + scoped child subagents | `.harness/grantbound.db` (`node:sqlite`), `~/.config/grantbound/` AES-256-GCM vault |
| Headless Server & Studio GUI (`packages/server`, `packages/gui`) | Local Node HTTP/SSE server + bundled React/Vite PWA (`127.0.0.1`) | Per-workspace controller with 409 running guards & exact-port Origin/Host CSP | Serves Studio SPA, local MCP clients, optional local voice servers |
| Desktop App (`packages/desktop`) | Apple-notarized macOS `.dmg` + Windows/Linux wrappers | Local native window hosting headless server + Studio GUI | Localhost loopback only |
| Core Engine (`packages/engine`) | Embedded inside CLI/Server (also consumed by `workforce`) | `bwrap` (Linux) / Seatbelt (macOS) / shell guard isolating `.harness/` | Outbound HTTPS to BYOM LLMs & configured MCP servers only |

**Multi-Process / Subagent Concurrency Warning:** Parallel subagents (`harness.subagent.run`) and concurrent Studio tabs share the same `.harness/grantbound.db` SQLite database and workspace files. Never assume exclusive in-memory ownership of checkpoints or receipt sequence numbers; rely on SQLite transactional writes, freshness-checked checkpoints (409 conflict on stale file), and Git-branch validation.

## 3. State Ownership & Non-Negotiable Invariants

- **Grantbound as sole operating model:** All tools and approval modes (`ask`, `allowlist`, `autonomous`, `turbo`) compile into `@grantbound/core` policies below Priority-50 guardrails.
- **`.harness/` & secret isolation:** Shell and PTY tools cannot read or modify `.harness/` or `grantbound.db`; `${secret:NAME}` interpolation is fail-closed with chunk-boundary redaction and 33-pattern env scrubbing.
- **Cross-restart atomic undo:** Every `workspace.write` / `workspace.edit` binds a pre-write checkpoint to `receipt_id` with staleness and branch checks; never silently overwrite newer edits on undo.
- **Cross-OS compatibility:** Normalize paths and realpaths carefully (`ubuntu-latest`, macOS, and `windows-latest`).

## 4. Live Telemetry & Prod Stats Scripts

Not applicable (local-first coding agent and Studio with zero central server or telemetry).

## 5. Pointers for Coding Agents

- **Auto-generated Code Map:** `docs/code-map.md` (regenerate via `python3 -B .agents/jstack/skills/system-atlas/scripts/gather_facts.py --repo . --mode codemap --out docs/code-map.md`)
- **Product Strategy:** `PSP.md`
- **Plans & Benchmarks:** `docs/plans/`, `docs/eval/benchmark-v1.1.0-vs-goose-pi.md`
- **Visual Human Cockpit:** `docs/factory-cockpit.html`
