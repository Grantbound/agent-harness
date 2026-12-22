# Grantbound Agent Harness & Studio

A capability-governed coding agent and multi-surface studio in the family of Claude Code, Codex, and Pi, built directly off [`@grantbound/core` v0.5.0](https://github.com/Grantbound/grantbound) as its sole permission and operating model.

![Grantbound Studio Chat, Undoable Edits, and Approval Cards](docs/images/01-studio-chat-approvals.png)

## Goal

The future of software is a permissions table, because agents, not humans, will control data reads, writes, and delegations. Software has to be built from the ground up around a permission structure that assumes agents are the ones operating the system.

As your product evolves, your background data structures will grow and change on your terms, while the permissions governing that data must expand across every permutation of roles, delegations, business rules, and regulations like HIPAA. Grantbound scopes that permission structure into your software and database in one consistent, expansible way. You focus on the goal of the system, the business rules, the business logic, and the database structures. Then you hand the permission structure to Grantbound so traditional UIs, generative UIs, APIs, MCP servers, and agentic surfaces can all be built off it simply, consistently, and with full control over every surface.

Grantbound Agent Harness (`v1.1.0`) proves this model end-to-end: every file read, write, edit, shell execution, memory entry, session log, external MCP tool, subagent delegation, audit query, generative UI card, and secret handle runs through Grantbound's deny-by-default policy engine, cryptographically bound confirmations, and durable reversible receipts.

- **Installable Studio App (Apple-Notarized macOS Desktop + Windows/Linux + PWA)**: Warm Dark & Warm Parchment Light themes, live project switcher (**Open Folder**, **New Project** with optional `git init`, Recent Projects), per-chat approval modes, editable Allowlist rules, Policy Catalog with one-click restore, Connectors & Memories UI, and freshness-checked, Git branch-safe **Undo** checkpoints with atomic session rollback.
- **Installable CLI (`grantbound` / `gb`)**: Standalone Node 22 SEA binaries (zero Node.js required), interactive Ink TUI, one-shot headless mode (`-p`), configuration (`login`, `config`, `doctor`), encrypted secret vault (`secret`, `var`), and background daemon (`launchd` / `systemd`).
- **Autonomous Parallel Subagents**: Create and run least-privilege specialist subagents in parallel (`harness.subagent.create` + 1-step inline `harness.subagent.run`) with expiring, non-redelegable grants, automatic Priority-50 external-input escalation, and full child SQLite checkpoints.
- **Model-Agnostic + Local Coding CLIs**: Native Anthropic Messages API with prompt caching (`claude-opus-5-5`, `claude-fable-5-2`, `claude-sonnet-5-5`, `claude-haiku-5-5`), OpenAI & OpenAI-compatible APIs (`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna`, Gemini 3.x/4.x with native `thought_signature` & `reasoning_content` replay, OpenRouter, Ollama, vLLM), plus **Claude Code CLI** and **Codex CLI** as direct local model providers — with a built-in **Test Connection** verifier.
- **Private Local Voice Dictation (`Alt+M`)**: 1-click installer inside Studio for **NVIDIA Parakeet TDT 0.6B v2**, **Whisper.cpp**, **MLX Whisper**, **Faster-Whisper**, plus external **Cohere Transcribe** / local HTTP endpoints and Browser Speech Recognition.
- **Approval Modes Purely as `@grantbound/core` v0.5.0 Policies**: `ask`, `allowlist`, `autonomous`, and `turbo` compile into declarative Grantbound policies below a Priority-50 `policy.guardrail()` external-input guardrail, never hard-coded `if` checks.
- **Hardened Security & High Performance**: Exact-port Host/Origin & CSP enforcement, symlink-safe canonical writes, `.harness/` & `grantbound.db` read+write isolation from shell tools (`bwrap` read-only tmpfs + canonical macOS Seatbelt read/write deny + shell command guard), structured actor-scoped `harness.audit.query`, shell-free `workspace.exec`, `bash --noprofile --norc`, parallel read-only tool execution, append-only KV-cache-preserving compaction, lean headless projection, and 33-pattern ambient env scrubbing.
- **Hugging Face Harness Leaderboard Ready**: Native ATIF-v1.6 trajectory export (`--atif-trajectory`), unbounded runs (`--max-turns 0`), `--reasoning-effort`, `--context-window`, `--task-file`, and a schema-1 community manifest under [`packaging/harness-leaderboard/`](packaging/harness-leaderboard/).
- **Capability-Scoped Encrypted Secrets**: AES-256-GCM vault stored outside git (`~/.config/grantbound/`, `0600`), per-target `--allow` gating (`workspace.bash`, `mcp:github`), fail-closed `${secret:NAME}` interpolation, and streaming chunk-boundary redaction.
- **Durable SQLite State & Hardened Cross-Restart Undo**: Memory, sessions, policies, delegations, receipts, and content-hashed, Git branch-aware file checkpoints persist in `.harness/grantbound.db` via Node's built-in `node:sqlite`, with `.harness/.gitignore` keeping `git status` clean.
- **Technical Paper**: Full formal operational semantics, 7 security theorems, 26-case adversarial audit, and microbenchmarks at [grantbound.com/paper](https://grantbound.com/paper/).

---

## Benchmarks: Grantbound `v1.1.0` vs. `v1.0.0` vs. Pi `1.10.0` vs. Goose `1.64.0`

Fresh-install head-to-head on `gemini-3.6-flash` (externally metered via local proxy, zero pre-existing skills/memory/sessions). Full per-task tables in [`docs/eval/benchmark-v1.1.0-vs-goose-pi.md`](docs/eval/benchmark-v1.1.0-vs-goose-pi.md) (24 matched tasks + 4-service `MicroMesh`) and [`docs/eval/benchmark-v1.0.0-vs-goose-pi.md`](docs/eval/benchmark-v1.0.0-vs-goose-pi.md) (full 34-task / 102-run baseline including `MultiPL-E TS`).

### Matched Benchmark (24 Tasks: `hard` 8 + `repo` 6 + `HumanEval` 10)

| Harness | Resolve Rate | Total Wall Time | Total Cost | Cost / Pass | LLM Calls | Native Gemini Tool Replay |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Grantbound `v1.1.0`** | **24/24 (100%)** | **701.7s** | **$0.8649** | **$0.0360** | **160** | **Yes** (`0` proxy replays) |
| **Grantbound `v1.0.0`** | 24/24 (100%) | 849.8s | $0.9649 | $0.0402 | 194 | **Yes** (`0` proxy replays) |
| **Pi `1.10.0`** | 24/24 (100%) | 1,001.2s | $1.0940 | $0.0456 | 224 | **No** (proxy replays required) |
| **Goose `1.64.0`** | 24/24 (100%) | 1,059.1s | $1.2397 | $0.0517 | 220 | **Yes** (`0` proxy replays) |

### Multi-File & Agentic Engineering (`hard` + `repo`, 14 Tasks)

| Harness | Resolve Rate | Total Wall Time | Avg Wall | LLM Calls | Total Cost | Cost / Pass |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Grantbound `v1.1.0`** | **14/14 (100%)** | **609.1s** | **43.5s** | **103** | **$0.7068** | **$0.0505** |
| **Grantbound `v1.0.0`** | 14/14 (100%) | 656.4s | 46.9s | 131 | $0.8118 | $0.0580 |
| **Pi `1.10.0`** | 14/14 (100%) | 857.1s *(+41%)* | 61.2s | 173 | $0.9823 *(+39%)* | $0.0702 |
| **Goose `1.64.0`** | 14/14 (100%) | 909.4s *(+49%)* | 65.0s | 158 | $1.0239 *(+45%)* | $0.0731 |

### Parallel Multi-Service Workload (`MicroMesh`: 4 Independent Microservices)

| Harness | Checks | Wall Time | Prompt Tokens | Total Cost | Notes |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **Grantbound `v1.1.0`** | **6/6** | **101.95s** | **473.5k** | $0.2965 | 4 parallel scoped subagents, 95 receipts, 9 checkpoints |
| **Goose `1.64.0`** | 6/6 | 136.38s | 855.7k | **$0.1847** | Single sequential thread (higher KV cache reuse) |
| **Pi `1.10.0`** | 6/6 | 182.55s | 1,528.1k | $0.2990 | Single thread, 666 proxy thought-signature replays |

### Strengths & Trade-offs

**Where Grantbound excels:**
- **Multi-file engineering speed, cost, and turn efficiency**: On `hard` + `repo` (14 tasks), `v1.1.0` is **29% faster, 28% cheaper, and uses 41% fewer LLM calls than Pi**, and **33% faster, 31% cheaper, and 35% fewer calls than Goose** — even with full deny-by-default authorization, `.harness/` isolation, and SQLite audit receipts on every tool call.
- **Parallel multi-service speed**: Autonomous 1-wave parallel subagents solve `MicroMesh` **44% faster than Pi** and **25% faster than Goose** with **69% fewer prompt tokens than Pi** and per-service least-privilege grants.
- **Safety, undo, and auditability**: Freshness-checked and Git-branch-safe rollback (single edit or atomic LIFO session undo), encrypted capability-scoped secrets, `.harness/` shell read+write isolation, and a tamper-evident SQLite receipt ledger.

**Honest weaknesses & trade-offs:**
- **Tiny single-file algorithmic puzzles (`HumanEval` / `MultiPL-E`)**: Pi's bare-bones 4-tool surface is cheaper per pass on small 1-file scripts ($0.1118 vs. Grantbound's $0.1581 on 10-task `HumanEval`, and $0.1947 vs. $0.2957 on `v1.0.0` `MultiPL-E`), though `v1.1.0` finished faster than Pi on `HumanEval` (92.6s vs. 144.1s).
- **Parallel subagents trade cost for speed**: On `MicroMesh`, 4 parallel workers beat Goose by 25% on wall time (101.95s vs. 136.38s) but cost more than Goose's single sequential thread ($0.2965 vs. $0.1847) because each worker pays for its own uncached system prompt and thinking tokens.
- **Shell commands are irreversible**: `workspace.write` and `workspace.edit` support automated checkpoint undo, while `workspace.bash` side effects cannot be auto-reversed (use a `git worktree` when you want atomic discard of shell side effects too).
- **Startup overhead & model scope**: Bundled Node 22 SEA startup (~0.8s) is slightly heavier than Goose's native Rust binary (~0.2s), and head-to-head runs so far cover `gemini-3.6-flash` (multi-model Harbor / Harness Leaderboard runs are next).

---

## Auditable SQLite Session History & Verifiable Benchmarks (`.harness/grantbound.db`)

Unlike typical coding harnesses that scatter loose `.jsonl` or markdown session files across your home directory with no integrity checks or policy context, Grantbound stores the **entire agent session history, every governed tool receipt, every matched policy rule, and every pre-write file checkpoint** inside a single local SQLite database (`.harness/grantbound.db`, using Node 22's built-in `node:sqlite`).

- **One SQLite database instead of loose session files**: Query any session, tool call, policy decision, or rollback snapshot with standard SQL (`sqlite3`), Studio UI, or CI verification scripts.
- **Tamper-evident SHA-256 hash chain (`gb_receipts`)**: Every governed read, write, edit, and shell command records a sequential `seq`, `prev_hash` -> `event_hash` chain starting from genesis (`0000...`), `input_hash`, `matchedPolicies`, `policyVersion`, `provenance`, `approved_by`, and `reversible_by`. Modifying or deleting any row breaks the chain.
- **Linked session transcript (`harness_sessions`)**: Every `user`, `assistant`, and `tool` turn is persisted in SQLite with each tool observation linked directly to its cryptographic `receiptId`.
- **Cross-restart undo (`harness_checkpoints`)**: Every `workspace.write` / `workspace.edit` captures the pre-write file snapshot bound to `receipt_id`, enabling 1-click rollback even after restarting the CLI or Studio.
- **Provable benchmarks & audits**: Combine `.harness/grantbound.db` with optional ATIF-v1.6 exports (`--atif-trajectory`) to verify every command and file edit performed during a benchmark run. Full walkthrough at [grantbound.com/audit-trail](https://grantbound.com/audit-trail/).

### Sample Hash-Chained Ledger (from a `MultiPL-E TypeScript` run)

| `seq` | `capability_id` | `operation` | `matchedPolicies` (`policyVersion`) | `prev_hash` -> `event_hash` (prefix) |
| :---: | :--- | :---: | :--- | :--- |
| `1` | `memory:agent:coder` | `read` | `["agent:coder-res-memory:*"]` (`policy-32`) | `000000000000` -> `8b110e917a24` |
| `2` | `memory:agent:coder` | `read` | `["agent:coder-res-memory:*"]` (`policy-32`) | `8b110e917a24` -> `fe6b130d2365` |
| `3` | `workspace.glob` | `execute` | `["agent:coder-cap-workspace.glob"]` (`policy-32`) | `fe6b130d2365` -> `569aef7fe4b1` |
| `4` | `workspace.read` | `execute` | `["agent:coder-cap-workspace.read"]` (`policy-32`) | `569aef7fe4b1` -> `bf5b062c9931` |
| `5` | `workspace.bash` | `execute` | `["agent:coder-cap-workspace.bash"]` (`policy-32`) | `bf5b062c9931` -> `de6b411c062c` |

```bash
# Inspect any workspace's hash-chained audit ledger and session history directly
sqlite3 .harness/grantbound.db \
  "SELECT seq, capability_id, status, substr(prev_hash,1,12), substr(event_hash,1,12), created_at FROM gb_receipts ORDER BY seq;"

# Verify zero broken links in the SHA-256 receipt chain
sqlite3 .harness/grantbound.db \
  "SELECT count(*) AS broken_links FROM gb_receipts cur JOIN gb_receipts prev ON cur.seq = prev.seq + 1 WHERE cur.prev_hash != prev.event_hash;"
```

---

## Grantbound Studio Showcase

### 1. Chat, Tool Activity, Reversible Checkpoints & HMAC Approval Cards
![Grantbound Studio Chat and Approval Cards](docs/images/01-studio-chat-approvals.png)

### 2. Project & Workspace Switcher (Open Folder, New Project, Recent Projects)
![Grantbound Studio Workspace Switcher](docs/images/02-studio-workspace-switcher.png)

### 3. Model Presets, Local Coding CLIs & Connection Diagnostics
![Grantbound Studio Model Settings](docs/images/03-studio-settings-models.png)

### 4. Private Local Voice Dictation & 1-Click Model Installer
![Grantbound Studio Voice Installer](docs/images/04-studio-voice-installer.png)

### 5. Declarative Allowlist Rules & Approval Modes
![Grantbound Studio Permissions and Allowlist](docs/images/05-studio-permissions-guardrails.png)

### 6. Deny-by-Default MCP Connectors & Secret Scoping
![Grantbound Studio Connectors](docs/images/06-studio-connectors.png)

### 7. Session-Scoped Activity & Atomic Undo All
![Grantbound Studio Activity Drawer and Undo All](docs/images/07-studio-activity-undo.png)

### 8. Skills Management & Least-Privilege Subagents
![Grantbound Studio Skills and Subagents](docs/images/08-studio-memories-skills.png)

---

## Install & Download

### Prebuilt Installers (Recommended — No Node.js Required)

- **Download Desktop & CLI releases**: [grantbound.com/download](https://grantbound.com/download/) or [GitHub Releases (`v1.1.0`)](https://github.com/Grantbound/agent-harness/releases/latest)
- **macOS Studio Desktop (Apple-signed & notarized `.dmg`)**:
  ```bash
  curl -fsSL https://grantbound.com/install-desktop.sh | sh
  ```
- **CLI + Web Studio (macOS & Linux standalone native binary)**:
  ```bash
  curl -fsSL https://grantbound.com/install.sh | sh
  ```
- **Homebrew**: CLI formula at [packaging/homebrew/grantbound.rb](packaging/homebrew/grantbound.rb) and notarized macOS Studio cask at [packaging/homebrew/grantbound-studio.rb](packaging/homebrew/grantbound-studio.rb).

### From Source (Monorepo)

Requires **Node.js >= 22.5** (uses built-in `node:sqlite` with zero native database dependencies).

```bash
git clone https://github.com/Grantbound/agent-harness.git
cd agent-harness
npm install --allow-git=all   # required on npm 12+ while @grantbound/core is pinned via GitHub
npm run build                 # builds engine -> server -> tui -> root CLI (use build:all for Studio GUI/Desktop)
npm link                      # installs `grantbound`, `gb`, and `harness` onto PATH
```

> **Note:** On npm 12+, git dependencies are disabled by default (`EALLOWGIT`), so pass `--allow-git=all` until `@grantbound/core` is published to npm. If you run `npm run build:all` or `npm run bundle:cli` on npm 12+, also approve `esbuild` install scripts (`npm install-scripts approve esbuild`). OS sandboxing (`bwrap` on Linux, `sandbox-exec` on macOS) defaults to `auto` (with fail-closed `strict` mode supported).

### Standalone Packaging Scripts

- **Single-file ESM CLI bundle**: `npm run bundle:cli` emits `dist/bundle/grantbound.mjs` plus `dist/bundle/gui/`.
- **Node 22 Single Executable App (SEA)**: `npm run build:sea` compiles a native `dist/sea/grantbound` binary.
- **Native Desktop App (`.dmg` / `.exe` / `.AppImage` / `.deb`)**: See [packages/desktop/README.md](packages/desktop/README.md).

---

## Quickstart

```bash
# 1. Configure your LLM provider (or store the key encrypted in the vault)
grantbound login
# OR: grantbound secret set OPENAI_API_KEY --global --from-env

# 2. Verify environment (Node >= 22.5, node:sqlite, OS sandbox, credentials, GUI bundle)
grantbound doctor

# 3. Launch the interactive Ink TUI in any repository
grantbound

# 4. Run a one-shot headless coding task
grantbound -p "fix the failing unit test and summarize the root cause"

# 5. Launch Grantbound Studio (Web GUI + installable PWA)
grantbound ui
```

---

## Grantbound Studio (PWA & Native Desktop)

1. **Web Studio & Installable PWA**:
   ```bash
   grantbound ui                  # starts localhost server with per-boot authToken & opens Studio
   grantbound daemon install      # installs launchd (macOS) / systemd --user (Linux) service
   ```
   Open Studio in Chrome, Edge, Arc, or Safari and click **Install App** to pin Grantbound Studio to your Dock or Start Menu.
2. **Native Desktop App**:
   ```bash
   npm run build:all
   npm start -w @grantbound/harness-desktop
   ```
   Runs `HarnessSessionController` in-process on `127.0.0.1:0` with a per-boot `authToken`, strict origin-checked IPC, native folder picker, project switcher, and OS notifications for pending approvals.

---

## Providers, Local CLIs & Voice Configuration

Resolution order (highest priority first): **CLI flags** → **Environment variables** → **`~/.config/grantbound/config.json`** → **Encrypted Secrets Vault (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY`)**.

| Provider / Mode | Env Var / Setting | Presets & Notes |
|---|---|---|
| **Anthropic (Native + Prompt Caching)** | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_BASE_URL` | `claude-opus-5-5`, `claude-fable-5-2`, `claude-sonnet-5-5`, `claude-haiku-5-5` |
| **OpenAI & Compatible (OpenRouter, Ollama, vLLM)** | `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_BASE_URL` | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna`, or any custom endpoint |
| **Local Coding CLIs** | `provider: claude-cli \| codex-cli` | Reuse your existing local `claude` or `codex` CLI subscription directly from Studio |
| **Local Voice Dictation (`Alt+M`)** | Studio **Settings → Voice & Dictation** | 1-click install for Parakeet TDT 0.6B v2, Whisper.cpp, MLX Whisper, Faster-Whisper, or external Cohere/HTTP STT |

Manage global preferences (`~/.config/grantbound/config.json`, `0600`):

```bash
grantbound login                          # interactive setup
grantbound config show                    # prints redacted config
grantbound config set approvalMode ask    # default approval mode
grantbound config set osSandbox auto      # enable bwrap (Linux) / sandbox-exec (macOS)
```

---

## Secrets & Variables

Grantbound strictly separates **encrypted secrets** from **plain variables** so credentials are never committed to `.harness/` or leaked into LLM context:

- **Encrypted Secrets** (AES-256-GCM under `~/.config/grantbound/`, `0600` permissions, 256-bit key in `~/.config/grantbound/master.key` or `GRANTBOUND_MASTER_KEY`):
  - **Scope**: Workspace (`~/.config/grantbound/workspaces/<sha256(root)>/secrets.enc.json`) or `--global` (`~/.config/grantbound/secrets.enc.json`)—**never** inside the git workspace.
  - **Per-target capability allow-lists**: Specify `--allow` targets such as `workspace.bash`, `workspace.exec`, `mcp:github`, `mcp:*`, or `*`. Secrets without a matching target are never injected.
  - **Grantbound resources & auto-redaction**: Registered as `restricted` resources (`secret:<NAME>`) and scrubbed to `[REDACTED:SECRET:<NAME>]` across sandbox `stdout`/`stderr`, streamed progress chunks, tool observations, and `SessionLog`.
  - **Vault LLM keys**: Storing `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` in the vault automatically authenticates the model provider (`internal:provider`) without keeping plaintext keys in `config.json`.
- **Plain Variables** (`~/.config/grantbound/vars.json` for `--global`, `.harness/vars.json` for workspace): Non-secret environment values injected into sandboxed commands and `.harness/mcp.json` templates.

```bash
# Masked TTY prompt or piped stdin (never echoed to stdout)
grantbound secret set GITHUB_TOKEN --allow mcp:github
printf '%s' "$NPM_TOKEN" | grantbound secret set NPM_TOKEN --allow workspace.bash
grantbound secret set OPENAI_API_KEY --global --from-env
grantbound secret import .env.local --allow workspace.bash
grantbound secret list          # metadata & allow-lists only (never raw values)
grantbound secret unset GITHUB_TOKEN

# Plain variables
grantbound var set NODE_ENV staging
grantbound var list
grantbound var unset NODE_ENV
```

### Interpolating Secrets & Variables in `.harness/mcp.json`

Reference secrets and variables safely in `.harness/mcp.json` without hard-coding credentials. If a `${secret:NAME}` does not explicitly allow `mcp:<namespace>` (or `mcp:*` / `*`), mounting fails closed with `SECRET_NOT_AUTHORIZED`:

```json
{
  "servers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": {
        "Authorization": "Bearer ${secret:GITHUB_TOKEN}",
        "X-Environment": "${var:NODE_ENV}"
      },
      "allow": ["list_issues", "get_pull_request"],
      "defaultConfirmation": "explicit"
    }
  }
}
```

You can also manage secrets and variables in **Grantbound Studio** under the **Secrets & Vars** tab (`/api/secrets` is write-only and never returns plaintext values).

---

## CLI Reference

| Command | Description |
|---|---|
| `grantbound` | Launch interactive Ink TUI (when attached to a TTY) |
| `grantbound -p "<prompt>"` | One-shot headless coding loop as `agent:coder` |
| `grantbound run <prompt>` | Run one-shot coding loop with full options |
| `grantbound ui [options]` | Start Grantbound Studio server (with per-boot auth token) & open browser |
| `grantbound serve [options]` | Start headless HTTP/SSE + `/mcp` + Studio server |
| `grantbound tui [options]` | Launch interactive Ink TUI explicitly |
| `grantbound login [options]` | Configure provider & API key in `~/.config/grantbound/config.json` |
| `grantbound config [show\|path\|set]` | Inspect or update global CLI configuration |
| `grantbound secret <set\|list\|unset\|import>` | Manage AES-256-GCM encrypted, capability-scoped secrets |
| `grantbound var <set\|list\|unset>` | Manage plain global or workspace variables |
| `grantbound doctor [--json]` | Check Node.js, `node:sqlite`, OS sandbox, provider, secrets, and GUI bundle |
| `grantbound daemon <install\|uninstall\|status\|print>` | Install or inspect background Studio daemon (`launchd` / `systemd --user`) |
| `grantbound init` | Initialize `.harness/` layout and `.harness/grantbound.db` |
| `grantbound tools` | Print Grantbound-authorized capabilities for `agent:coder` |
| `grantbound subagent <create\|list\|run>` | Create, list, and run Grantbound-scoped subagents |

Common flags: `--workspace, -C <dir>`, `--mode <ask|allowlist|autonomous|turbo>`, `--port <n>` (default `4110`), `--token <secret>`, `--no-auth`, `--no-open`, `--max-turns <n>`, `--version`, `--help`.

---

## Approval Modes & Security Invariants

Approval modes are compiled purely into Grantbound policies ([`applyApprovalMode`](packages/engine/src/grants.ts)):

| Mode | Behavior | Policy Priority |
|---|---|---:|
| `ask` | Read-only tools run freely; writes, edits, shell, and subagents require HMAC-bound human approval (`preview` / `explicit`) | 20 |
| `allowlist` | Like `ask`, plus per-session or persisted workspace allowlist rules (e.g. command prefix rules) created via *Always Allow* | 20 / 25 |
| `autonomous` | Base agent capabilities run without per-call prompts; external-input guardrails remain enforced | 10 |
| `turbo` | Fast-path execution strictly scoped to `GUARDED_CAPABILITIES` (never `resource: '**'`) | 30 |
| **External-Input Guardrail** | Once any untrusted external resource/MCP tool enters the session, `workspace.bash`, `workspace.exec`, and `harness.subagent.run` escalate to mandatory `human_review` transitively across all subagents | **50** |

---

## Tools (Grantbound Capabilities)

| Capability | Risk | Purpose |
|---|---|---|
| `workspace.read` | low | Read a workspace-confined file |
| `workspace.write` | medium | Symlink-safe create/overwrite with SQLite checkpoint (reversible via `grantbound.reverse()`) |
| `workspace.edit` | medium | Exact unique string replacement (`OLD_STRING_NOT_UNIQUE` on ambiguity) with checkpoint |
| `workspace.revert` | low | Restore a file from a persisted checkpoint via `receiptId` or `requestId` |
| `workspace.glob` | low | Workspace glob search (safely skips broken/escaping symlinks) |
| `workspace.grep` | low | Regex search across workspace files |
| `workspace.bash` | high | Sandboxed shell command with detached process-group timeout, env scrubbing, secret allow-list & redaction |
| `workspace.exec` | high | Shell-free `execve(2)` runner (`node`, `python3`, `bash`) on workspace scripts (immune to `$(...)` injection) |
| `harness.memory.read` | low | Read `AGENTS.md`, progress, skills, and feature state |
| `harness.memory.append_progress` | low | Append durable progress notes to SQLite (`grantbound.db`) |
| `harness.memory.write_json` | medium | Persist structured JSON memory keyed by subject |
| `harness.skill.read` | low | Load a named skill body from `.harness/skills/` |
| `harness.subagent.run` | high | Run a named subagent in-process under attenuated, time-boxed, revocable delegation grants |
| `harness.ui.render` | low | Emit a declarative `GenerativeViewCard` bound to human `AuthorizedView` `actionToken`s in Studio |

---

## Subagents

A subagent is a reusable persona (`agent:sub:<name>`) persisted under `.harness/agents/<name>/` with isolated SQLite memory, strictly attenuated delegation grants (`maxDepth: 0`, revoked immediately on completion), and transitive external-input provenance propagation:

```bash
grantbound subagent create reviewer --prompt ./reviewer-prompt.md \
  --allow workspace.read,workspace.glob,workspace.grep

grantbound subagent list
grantbound subagent run reviewer "audit src/ for missing error handling"
```

---

## HTTP / SSE & MCP Server API

`grantbound serve` / `grantbound ui` exposes:

- `GET /api/health` — Public workspace status (`workspace` path omitted until authenticated), mode, and `policyVersion`
- `POST /api/auth/session` — Exchange a session token for an `HttpOnly; SameSite=Strict` cookie
- `GET /api/workspace/browse`, `POST /api/workspace/switch`, `POST /api/workspace/create` — Browse directories, switch active workspace live, or create a new project (with optional `git init`)
- `GET / PUT /api/config`, `POST /api/config/test` — Inspect/update model, CLI provider, theme, sandbox, and voice settings, and test live provider connectivity
- `GET /api/view[?subject=coder|human&sessionId=...]` — Live Grantbound `AuthorizedView` projection with scoped `actionToken`s
- `GET /api/events` & `GET /api/sessions/:id/events` — Real-time SSE stream (`text_delta`, `tool_start`, `tool_progress`, `tool_end`, `approval_required`, `workspace_changed`, `view_emitted`, `view_invalidated`)
- `GET / POST /api/sessions`, `POST /api/sessions/new`, `PATCH / DELETE /api/sessions/:id`, `POST /api/sessions/:id/{message,cancel,fork}` — Multi-turn session management with per-chat approval modes
- `GET /api/approvals`, `POST /api/approvals/:requestId` — Resolve pending confirmations (with optional `alwaysAllow: 'session' | 'workspace'`)
- `GET / POST / PUT / DELETE /api/allowlist` — First-class editable Allowlist rules compiled into Grantbound policies
- `GET / POST / DELETE /api/policies`, `POST /api/policies/:id/restore`, `POST /api/policies/restore-defaults`, `POST /api/policies/mode` — Live policy catalog inspection, mutation, restore, and mode switching
- `GET /api/receipts[?limit=&offset=]`, `POST /api/receipts/:id/reverse` — Paginated audit log and cross-restart file undo
- `GET / POST / PUT / DELETE /api/connectors`, `POST /api/connectors/:name/test`, `POST /api/connectors/reload` — MCP connector management & verification
- `GET / PUT /api/memory`, `GET / PUT /api/instructions`, `GET /api/subagents`, `GET /api/resources`, `GET / DELETE /api/delegations`, `GET /api/views`, `POST /api/actions`
- `GET / POST / DELETE /api/secrets` (write-only, metadata only) & `GET / POST / DELETE /api/vars`
- `POST /api/voice/transcribe`, `GET /api/voice/models`, `POST /api/voice/models/:id/{install,use}`, `DELETE /api/voice/models/:id` — Local STT & 1-click voice model installer
- `POST /mcp` — Standard MCP JSON-RPC endpoint backed by Grantbound

All routes enforce exact-port `Host` and CORS `Origin` validation, strict `Content-Security-Policy` / `X-Frame-Options: DENY` headers, and optional Bearer / `HttpOnly; SameSite=Strict` cookie authentication (`--token` / auto-generated on `grantbound ui`).

---

## Monorepo Layout

| Path | Package / Role |
|---|---|
| `src/bin.ts` | Unified `grantbound` / `gb` / `harness` CLI entry point (`v0.3.6`) |
| `packages/engine` | `@grantbound/harness-engine`: `@grantbound/core` v0.5.0 wiring, tools, jail, sandbox, `SecretManager`, ReAct loop, prompt caching, parallel read-only tools, compaction, checkpoints, SQLite store, providers, local voice installer, subagents, MCP loader, user config/doctor/daemon |
| `packages/server` | `@grantbound/harness-server`: Transport-agnostic `HarnessSessionController` + hardened HTTP/SSE/MCP/static GUI server (ETag/gzip caching, workspace switching) |
| `packages/tui` | `@grantbound/harness-tui`: Interactive Ink terminal UI |
| `packages/gui` | `@grantbound/harness-gui`: React + Vite Grantbound Studio (PWA with service worker, workspace switcher, approval cards, voice installer, allowlist/policy/receipt/connector/secret control plane) |
| `packages/desktop` | `@grantbound/harness-desktop`: Native Electron wrapper (Apple-notarized `.dmg`, `.exe`, `.AppImage`, `.deb`) |
| `scripts/` | `bundle-cli.mjs` (esbuild single-file CLI), `build-sea.mjs` (Node 22 SEA), `install.sh`, `install-desktop.sh` |
| `packaging/homebrew/` | Homebrew CLI formula (`grantbound.rb`) and notarized Studio Desktop cask (`grantbound-studio.rb`) |
| `.github/workflows/` | Automated multi-platform CLI SEA & Apple-notarized Studio Desktop release workflow (`release.yml`) |
| `research/` | Karpathy-style autoresearch ratchet loop & benchmark batteries (HumanEval, HumanEval+, MultiPL-E TS) |

---

## Testing & Verification

```bash
npm run build:all   # topological build across all 5 packages + root CLI
npm run check       # strict TypeScript check (tsc --noEmit) across workspaces
npm test            # runs engine (83 tests) and server (11 tests) suites (94 total)
npm run bundle:cli  # builds standalone dist/bundle/grantbound.mjs + GUI assets
```

### Autoresearch & Benchmarks

```bash
EVAL_BATTERY=humaneval HUMANEVAL_N=10 node research/eval/run.mjs
EVAL_BATTERY=multiplts RESEARCH_ITERATIONS=4 node research/loop.mjs
```

---

## Documentation & Paper

- **Technical Paper (Protocol + Harness)**: [grantbound.com/paper](https://grantbound.com/paper/)
- **Grantbound Core Protocol**: [Grantbound/grantbound](https://github.com/Grantbound/grantbound)
- **Worked example & design docs**: [docs/agent-via-cup.md](docs/agent-via-cup.md) · [docs/subagents.md](docs/subagents.md) · [docs/developer/overview.md](docs/developer/overview.md) · [docs/llm-agent-harness-research.md](docs/llm-agent-harness-research.md)

## License

MIT.
