# Grantbound Agent Harness & Studio — Product Strategy Philosophy (PSP)

> **For Coding Agents, Engineers & APMs**: Read Section 0 (Quick-Ref) first.
> Use this document to filter feature requests, avoid bandaids, shape Studio/CLI craft, and make In/Out decisions without guessing.
>
> **Last Updated**: 2026-12-27 | **Owner**: John Shearin | **Stage**: Stage 1 (v1.5.3 CLI, Ink TUI, Headless Server, Web/Desktop Studio)
> **Epistemic Tags**: `[Validated]` = proven by shipped code/tests/benchmarks | `[Conviction / Bet]` = deliberate strategic bet | `[Hypothesis]` = unproven, test before heavy build | `[Invalidated]` = disproven.

---

## 0. Agent Quick-Reference (Read First)

- **North Star**: Build the fastest, most auditable capability-governed coding agent and multi-surface studio (CLI, Ink TUI, Web/Desktop Studio) with `@grantbound/core` as its sole operating model — proving that deny-by-default permissions, `.harness/` isolation, encrypted secrets, and cross-restart SQLite undo beat ungoverned harnesses on real multi-file engineering. `[Validated]`
- **Top Anti-Goals (Instant `REJECT`)**:
  1. NOT an ungoverned coding loop with hard-coded `if (mode === 'yolo')` bypasses (all approval modes compile purely into declarative `@grantbound/core` policies below Priority-50 guardrails).
  2. NOT a single-vendor model wrapper (must stay model-agnostic across Anthropic, OpenAI/compat, Gemini native `thought_signature`, Ollama/vLLM, and local Claude/Codex CLIs).
  3. NOT scattered loose `.jsonl` session files with unverified audit trails (all sessions, receipts, policies, and file checkpoints persist in one tamper-evident `.harness/grantbound.db`).
- **Top Even-Over Trade-Offs**:
  - **Policy-compiled safety, `.harness/` isolation, and verifiable undo** *even over* **shaving milliseconds via unguarded tool execution**.
  - **Multi-file engineering speed, KV-cache preservation, and parallel scoped subagents** *even over* **optimizing tiny single-file puzzle scores**.
  - **Zero-Node local installability (SEA CLI + notarized macOS Studio)** *even over* **requiring heavy cloud or container prerequisites**.
- **Stop & Escalate If**: Inventing tool permissions outside `@grantbound/core`, allowing shell tools to read/write `.harness/` or `grantbound.db`, disabling Priority-50 external-input escalation in `turbo`/`autonomous`, or breaking append-only KV-cache prefix stability.

---

## 1. North Star & Working Backwards

- **Our Unfair Truth**: Developers shouldn't have to choose between an ungoverned coding agent that feels fast and a locked-down agent that slows them down. Compiling approval modes, allowlists, subagent delegations, and reversible checkpoints directly onto `@grantbound/core` makes the harness both safer and faster on real multi-file repositories. `[Validated]`
- **3-Year Future Narrative**: Engineers install one native binary (`grantbound` / `gb`) or Studio desktop app, connect any frontier or local model, and delegate multi-service changes to parallel least-privilege subagents. Every edit is Git-branch-safe and 1-click undoable across restarts, prompt-injected inputs trigger deterministic approval cards even in `turbo` mode, and any benchmark or enterprise audit can cryptographically verify `.harness/grantbound.db` and ATIF-v1.6 trajectories.
- **The Moment of Magic**: Run a complex multi-file task in `autonomous`/`turbo` mode -> read-only tools execute in parallel, parallel scoped subagents finish independent services with expiring non-redelegable grants, prompt-injected external output triggers an HMAC-bound approval card instead of silently executing shell commands, and one click reverts an entire session atomically if needed. `[Validated]`
- **North Star Outcome Metric**: Multi-file benchmark resolve rate, wall time, and cost per pass (`hard` + `repo` + `MicroMesh`) with 100% hash-chain receipt integrity. | **Counter-Metrics**: Zero `.harness/` sandbox escapes, zero secret leaks across streaming/shell outputs, zero broken undo checkpoints.

---

## 2. Anti-Goals, Anti-Personas & Temptation Traps

