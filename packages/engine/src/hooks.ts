import type { Grantbound, Subject } from '@grantbound/core';
import type { LifecycleHooks } from './loop.js';
import { runHookEvent } from './rules-hooks.js';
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
  /** Blocked bash command patterns (deterministic pre-tool guardrail). Accepts RegExp or regex source strings. */
  blockedBashPatterns?: Array<RegExp | string>;
  /** Optional secret redactor applied to hook command output. */
  redact?: (text: string) => string;
  /** OS sandbox policy for hook commands (defaults to 'auto'). */
  osSandbox?: 'auto' | 'strict' | 'off';
  /** Evaluate declarative `.harness/hooks.json` hooks via `runHookEvent` (defaults to true). */
  enableDeclarativeHooks?: boolean;
  /** Allow outbound HTTP POST for declarative `url` hooks (defaults to false). */
  allowWebhookHooks?: boolean;
}

const DEFAULT_BLOCKED_BASH_PATTERNS: readonly RegExp[] = [
  /\brm\s+-rf\s+\/(?:\s|$)/,
  /:\(\)\{\s*:\|:&\s*\};:/,
];

function compileBlockedPatterns(patterns?: Array<RegExp | string>): RegExp[] {
  if (!patterns) return [...DEFAULT_BLOCKED_BASH_PATTERNS];
  const compiled: RegExp[] = [];
  for (const item of patterns) {
    if (item instanceof RegExp) {
      compiled.push(item);
    } else if (typeof item === 'string' && item.trim()) {
      try {
        compiled.push(new RegExp(item));
      } catch {
        // Ignore invalid user regex pattern rather than crashing hook setup
      }
    }
  }
  return compiled;
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed tool argument JSON
  }
  return {};
}

export function createDefaultHooks(options: DefaultHooksOptions): LifecycleHooks {
  const blocked = compileBlockedPatterns(options.blockedBashPatterns);
  const osSandbox = options.osSandbox ?? 'auto';
  // Fail closed: never auto-execute untrusted repo .harness/hooks.json unless explicitly opted in / workspace trusted
  const enableDeclarativeHooks = options.enableDeclarativeHooks === true;
  const hookEventOpts = {
    redact: options.redact,
    allowWebhook: options.allowWebhookHooks === true,
  };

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
      const inputObj = input && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};

      if (call.name === 'workspace.bash' || call.name === 'workspace.bg_start' || call.name === 'workspace.terminal_write') {
        const cmd = call.name === 'workspace.terminal_write'
          ? String(inputObj.input ?? '')
          : String(inputObj.command ?? '');
        for (const pat of blocked) {
          if (pat.test(cmd)) {
            return { allow: false, reason: `Matched blocked command pattern: ${pat.source}` };
          }
        }
      } else if (call.name === 'workspace.exec') {
        const cmdParts = [
          typeof inputObj.command === 'string' ? inputObj.command : '',
          ...(Array.isArray(inputObj.args) ? inputObj.args.map(a => String(a)) : []),
        ].filter(Boolean);
        const cmd = cmdParts.join(' ');
        for (const pat of blocked) {
          if (pat.test(cmd)) {
            return { allow: false, reason: `Matched blocked command pattern: ${pat.source}` };
          }
        }
      }

      if (enableDeclarativeHooks) {
        const pathField = typeof inputObj.path === 'string' ? inputObj.path : undefined;
        const decl = await runHookEvent(
          options.workspace.root,
          'preTool',
          {
            event: 'preTool',
            tool: call.name,
            capability: call.name,
            name: call.name,
            callId: call.id,
            input,
            ...(pathField ? { path: pathField, filePath: pathField } : {}),
          },
          hookEventOpts,
        );
        if (decl.blocked) {
          return {
            allow: false,
            reason: decl.reason ?? (decl.output.trim() || `Blocked by declarative preTool hook for ${call.name}`),
          };
        }
      }

      return { allow: true };
    },

    async postTool(call, receipt, result) {
      const feedbackParts: string[] = [];
      const isEditTool = call.name === 'workspace.write' || call.name === 'workspace.edit';

      if (options.postEditCommand && receipt.status === 'succeeded' && isEditTool) {
        const res = await runHookCommand(options.postEditCommand, 'hook:post_edit', 30_000);
        if (res.exitCode !== 0) {
          feedbackParts.push(
            `Post-edit check (${options.postEditCommand}) failed (exit ${res.exitCode}):\n${(res.stderr || res.stdout).slice(0, 2000)}`,
          );
        } else {
          feedbackParts.push(`Post-edit check (${options.postEditCommand}) passed.`);
        }
      }

      if (enableDeclarativeHooks) {
        const parsedInput = safeParseJsonObject(call.arguments);
        const pathField = typeof parsedInput.path === 'string' ? parsedInput.path : undefined;
        const basePayload: Record<string, unknown> = {
          tool: call.name,
          capability: call.name,
          name: call.name,
          callId: call.id,
          status: receipt.status,
          input: parsedInput,
          result,
          ...(pathField ? { path: pathField, filePath: pathField } : {}),
        };

        const postToolRes = await runHookEvent(
          options.workspace.root,
          'postTool',
          { event: 'postTool', ...basePayload },
          hookEventOpts,
        );
        if (postToolRes.results.length > 0) {
          if (!postToolRes.passed || postToolRes.blocked) {
            feedbackParts.push(
              `Declarative postTool hook failed: ${(postToolRes.reason || postToolRes.output || 'hook failed').slice(0, 2000)}`,
            );
          } else if (postToolRes.output.trim()) {
            feedbackParts.push(postToolRes.output.trim().slice(0, 2000));
          }
        }

        if (receipt.status === 'succeeded' && isEditTool) {
          const postEditRes = await runHookEvent(
            options.workspace.root,
            'postEdit',
            { event: 'postEdit', ...basePayload },
            hookEventOpts,
          );
          if (postEditRes.results.length > 0) {
            if (!postEditRes.passed || postEditRes.blocked) {
              feedbackParts.push(
                `Declarative postEdit hook failed: ${(postEditRes.reason || postEditRes.output || 'hook failed').slice(0, 2000)}`,
              );
            } else if (postEditRes.output.trim()) {
              feedbackParts.push(postEditRes.output.trim().slice(0, 2000));
            }
          }
        }
      }

      return feedbackParts.length > 0 ? feedbackParts.join('\n') : undefined;
    },

    async onStop(context) {
      if (options.verifyOnStopCommand) {
        const res = await runHookCommand(options.verifyOnStopCommand, 'hook:verify_on_stop', 60_000);
        if (!res.denied && res.exitCode !== 0) {
          return {
            allowStop: false,
            feedback: `Stop-hook verification (${options.verifyOnStopCommand}) failed (exit ${res.exitCode}). Fix these failures before finishing:\n${(res.stderr || res.stdout).slice(0, 3000)}`,
          };
        }
      }

      if (enableDeclarativeHooks) {
        const stopRes = await runHookEvent(
          options.workspace.root,
          'onStop',
          {
            event: 'onStop',
            turns: context?.turns,
            text: context?.text,
          },
          hookEventOpts,
        );
        if (stopRes.results.length > 0 && (stopRes.blocked || !stopRes.passed)) {
          return {
            allowStop: false,
            feedback: `Declarative onStop hook failed. Fix these failures before finishing:\n${(stopRes.reason || stopRes.output || 'Hook exited non-zero').slice(0, 3000)}`,
          };
        }
      }

      return { allowStop: true };
    },
  };
}
