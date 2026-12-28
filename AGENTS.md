# AGENTS.md — Grantbound Agent Harness & Studio

You are a coding agent. Prefer small, tested changes. Use tools instead of guessing file contents.

Read [`PSP.md`](PSP.md), [`docs/system-context.md`](docs/system-context.md), and [`docs/code-map.md`](docs/code-map.md) before modifying engine tools, policies, server routes, TUI/GUI surfaces, or packaging. Keep this file concise (~80 lines).

## Core Engineering Invariants

1. **Tools are Grantbound capabilities. Do not invent extra permissions.** Every file read/write/edit, shell/PTY command, memory entry, MCP call, secret handle, and subagent delegation must run through `@grantbound/core` (`denyByDefault()`).
2. **Approval modes compile strictly to policies below Priority-50.** Never add hard-coded `if (mode === 'turbo')` bypasses around Priority-50 external-input guardrails; lock Priority-50 guardrails against delete/overwrite.
3. **Strict `.harness/` and secret isolation.** Shell and PTY tools must never read or mutate `.harness/` or `.harness/grantbound.db` (`bwrap` / macOS Seatbelt / shell guard); secrets stay fail-closed with chunk-boundary redaction and ambient env scrubbing.
4. **Cross-restart safety & KV-cache preservation.** File checkpoints must remain freshness-checked and Git-branch-safe; keep conversation compaction append-only to preserve provider KV caches.

## Repository Map

- `packages/engine/` — Core agent loop, Grantbound policy compilation, workspace/shell/PTY tools, subagent delegation, MCP client, secret vault, and SQLite state (`.harness/grantbound.db`).
- `packages/server/` — Local HTTP/SSE headless server, Studio APIs, exact-port Host/Origin + CSP guards, and session/undo controller.
- `packages/tui/` — Interactive Ink terminal UI and sanitized approval previews.
- `packages/gui/` — React + Vite Studio Web UI / PWA.
- `packages/desktop/` — Native macOS/Windows/Linux Studio desktop wrapper and packaging scripts.
- `src/` — Root CLI entrypoint (`grantbound` / `gb` / `harness`).
- `packaging/` & `scripts/` — Standalone Node 22 SEA builds, CLI bundling, Homebrew formulas, and Harness Leaderboard manifest.
- `docs/system-context.md`, `docs/code-map.md`, `docs/factory-cockpit.html` — Production profile, deterministic module map, and editorial Factory Brief.
- `.agents/skills/` -> `.agents/jstack/skills/` — Vendored `jstack` Open Agent Skills (git subtree; disjoint from workspace `.harness/skills/` and repo `skills/`).

## Cold-Start Verification Commands

```bash
npm run build:all
npm run check
npm test
node dist/src/bin.js --help

# CLI bundle & doctor smoke check (Linux)
npm run bundle:cli
./dist/bundle/grantbound doctor --json

# jstack subtree & deterministic code-map regeneration
node .agents/jstack/scripts/validate-jstack.mjs
python3 -B .agents/jstack/skills/system-atlas/scripts/gather_facts.py --repo . --mode codemap --out docs/code-map.md
```

## Pointers & Default Workflow (`jstack-mode`)

- `docs/llm-agent-harness-research.md` — Research synthesis.
- `docs/plans/` — Active engineering and benchmark plans.
- `docs/eval/` — Reproducible head-to-head harness benchmarks.
- Start non-trivial tasks via `.agents/skills/jstack-mode/SKILL.md` (`PSP.md` gate -> playbook -> proof before edit -> verification).
- Keep `.agents/jstack/` clean for subtree syncs (`git subtree pull --prefix=.agents/jstack https://github.com/jshearin01/jstack.git main --squash`). Store per-PR review surfaces under `.audit/` and throwaway mockups under `prototypes/` (both gitignored).
- **Human Merge Gate:** Open PRs and confirm CI passes before merging unless explicitly instructed otherwise. Merge subtree PRs with **merge commits**.
