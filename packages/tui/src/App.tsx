import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import type { AuthorizedView, Receipt } from '@grantbound/core';
import { stripReasoning, type ApprovalMode, type ApprovalRequest } from '@grantbound/harness-engine';
import type { HarnessSessionController } from '@grantbound/harness-server';
import { inkAuthorizedViewRenderer } from './renderer.js';

const MAX_FEED_ITEMS = 200;

interface FeedItem {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
}

export interface TuiAppProps {
  controller: HarnessSessionController;
}

function appendFeed(prev: FeedItem[], ...items: FeedItem[]): FeedItem[] {
  const next = [...prev, ...items];
  return next.length > MAX_FEED_ITEMS ? next.slice(-MAX_FEED_ITEMS) : next;
}

function deriveApprovalScope(approval: ApprovalRequest): {
  commandPrefix?: string;
  pathPrefix?: string;
  label: string;
} {
  const inputObj = (approval.input && typeof approval.input === 'object' ? approval.input : {}) as Record<string, unknown>;
  if (approval.capability.id === 'workspace.bash' && typeof inputObj.command === 'string') {
    const tokens = inputObj.command.trim().split(/\s+/).filter(Boolean);
    const first = tokens[0] ?? '';
    const second = tokens[1] ?? '';
    const prefix = ['git', 'npm', 'npx', 'pnpm', 'yarn', 'cargo', 'docker', 'kubectl'].includes(first) && second && !second.startsWith('-')
      ? `${first} ${second}`
      : first;
    if (prefix) {
      return { commandPrefix: prefix, label: `"${prefix}*"` };
    }
  }
  if (typeof inputObj.path === 'string' && inputObj.path.trim()) {
    const cleanPath = inputObj.path.trim();
    return { pathPrefix: cleanPath, label: `"${cleanPath}"` };
  }
  return { label: `ALL ${approval.capability.id}` };
}

function formatApprovalPreview(approval: ApprovalRequest): string {
  const inputObj = (approval.input && typeof approval.input === 'object' ? approval.input : {}) as Record<string, unknown>;
  if (approval.capability.id === 'workspace.bash' && typeof inputObj.command === 'string') {
    // Never silently truncate shell commands
    return `$ ${inputObj.command}`;
  }
  const full = JSON.stringify(approval.input, null, 2);
  if (full.length <= 400) return full;
  const totalBytes = Buffer.byteLength(full, 'utf8');
  return `${full.slice(0, 400)}\n... [truncated: showing 400 of ${full.length} chars (${totalBytes} bytes total)]`;
}

