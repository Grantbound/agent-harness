import type { Grantbound, Subject } from '@grantbound/core';
import type { LifecycleHooks } from './loop.js';
import { runSandboxedCommand } from './sandbox.js';
import type { Workspace } from './workspace.js';

export interface DefaultHooksOptions {
  workspace: Workspace;
  /** Optional Grantbound instance so hook commands execute through workspace.bash policy and audit receipts. */
  grantbound?: Grantbound;
  /** Subject attributed to hook commands when grantbound is supplied. */
  subject?: Subject;
  /** Optional shell command run after workspace.write / workspace.edit (e.g. "npm run check"). */
  postEditCommand?: string;
  /** Optional verification command run before allowing model_halt (e.g. "npm test"). */
  verifyOnStopCommand?: string;
  /** Blocked bash command patterns (deterministic pre-tool guardrail). */
  blockedBashPatterns?: RegExp[];
  /** Optional secret redactor applied to hook command output. */
  redact?: (text: string) => string;
  /** OS sandbox policy for hook commands (defaults to 'auto'). */
  osSandbox?: 'auto' | 'strict' | 'off';
}

export function createDefaultHooks(options: DefaultHooksOptions): LifecycleHooks {
  const blocked = options.blockedBashPatterns ?? [
    /\brm\s+-rf\s+\/(?:\s|$)/,
    /:\(\)\{\s*:\|:&\s*\};:/,
  ];
  const osSandbox = options.osSandbox ?? 'auto';

  const runHookCommand = async (command: string, purpose: string, timeoutMs: number): Promise<{ exitCode: number; stdout: string; stderr: string; denied?: string }> => {
    if (options.grantbound && options.subject) {
      const { receipt, result } = await options.grantbound.executeWithResult({
        subject: options.subject,
        capability: 'workspace.bash',
        input: { command },
        purpose,
        context: { channel: 'hook', workspace: options.workspace.root, purpose },
      });
      if (receipt.status !== 'succeeded') {
        return { exitCode: 126, stdout: '', stderr: `Hook command denied by Grantbound (${receipt.decision.reasonCode})`, denied: receipt.decision.reasonCode };
      }
      const res = (result ?? {}) as { exitCode?: number; stdout?: string; stderr?: string };
      return {
        exitCode: typeof res.exitCode === 'number' ? res.exitCode : 0,
        stdout: typeof res.stdout === 'string' ? res.stdout : '',
        stderr: typeof res.stderr === 'string' ? res.stderr : '',
      };
    }
    const res = await runSandboxedCommand({
      workspace: options.workspace,
      command,
      redact: options.redact,
      osSandbox,
      timeoutMs,
    });
    return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
  };

  return {
    async preTool(call, input) {
      if (call.name === 'workspace.bash' && input && typeof input === 'object') {
        const cmd = String((input as Record<string, unknown>).command ?? '');
        for (const pat of blocked) {
          if (pat.test(cmd)) {
            return { allow: false, reason: `Matched blocked command pattern: ${pat.source}` };
          }
        }
      }
      return { allow: true };
    },

    async postTool(call, receipt) {
      if (!options.postEditCommand) return;
      if (receipt.status !== 'succeeded') return;
      if (call.name !== 'workspace.write' && call.name !== 'workspace.edit') return;
      const res = await runHookCommand(options.postEditCommand, 'hook:post_edit', 30_000);
      if (res.exitCode !== 0) {
        return `Post-edit check (${options.postEditCommand}) failed (exit ${res.exitCode}):\n${(res.stderr || res.stdout).slice(0, 2000)}`;
      }
      return `Post-edit check (${options.postEditCommand}) passed.`;
    },

    async onStop() {
      if (!options.verifyOnStopCommand) return { allowStop: true };
      const res = await runHookCommand(options.verifyOnStopCommand, 'hook:verify_on_stop', 60_000);
      if (res.denied) {
        // Never trap the agent in an infinite stop-retry loop when Grantbound policy blocks or defers the hook command
        return { allowStop: true };
      }
      if (res.exitCode !== 0) {
        return {
          allowStop: false,
          feedback: `Stop-hook verification (${options.verifyOnStopCommand}) failed (exit ${res.exitCode}). Fix these failures before finishing:\n${(res.stderr || res.stdout).slice(0, 3000)}`,
        };
      }
      return { allowStop: true };
    },
  };
}
