# Submitting Grantbound v1.0.0 to Hugging Face Harness Leaderboard

This folder contains the `schema: 1` community harness bundle required by [`harness-hub/harness-leaderboard`](https://huggingface.co/spaces/harness-hub/harness-leaderboard).

## What Grantbound v1.0.0 Implements for Harbor / Harness Leaderboard

- **Standalone Linux x64 binary**: Published as `grantbound-linux-x64.tar.gz` by `.github/workflows/release.yml` on tag `v1.0.0` (zero Node.js or external runtime dependencies).
- **`openai-chat-reasoning-content` wire compliance**: Captures and replays `reasoning_content` and `extra_content` (including Gemini `thought_signature`) across multi-turn SSE tool calls, supports `--reasoning-effort <effort>`, and omits sampling parameters & `max_tokens` unless explicitly passed.
- **Unbounded step execution**: `--max-turns 0` disables the turn cap per leaderboard rules.
- **Dynamic context window**: `--context-window <tokens>` scales append-only prefix-cache-preserving compaction to 75% of the model's context window.
- **Native ATIF-v1.6 trajectory export**: `--atif-trajectory <logs>/trajectory.json` (or `GRANTBOUND_ATIF_PATH`) writes Harbor-compatible ATIF-v1.6 JSON incrementally on every turn.
- **File-based task input & container mode**: `--task-file <task_file>` and `--os-sandbox off` run cleanly inside Harbor task containers.

## Submission Steps

1. Tag and push `v1.0.0` so GitHub Actions builds and publishes `grantbound-linux-x64.tar.gz`:
   ```bash
   git tag v1.0.0 && git push origin v1.0.0
   ```
2. Compute the SHA-256 digest of the published release tarball and paste it into `manifest.json` (`install.release.sha256`):
   ```bash
   curl -fsSL https://github.com/Grantbound/agent-harness/releases/download/v1.0.0/grantbound-linux-x64.tar.gz | sha256sum
   ```
3. Copy `packaging/harness-leaderboard/` to `community/grantbound/` in a PR against `https://huggingface.co/spaces/harness-hub/harness-leaderboard` and verify locally:
   ```bash
   uv run python -m hlb.community check community/grantbound
   ```
4. Open a submission discussion on `https://huggingface.co/spaces/harness-hub/harness-leaderboard/discussions` referencing the PR.