export function TuiApp({ controller }: TuiAppProps) {
  const { exit } = useApp();
  const [mode, setMode] = useState<ApprovalMode>(controller.getMode());
  const [policyVersion, setPolicyVersion] = useState(controller.grantbound.policy.version());
  const [view, setView] = useState<AuthorizedView | null>(null);
  const [feed, setFeed] = useState<FeedItem[]>([
    { id: 'welcome', kind: 'system', text: `Connected to workspace: ${controller.workspace.root}. Type a prompt and press Enter. Tab = Inspector, Esc = Stop, Ctrl+U = Undo, Ctrl+C = Exit.` },
  ]);
  const [input, setInput] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const streamingTextRef = useRef('');
  const [busy, setBusy] = useState(false);
  const [showInspector, setShowInspector] = useState(false);
  const [approvalQueue, setApprovalQueue] = useState<ApprovalRequest[]>([]);
  const pendingApproval = approvalQueue[0] ?? null;
  const [receipts, setReceipts] = useState<Receipt[]>(controller.listReceipts());
  const [sessionId, setSessionId] = useState<string | undefined>(undefined);
  const sessionIdRef = useRef<string | undefined>(undefined);
  sessionIdRef.current = sessionId;

  const refreshView = async () => {
    try {
      const next = await controller.getAuthorizedView('coder', undefined, sessionIdRef.current);
      setView(next);
      setPolicyVersion(controller.grantbound.policy.version());
      setMode(controller.getMode(sessionIdRef.current));
      setReceipts(controller.listReceipts());
    } catch {
      // ignore transient view refresh failure
    }
  };

  useEffect(() => {
    void refreshView();
    const unsub = controller.subscribe(ev => {
      if (ev.type === 'text_delta') {
        streamingTextRef.current += ev.text;
        setStreamingText(stripReasoning(streamingTextRef.current));
      } else if (ev.type === 'tool_start') {
        const committed = stripReasoning(streamingTextRef.current).trim();
        streamingTextRef.current = '';
        setStreamingText('');
        setFeed(prev =>
          appendFeed(
            prev,
            ...(committed ? [{ id: `pre-${ev.callId}`, kind: 'assistant' as const, text: committed }] : []),
            { id: `ts-${ev.callId}`, kind: 'tool', text: `▶ ${ev.name} ${ev.arguments.slice(0, 120)}` },
          ),
        );
      } else if (ev.type === 'tool_end') {
        setFeed(prev => appendFeed(prev, { id: `te-${ev.callId}`, kind: 'tool', text: `✓ ${ev.name} [${ev.receipt.status}] receipt=${ev.receipt.id.slice(0, 8)}` }));
        setReceipts(controller.listReceipts());
      } else if (ev.type === 'approval_required') {
        setApprovalQueue(prev => (prev.some(a => a.requestId === ev.approval.requestId) ? prev : [...prev, ev.approval]));
      } else if (ev.type === 'approval_resolved') {
        setApprovalQueue(prev => prev.filter(a => a.requestId !== ev.requestId));
      } else if (ev.type === 'view_invalidated' || ev.type === 'view_emitted') {
        void refreshView();
      } else if (ev.type === 'run_finished') {
        setBusy(false);
        const fallback = stripReasoning(streamingTextRef.current).trim();
        streamingTextRef.current = '';
        setStreamingText('');
        const finalText = stripReasoning(ev.result.text || '').trim() || fallback;
        if (finalText) {
          setFeed(prev => appendFeed(prev, { id: `done-${Date.now()}`, kind: 'assistant', text: finalText }));
        }
        setReceipts(controller.listReceipts());
      } else if (ev.type === 'error') {
        setBusy(false);
        streamingTextRef.current = '';
        setStreamingText('');
        setFeed(prev => appendFeed(prev, { id: `err-${Date.now()}`, kind: 'system', text: `Error: ${ev.message}` }));
      }
    });
    return unsub;
  }, [controller]);

  useInput((ch, key) => {
    if (key.ctrl && ch === 'c') {
      exit();
      return;
    }

    // Handle active Grantbound approval modal (FIFO queue prevents concurrent approval deadlock)
    if (pendingApproval) {
      const scope = deriveApprovalScope(pendingApproval);
      const resolveSafe = (p: Promise<unknown>) => {
        void p.catch(err => {
          setFeed(prev => appendFeed(prev, { id: `appr-err-${Date.now()}`, kind: 'system', text: `Approval error: ${err instanceof Error ? err.message : String(err)}` }));
        });
      };
      if (ch === 'y' || ch === 'Y') {
        resolveSafe(controller.resolveApproval(pendingApproval.requestId, { approved: true }));
      } else if (ch === 'a' || ch === 'A') {
        resolveSafe(controller.resolveApproval(pendingApproval.requestId, {
          approved: true,
          alwaysAllow: 'session',
          ...(scope.commandPrefix ? { commandPrefix: scope.commandPrefix } : {}),
          ...(scope.pathPrefix ? { pathPrefix: scope.pathPrefix } : {}),
        }));
      } else if (ch === 'w' || ch === 'W') {
        resolveSafe(controller.resolveApproval(pendingApproval.requestId, {
          approved: true,
          alwaysAllow: 'workspace',
          ...(scope.commandPrefix ? { commandPrefix: scope.commandPrefix } : {}),
          ...(scope.pathPrefix ? { pathPrefix: scope.pathPrefix } : {}),
        }));
      } else if (ch === 't' || ch === 'T') {
        controller.setMode('turbo');
        resolveSafe(controller.resolveApproval(pendingApproval.requestId, { approved: true }));
      } else if (ch === 'n' || ch === 'N' || key.escape) {
        resolveSafe(controller.resolveApproval(pendingApproval.requestId, { approved: false, reason: 'Denied in TUI' }));
      }
      return;
    }

    if (key.escape && busy && sessionIdRef.current) {
      controller.cancelSession(sessionIdRef.current);
      setBusy(false);
      setFeed(prev => appendFeed(prev, { id: `cancel-${Date.now()}`, kind: 'system', text: 'Cancelled active run.' }));
      return;
    }

    if (key.tab) {
      setShowInspector(prev => !prev);
      return;
    }

    if (key.ctrl && ch === 'u') {
      const reversible = [...receipts].reverse().find(r => r.reversibleBy && r.status === 'succeeded' && !r.reversedAt);
      if (reversible) {
        void controller.reverseReceipt(reversible.id)
          .then(rev => {
            setFeed(prev => appendFeed(prev, { id: `undo-${Date.now()}`, kind: 'system', text: `Undo ${reversible.capability}: ${rev.status}` }));
            void refreshView();
          })
          .catch(err => {
            setFeed(prev => appendFeed(prev, { id: `undo-err-${Date.now()}`, kind: 'system', text: `Undo failed: ${err instanceof Error ? err.message : String(err)}` }));
          });
      }
      return;
    }

    if (key.return) {
      const trimmed = input.trim();
      if (!trimmed || busy) return;
      if (trimmed === '/new') {
        setSessionId(undefined);
        setFeed(prev => appendFeed(prev, { id: `new-${Date.now()}`, kind: 'system', text: 'Started a fresh conversation session.' }));
        setInput('');
        return;
      }
      if (trimmed.startsWith('/mode ')) {
        const nextMode = trimmed.slice(6).trim() as ApprovalMode;
        if (['ask', 'allowlist', 'turbo', 'autonomous'].includes(nextMode)) {
          controller.setMode(nextMode);
          setMode(nextMode);
          setFeed(prev => appendFeed(prev, { id: `m-${Date.now()}`, kind: 'system', text: `Approval mode switched to: ${nextMode}` }));
        }
        setInput('');
        return;
      }
      setFeed(prev => appendFeed(prev, { id: `u-${Date.now()}`, kind: 'user', text: trimmed }));
      setInput('');
      setBusy(true);
      try {
        const { sessionId: activeSid, promise } = controller.startMessage({ prompt: trimmed, sessionId });
        if (!sessionId) setSessionId(activeSid);
        promise.catch(() => {});
      } catch (err) {
        setBusy(false);
        setFeed(prev => appendFeed(prev, { id: `start-err-${Date.now()}`, kind: 'system', text: `Error: ${err instanceof Error ? err.message : String(err)}` }));
      }
      return;
    }

    if (key.backspace || key.delete) {
      setInput(prev => prev.slice(0, -1));
      return;
    }
    if (!key.ctrl && !key.meta && ch) {
      setInput(prev => prev + ch);
    }
  });

  const pendingScope = pendingApproval ? deriveApprovalScope(pendingApproval) : null;

  return (
    <Box flexDirection="column" padding={1} gap={1}>
      {/* Status Bar */}
      <Box borderStyle="single" borderColor="cyan" paddingX={1} justifyContent="space-between">
        <Text bold color="cyan">Grantbound Agent Harness TUI</Text>
        <Box gap={2}>
          <Text color={mode === 'turbo' ? 'red' : mode === 'ask' ? 'yellow' : 'green'}>mode={mode}</Text>
          <Text dimColor>{policyVersion}</Text>
          <Text dimColor>receipts={receipts.length}</Text>
          <Text dimColor>[Tab: {showInspector ? 'Hide' : 'Show'} Inspector]</Text>
        </Box>
      </Box>

      {/* Main Content + Optional Grantbound Inspector */}
      <Box gap={1}>
        <Box flexDirection="column" flexGrow={1} gap={1}>
          {feed.slice(-14).map(item => (
            <Box key={item.id}>
              <Text color={item.kind === 'user' ? 'green' : item.kind === 'tool' ? 'yellow' : item.kind === 'system' ? 'gray' : 'white'}>
                {item.kind === 'user' ? '> ' : ''}{item.text}
              </Text>
            </Box>
          ))}
          {streamingText && (
            <Box>
              <Text color="white">{streamingText}▌</Text>
            </Box>
          )}
        </Box>

        {showInspector && view && (
          <Box width={46} borderStyle="round" borderColor="gray" paddingX={1} flexDirection="column" gap={1}>
            {inkAuthorizedViewRenderer.render(view, { compact: true }) as React.ReactNode}
            <Text dimColor>Press [Ctrl+U] to undo latest reversible receipt</Text>
          </Box>
        )}
      </Box>

      {/* Grantbound Approval Modal */}
      {pendingApproval && (
        <Box flexDirection="column" borderStyle="double" borderColor="yellow" padding={1} gap={1}>
          <Text bold color="yellow">
            Grantbound Approval Required: {pendingApproval.capability.id} ({pendingApproval.preview.risk} risk)
          </Text>
          <Text dimColor>
            Format: {pendingApproval.preview.uiHints?.previewFormat ?? 'json'} · Side effects: {pendingApproval.preview.sideEffects.join(', ') || 'none'}
          </Text>
          <Text>{formatApprovalPreview(pendingApproval)}</Text>
          <Text color="cyan">
            [y] Approve once  [a] Allow {pendingScope?.label} (session)  [w] Persist {pendingScope?.label}  [t] Turbo mode  [n] Deny
          </Text>
        </Box>
      )}

      {/* Prompt Input */}
      {!pendingApproval && (
        <Box borderStyle="round" borderColor={busy ? 'gray' : 'green'} paddingX={1}>
          <Text color="green">{busy ? '… ' : '❯ '}</Text>
          <Text>{input}</Text>
        </Box>
      )}
    </Box>
  );
}