- **What We Are NOT**:
  - **NOT a multi-tenant team SaaS platform**: Org-wide RBAC, Slack/Teams bots, and enterprise VPC orchestration belong in `Grantbound/workforce`; `agent-harness` focuses on the developer coding agent, headless server, TUI, and Studio.
  - **NOT an ad-hoc permission-flag spaghetti CLI**: Every tool and mode (`ask`, `allowlist`, `autonomous`, `turbo`) must compile to `@grantbound/core` policies — never add parallel permission `if`-ladders.
  - **NOT a cloud-dependent IDE**: Voice dictation, SQLite state, secret vault (`~/.config/grantbound/`), and local model/CLI providers must work locally with zero telemetry.
- **Anti-Personas**: Users wanting an unrestricted "auto-run anything from untrusted web pages with zero guardrails" script.
- **Temptation Traps**:
  - Letting `turbo` or `autonomous` suppress Priority-50 prompt-injection escalations -> violates core security theorem (v1.5.3 explicitly enforces prompt-injection-only approvals in `turbo`/`autonomous`).
  - Mutating earlier conversation turns during compaction -> destroys Anthropic/OpenAI/Gemini KV-cache hit rates.
  - Exposing raw `${secret:NAME}` values in tool results, shell env, or error traces -> breaks fail-closed capability-scoped secrets.
- **Non-Negotiable Guardrails**: Priority-50 guardrails are locked against delete/overwrite; `.harness/` and `grantbound.db` are blocked from shell reads/writes (`bwrap` / macOS Seatbelt / shell guard); exact-port Host/Origin & CSP protect the local Studio server.

---

## 3. Users, Jobs-to-be-Done & Pains

- **Primary User**: Staff/senior software engineers, AI-native builders, and security-conscious developers using terminal CLIs or desktop coding studios daily on real multi-package repositories. `[Validated]`
- **Current Workarounds**: Running Claude Code, Codex, or Pi in wide-open approval modes with scattered `.jsonl` logs, no cross-restart atomic file undo, ambient shell env secrets, and brittle vendor lock-in. `[Validated]`
- **Jobs-to-be-Done**:
  - *Functional*: Execute fast multi-file coding, parallel subagent work, persistent PTY terminals/REPLs, and MCP workflows with model freedom and reliable undo. `[Validated]`
  - *Emotional*: Move at `turbo` speed without worrying a prompt-injected README or tool output will hijack shell execution or leak API keys. `[Conviction / Bet]`
  - *Social*: Produce verifiable, reproducible engineering runs and ATIF-v1.6 benchmark trajectories. `[Validated]`
- **Switching Forces**: Push: vendor lock-in, unsafe yolo modes, messy rollback | Pull: faster/cheaper multi-file benchmark wins + native Studio + hash-chained SQLite undo | Anxiety: switching muscle memory from existing CLI | Habit: entrenched terminal harness workflows.

---

## 4. Even-Over Trade-Offs & Root-Cause Discipline

| Priority A (Wins) | Even Over Priority B (Sacrificed) | Practical Behavior | Tag |
| :--- | :--- | :--- | :--- |
| **Pure `@grantbound/core` policy compilation** | Quick `if (mode)` bypasses in engine/server | Express `ask`/`allowlist`/`autonomous`/`turbo` and allowlists exclusively as Grantbound policies below Priority-50. | `[Validated]` |
| **Append-only KV-cache stability & parallel read tools** | Clever in-place history rewriting | Keep prompt prefixes stable and batch read-only tools in parallel to win wall time and cost. | `[Validated]` |
| **Cross-restart SQLite integrity & branch-safe undo** | Lightweight ephemeral in-memory state | Persist sessions, receipts, and content-hashed checkpoints in `.harness/grantbound.db` with staleness/branch checks. | `[Validated]` |
| **Honest trade-off reporting & reproducible evals** | Cherry-picked benchmark claims | Publish full matched-task costs, weaknesses (e.g., SEA startup ~0.8s, parallel subagent token overhead), and ATIF exports. | `[Validated]` |

- **Abstraction Laddering Mandate**: Climb `Level 0 (Ask)` -> `Level 1 (Friction)` -> `Level 2 (Core Job)` -> `Level 3 (Systemic Resolution)`.
- **Bandaid Hall of Shame**:
  - Adding an undocumented skip-approval flag for annoying prompts -> fix by refining declarative allowlist scopes or Priority-50 taint precision (`v1.5.3`).
  - Writing ad-hoc regex redactors in one UI component -> enforce streaming chunk-boundary redaction + 33-pattern env scrubbing centrally in `packages/engine`.
  - Ignoring Windows path/canonicalization edge cases -> test both Linux and Windows CI matrices consistently.

