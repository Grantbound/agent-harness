# Submitting Grantbound v1.1.1 to Hugging Face Harness Leaderboard

This folder contains the `schema: 1` community harness bundle required by [`harness-hub/harness-leaderboard`](https://huggingface.co/spaces/harness-hub/harness-leaderboard).

## What Grantbound v1.1.1 Implements for Harbor / Harness Leaderboard

- **Standalone Linux x64 binary**: Published as `grantbound-linux-x64.tar.gz` by `.github/workflows/release.yml` on tag `v1.1.1` (zero Node.js or external runtime dependencies).
- **`openai-chat-reasoning-content` wire compliance**: Captures and replays `reasoning_content` and `extra_content` (including Gemini `thought_signature`) across multi-turn SSE tool calls, supports `--reasoning-effort <effort>`, and omits sampling parameters & `max_tokens` unless explicitly passed.
- **Unbounded step execution**: `--max-turns 0` disables the turn cap per leaderboard rules.
- **Dynamic context window**: `--context-window <tokens>` scales append-only prefix-cache-preserving compaction to 75% of the model's context window.
- **Native ATIF-v1.6 trajectory export**: `--atif-trajectory <logs>/trajectory.json` (or `GRANTBOUND_ATIF_PATH`) writes Harbor-compatible ATIF-v1.6 JSON incrementally on every turn.
- **File-based task input & container mode**: `--task-file <task_file>` and `--os-sandbox off` run cleanly inside Harbor task containers while keeping `@grantbound/core` deny-by-default policy evaluation, workspace path jailing, `.harness/` + `grantbound.db` read/write isolation, and SQLite audit receipts active.

## Submission Steps

1. Tag and push a release so GitHub Actions builds and publishes `grantbound-linux-x64.tar.gz`:
   ```bash
   git tag v1.1.1 && git push origin v1.1.1
   ```
2. Verify the SHA-256 digest of the published release tarball matches `manifest.json` (`install.release.sha256`):
   ```bash
   curl -fsSL https://github.com/Grantbound/agent-harness/releases/download/v1.1.1/grantbound-linux-x64.tar.gz | sha256sum
   ```
3. Copy `manifest.json` and `logo.svg` into `community/grantbound/` in a checkout of `https://huggingface.co/spaces/harness-hub/harness-leaderboard` and validate locally against `hlb.community.check_schema`, plan rendering across `hlb/data/community_light.json`, and a local `/reasoning-content/v1` mock SSE proxy.
4. Open a Community PR adding `community/grantbound/manifest.json` and `community/grantbound/logo.svg` on `https://huggingface.co/spaces/harness-hub/harness-leaderboard`, plus a matching submission post in `https://huggingface.co/spaces/harness-hub/harness-leaderboard/discussions`.
5. Once merged, launch the Community Light evaluation at `https://harness-hub-harness-leaderboard.hf.space/community`.