---

## 5. Concrete Taste & Interaction Standards

- **"This, Not That" Pairs**:
  - **THIS**: Full, untruncated high-risk execution/browser/schedule approval previews with sanitized terminal output — **NOT THAT**: truncated command previews or raw ANSI/BiDi escape injection in TUI.
  - **THIS**: Warm Dark / Warm Parchment Light Studio with 1-click Undo All and live Policy Catalog — **NOT THAT**: opaque black-box terminal logs with irreversible edits.
  - **THIS**: Persistent PTY terminals & interactive REPLs governed through Grantbound capabilities — **NOT THAT**: unmanaged background shells outside policy/receipt tracking.
- **References**: Emulate Claude Code / Pi's low-friction terminal cadence and Linear's crisp visual craft; avoid ungoverned "YOLO" toggles that disable prompt-injection protection.
- **Quantified Craft Bars**: Multi-file benchmark parity or better vs. `v1.1.0` baseline (24/24 resolve, ~43.5s avg wall on `hard`+`repo`); `npm pack --dry-run` ships minimal root CLI bundle (zero `.agents/` leakage); `./dist/bundle/grantbound doctor --json` passes on Linux CI; `0600` permissions on `~/.config/grantbound/` vault.
- **Key Moment Targets**: First 60s: `grantbound` / Studio launch -> `Test Connection` -> first governed edit with Undo button | Error Recovery: 409 stale-checkpoint warning (never silently clobber newer edits) + atomic LIFO session reverse.
- **UX & Security Smell Tests (Stop-the-Line)**:
  - [ ] Invents a tool capability or permission bypass outside `@grantbound/core`
  - [ ] Truncates high-risk shell/network arguments inside an approval card or TUI prompt
  - [ ] Allows `workspace.bash` or PTY tools to read/mutate `.harness/grantbound.db`
  - [ ] Breaks append-only KV-cache prefix during normal turns

---

## 6. Triage Verdicts & Decision Precedents

Every incoming request receives one verdict:
`REJECT (Anti-Goal)` | `REFRAME (Bandaid -> Root Cause)` | `DEFER (Aligned, Not Now + Trigger)` | `ACCEPT & SHAPE (+ Constraints & Out-of-Scope)` | `NEEDS DISCOVERY (+ Test)`

### Precedent Log (Real Past Calls)

| ID | Ask / Situation | Verdict | Governing Rule / Precedent Takeaway |
| :--- | :--- | :--- | :--- |
| `PDR-001` | `turbo`/`autonomous` mode approval friction vs. prompt-injection safety (`v1.5.3`) | `REFRAME` | Compiled prompt-injection-only approvals via Priority-50 guardrails so trusted edits flow uninterrupted while untrusted inputs still gate. |
| `PDR-002` | Agents need interactive debugging/REPL sessions beyond one-shot `workspace.bash` (`v1.5.2`) | `ACCEPT & SHAPE` | Added persistent PTY terminals & interactive REPLs as governed Grantbound capabilities with terminal sanitization and receipt tracking. |
| `PDR-003` | Parallel subagents increase token cost on small tasks (`v1.1.0` MicroMesh eval) | `ACCEPT & SHAPE` | Kept parallel least-privilege subagents for multi-service workloads (44% faster than Pi) and sequential execution for tiny 1-file tasks. |

---

## 7. Assumptions Register (Epistemic Tracker)

| ID | Claim | Status | Evidence / Falsification Test |
| :--- | :--- | :--- | :--- |
| `A-01` | Full Grantbound governance + SQLite receipts do not prevent beating Pi/Goose on multi-file speed and cost. | `[Validated]` | 24-task matched benchmark & 4-service `MicroMesh` in `docs/eval/benchmark-v1.1.0-vs-goose-pi.md`. |
| `A-02` | Multi-model Harbor / Hugging Face Harness Leaderboard results will replicate our `gemini-3.6-flash` efficiency advantage across frontier models. | `[Hypothesis]` | Run ATIF-v1.6 leaderboard evaluations across Anthropic, OpenAI, and Gemini models. |
| `A-03` | Developers value notarized local Desktop Studio + private local voice dictation alongside the standalone CLI. | `[Conviction / Bet]` | Track Desktop DMG vs. CLI binary downloads and Studio retention after releases. |
