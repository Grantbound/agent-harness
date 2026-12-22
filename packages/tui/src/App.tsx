import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import type { AuthorizedView, Receipt } from '@grantbound/core';
import {
  normalizeThinkingLevel,
  stripReasoning,
  THINKING_LEVEL_LABELS,
  THINKING_LEVELS,
  type ApprovalMode,
  type ApprovalRequest,
  type ConfiguredModelSummary,
  type ProviderKind,
  type ThinkingLevel,
} from '@grantbound/harness-engine';
import type { HarnessSessionController } from '@grantbound/harness-server';
import { inkAuthorizedViewRenderer } from './renderer.js';

const MAX_FEED_ITEMS = 200;

interface FeedItem {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  meta?: string;
}

export interface TuiAppProps {
  controller: HarnessSessionController;
  initialModelId?: string;
  initialThinkingLevel?: ThinkingLevel;
}

function appendFeed(prev: FeedItem[], ...items: FeedItem[]): FeedItem[] {
  const next = [...prev, ...items];
  return next.length > MAX_FEED_ITEMS ? next.slice(-MAX_FEED_ITEMS) : next;
}

function formatMessageMeta(modelLabel?: string, thinking?: ThinkingLevel): string | undefined {
  const parts: string[] = [];
  if (modelLabel) parts.push(modelLabel);
  if (thinking && thinking !== 'default') parts.push(`think:${thinking}`);
  return parts.length > 0 ? parts.join(' · ') : undefined;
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

export function TuiApp({ controller, initialModelId, initialThinkingLevel }: TuiAppProps) {
  const { exit } = useApp();
  const [mode, setMode] = useState<ApprovalMode>(controller.getMode());
  const [policyVersion, setPolicyVersion] = useState(controller.grantbound.policy.version());
  const [view, setView] = useState<AuthorizedView | null>(null);
  const [models, setModels] = useState<ConfiguredModelSummary[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string | undefined>(initialModelId);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>(initialThinkingLevel ?? 'default');
  const [pickerMode, setPickerMode] = useState<null | 'model' | 'thinking'>(null);
  const [pickerIndex, setPickerIndex] = useState(0);

  const [feed, setFeed] = useState<FeedItem[]>([
    {
      id: 'welcome',
      kind: 'system',
      text: `Connected to workspace: ${controller.workspace.root}. Type a prompt and press Enter. Ctrl+O = Model, Ctrl+T = Thinking, Tab = Inspector, Esc = Stop, Ctrl+U = Undo, /help = Commands.`,
    },
  ]);
  const [input, setInput] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const [streamingThinking, setStreamingThinking] = useState(false);
  const streamingTextRef = useRef('');
  const [busy, setBusy] = useState(false);
  const [showInspector, setShowInspector] = useState(false);
  const [approvalQueue, setApprovalQueue] = useState<ApprovalRequest[]>([]);
  const pendingApproval = approvalQueue[0] ?? null;
  const [receipts, setReceipts] = useState<Receipt[]>(controller.listReceipts());
  const [sessionId, setSessionId] = useState<string | undefined>(undefined);
  const sessionIdRef = useRef<string | undefined>(undefined);
  sessionIdRef.current = sessionId;

  const activeModel =
    models.find(m => m.id === selectedModelId)
    ?? models.find(m => m.isDefault)
    ?? models[0];

  const refreshModels = useCallback(async (opts?: { preserveSelection?: boolean }) => {
    try {
      const snap = await controller.listConfiguredModels();
      setModels(snap.models);
      setSelectedModelId(prev => {
        if (opts?.preserveSelection && prev && snap.models.some(m => m.id === prev)) {
          return prev;
        }
        if (initialModelId && !opts?.preserveSelection && snap.models.some(m => m.id === initialModelId)) {
          return initialModelId;
        }
        return snap.defaultModelId ?? snap.models[0]?.id;
      });
      if (!opts?.preserveSelection && !initialThinkingLevel) {
        setThinkingLevel(snap.defaultThinking ?? 'default');
      }
    } catch {
      // ignore transient config load error
    }
  }, [controller, initialModelId, initialThinkingLevel]);

  const refreshView = useCallback(async () => {
    try {
      const next = await controller.getAuthorizedView('coder', undefined, sessionIdRef.current);
      setView(next);
      setPolicyVersion(controller.grantbound.policy.version());
      setMode(controller.getMode(sessionIdRef.current));
      setReceipts(controller.listReceipts());
    } catch {
      // ignore transient view refresh failure
    }
  }, [controller]);

  useEffect(() => {
    void refreshView();
    void refreshModels({ preserveSelection: false });
    const unsub = controller.subscribe(ev => {
      if (ev.type === 'reasoning_delta') {
        setStreamingThinking(true);
      } else if (ev.type === 'text_delta') {
        setStreamingThinking(false);
        streamingTextRef.current += ev.text;
        setStreamingText(stripReasoning(streamingTextRef.current));
      } else if (ev.type === 'tool_start') {
        setStreamingThinking(false);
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
        setStreamingThinking(false);
        const fallback = stripReasoning(streamingTextRef.current).trim();
        streamingTextRef.current = '';
        setStreamingText('');
        const finalText = stripReasoning(ev.result.text || '').trim() || fallback;
        if (finalText) {
          setFeed(prev =>
            appendFeed(prev, {
              id: `done-${Date.now()}`,
              kind: 'assistant',
              text: finalText,
              meta: formatMessageMeta(ev.modelLabel, ev.thinkingLevel),
            }),
          );
        }
        setReceipts(controller.listReceipts());
      } else if (ev.type === 'error') {
        setBusy(false);
        setStreamingThinking(false);
        streamingTextRef.current = '';
        setStreamingText('');
        setFeed(prev => appendFeed(prev, { id: `err-${Date.now()}`, kind: 'system', text: `Error: ${ev.message}` }));
      }
    });
    return unsub;
  }, [controller, refreshModels, refreshView]);

  const selectModelProfile = useCallback((target: ConfiguredModelSummary) => {
    setSelectedModelId(target.id);
    if (target.defaultThinking) {
      setThinkingLevel(target.defaultThinking);
    }
    setFeed(prev =>
      appendFeed(prev, {
        id: `model-sel-${Date.now()}`,
        kind: 'system',
        text: `Selected model: ${target.label} (${target.provider}${target.model ? ` · ${target.model}` : ''})${target.defaultThinking ? ` · thinking=${target.defaultThinking}` : ''}`,
      }),
    );
  }, []);

  const openModelPicker = useCallback(() => {
    const idx = Math.max(0, models.findIndex(m => m.id === activeModel?.id));
    setPickerIndex(idx);
    setPickerMode('model');
  }, [activeModel?.id, models]);

  const openThinkingPicker = useCallback(() => {
    const idx = Math.max(0, THINKING_LEVELS.indexOf(thinkingLevel));
    setPickerIndex(idx);
    setPickerMode('thinking');
  }, [thinkingLevel]);

  const cycleThinkingLevel = useCallback(() => {
    setThinkingLevel(prev => {
      const idx = THINKING_LEVELS.indexOf(prev);
      const next = THINKING_LEVELS[(idx + 1) % THINKING_LEVELS.length] ?? 'default';
      setFeed(f =>
        appendFeed(f, {
          id: `think-${Date.now()}`,
          kind: 'system',
          text: `Thinking level: ${THINKING_LEVEL_LABELS[next]} (${next})`,
        }),
      );
      return next;
    });
  }, []);

  const handleSlashCommand = useCallback(async (trimmed: string): Promise<boolean> => {
    if (trimmed === '/help') {
      setFeed(prev =>
        appendFeed(prev, {
          id: `help-${Date.now()}`,
          kind: 'system',
          text: [
            'Commands:',
            '  /model                              Open interactive model picker (or press Ctrl+O)',
            '  /model <id|name>                    Switch active model for next messages',
            '  /model list                         List configured models',
            '  /model add <id> <provider> <model> [baseUrl]  Add a model profile',
            '  /model remove <id>                  Remove a configured model profile',
            '  /model default <id>                 Set default model profile',
            '  /thinking [level]  (or /think)      Set thinking level: default|off|low|medium|high|max (Ctrl+T cycles)',
            '  /mode <ask|allowlist|turbo|autonomous>  Switch approval mode',
            '  /new                                Start a fresh session',
          ].join('\n'),
        }),
      );
      return true;
    }

    if (trimmed === '/new') {
      setSessionId(undefined);
      setFeed(prev => appendFeed(prev, { id: `new-${Date.now()}`, kind: 'system', text: 'Started a fresh conversation session.' }));
      return true;
    }

    if (trimmed.startsWith('/mode ')) {
      const nextMode = trimmed.slice(6).trim() as ApprovalMode;
      if (['ask', 'allowlist', 'turbo', 'autonomous'].includes(nextMode)) {
        controller.setMode(nextMode);
        setMode(nextMode);
        setFeed(prev => appendFeed(prev, { id: `m-${Date.now()}`, kind: 'system', text: `Approval mode switched to: ${nextMode}` }));
      } else {
        setFeed(prev => appendFeed(prev, { id: `m-err-${Date.now()}`, kind: 'system', text: 'Invalid mode. Use: ask, allowlist, turbo, or autonomous.' }));
      }
      return true;
    }

    if (trimmed === '/thinking' || trimmed === '/think') {
      openThinkingPicker();
      return true;
    }

    if (trimmed.startsWith('/thinking ') || trimmed.startsWith('/think ')) {
      const rawLevel = trimmed.replace(/^\/think(?:ing)?\s+/, '').trim();
      const normalized = normalizeThinkingLevel(rawLevel);
      if (!normalized) {
        setFeed(prev =>
          appendFeed(prev, {
            id: `t-err-${Date.now()}`,
            kind: 'system',
            text: `Invalid thinking level "${rawLevel}". Valid levels: ${THINKING_LEVELS.join(', ')}`,
          }),
        );
        return true;
      }
      setThinkingLevel(normalized);
      setFeed(prev =>
        appendFeed(prev, {
          id: `t-set-${Date.now()}`,
          kind: 'system',
          text: `Thinking level set to: ${THINKING_LEVEL_LABELS[normalized]} (${normalized})`,
        }),
      );
      return true;
    }

    if (trimmed === '/model' || trimmed === '/models') {
      if (models.length === 0) {
        await refreshModels({ preserveSelection: true });
      }
      openModelPicker();
      return true;
    }

    if (trimmed.startsWith('/model ') || trimmed.startsWith('/models ')) {
      const rest = trimmed.replace(/^\/models?\s+/, '').trim();
      const parts = rest.split(/\s+/);
      const sub = parts[0]?.toLowerCase() ?? '';

      if (sub === 'list') {
        const snap = await controller.listConfiguredModels();
        setModels(snap.models);
        const lines = snap.models.map(m => {
          const star = m.id === activeModel?.id ? '▶' : m.isDefault ? '★' : ' ';
          const status = m.configured ? 'ready' : 'needs key';
          const think = m.defaultThinking ? ` think=${m.defaultThinking}` : '';
          return ` ${star} ${m.id} — ${m.label} [${m.provider}${m.model ? `:${m.model}` : ''}${think}] (${status})`;
        });
        setFeed(prev => appendFeed(prev, { id: `mlist-${Date.now()}`, kind: 'system', text: lines.join('\n') || 'No models configured.' }));
        return true;
      }

      if (sub === 'add') {
        const [, id, provider, modelName, baseUrl] = parts;
        const validProviders: ProviderKind[] = ['openai', 'anthropic', 'claude-cli', 'codex-cli'];
        if (!id || !provider || !validProviders.includes(provider as ProviderKind)) {
          setFeed(prev =>
            appendFeed(prev, {
              id: `madd-usage-${Date.now()}`,
              kind: 'system',
              text: 'Usage: /model add <id> <openai|anthropic|claude-cli|codex-cli> <model> [baseUrl]',
            }),
          );
          return true;
        }
        try {
          const { profile } = await controller.upsertModelProfile({
            id,
            provider: provider as ProviderKind,
            model: modelName ?? '',
            ...(baseUrl ? { baseUrl } : {}),
          });
          await refreshModels({ preserveSelection: true });
          setSelectedModelId(profile.id);
          setFeed(prev =>
            appendFeed(prev, {
              id: `madd-ok-${Date.now()}`,
              kind: 'system',
              text: `Added & selected model "${profile.id}" (${profile.label}).`,
            }),
          );
        } catch (err) {
          setFeed(prev =>
            appendFeed(prev, {
              id: `madd-err-${Date.now()}`,
              kind: 'system',
              text: `Failed to add model: ${err instanceof Error ? err.message : String(err)}`,
            }),
          );
        }
        return true;
      }

      if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
        const targetId = parts[1];
        if (!targetId) {
          setFeed(prev => appendFeed(prev, { id: `mrm-usage-${Date.now()}`, kind: 'system', text: 'Usage: /model remove <id>' }));
          return true;
        }
        const { removed } = await controller.deleteModelProfile(targetId);
        await refreshModels({ preserveSelection: true });
        setFeed(prev =>
          appendFeed(prev, {
            id: `mrm-${Date.now()}`,
            kind: 'system',
            text: removed ? `Removed model "${targetId}".` : `Model "${targetId}" not found.`,
          }),
        );
        return true;
      }

      if (sub === 'default' || sub === 'use') {
        const targetId = parts[1];
        if (!targetId) {
          setFeed(prev => appendFeed(prev, { id: `mdef-usage-${Date.now()}`, kind: 'system', text: 'Usage: /model default <id>' }));
          return true;
        }
        try {
          await controller.setDefaultModelProfile(targetId);
          await refreshModels({ preserveSelection: true });
          setSelectedModelId(targetId);
          setFeed(prev => appendFeed(prev, { id: `mdef-${Date.now()}`, kind: 'system', text: `Default model set to "${targetId}".` }));
        } catch (err) {
          setFeed(prev => appendFeed(prev, { id: `mdef-err-${Date.now()}`, kind: 'system', text: err instanceof Error ? err.message : String(err) }));
        }
        return true;
      }

      // Direct switch: match by id, wire model name, or case-insensitive label
      const q = rest.toLowerCase();
      const matched =
        models.find(m => m.id.toLowerCase() === q)
        ?? models.find(m => m.model.toLowerCase() === q)
        ?? models.find(m => m.label.toLowerCase().includes(q));
      if (matched) {
        selectModelProfile(matched);
      } else {
        const available = models.map(m => m.id).join(', ') || '(none)';
        setFeed(prev =>
          appendFeed(prev, {
            id: `m-nf-${Date.now()}`,
            kind: 'system',
            text: `No configured model matching "${rest}". Available: ${available}. Use /model add to configure another.`,
          }),
        );
      }
      return true;
    }

    return false;
  }, [activeModel?.id, controller, models, openModelPicker, openThinkingPicker, refreshModels, selectModelProfile]);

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

    // Interactive Model / Thinking Level Picker overlay
    if (pickerMode) {
      const total = pickerMode === 'model' ? models.length : THINKING_LEVELS.length;
      if (key.escape || (key.ctrl && ch === 'o' && pickerMode === 'model')) {
        setPickerMode(null);
        return;
      }
      if (key.upArrow || ch === 'k') {
        if (total > 0) setPickerIndex(i => (i - 1 + total) % total);
        return;
      }
      if (key.downArrow || ch === 'j') {
        if (total > 0) setPickerIndex(i => (i + 1) % total);
        return;
      }
      if (/^[1-9]$/.test(ch)) {
        const idx = Number(ch) - 1;
        if (idx < total) {
          if (pickerMode === 'model') {
            const chosen = models[idx];
            if (chosen) selectModelProfile(chosen);
          } else {
            const chosen = THINKING_LEVELS[idx];
            if (chosen) {
              setThinkingLevel(chosen);
              setFeed(prev =>
                appendFeed(prev, {
                  id: `t-pick-${Date.now()}`,
                  kind: 'system',
                  text: `Thinking level set to: ${THINKING_LEVEL_LABELS[chosen]} (${chosen})`,
                }),
              );
            }
          }
          setPickerMode(null);
        }
        return;
      }
      if (key.return) {
        if (pickerMode === 'model') {
          const chosen = models[pickerIndex];
          if (chosen) selectModelProfile(chosen);
        } else {
          const chosen = THINKING_LEVELS[pickerIndex];
          if (chosen) {
            setThinkingLevel(chosen);
            setFeed(prev =>
              appendFeed(prev, {
                id: `t-pick-${Date.now()}`,
                kind: 'system',
                text: `Thinking level set to: ${THINKING_LEVEL_LABELS[chosen]} (${chosen})`,
              }),
            );
          }
        }
        setPickerMode(null);
        return;
      }
      return;
    }

    if (key.escape && busy && sessionIdRef.current) {
      controller.cancelSession(sessionIdRef.current);
      setBusy(false);
      setStreamingThinking(false);
      setFeed(prev => appendFeed(prev, { id: `cancel-${Date.now()}`, kind: 'system', text: 'Cancelled active run.' }));
      return;
    }

    if (key.tab) {
      setShowInspector(prev => !prev);
      return;
    }

    if (key.ctrl && ch === 'o' && !busy) {
      openModelPicker();
      return;
    }

    if (key.ctrl && ch === 't' && !busy) {
      cycleThinkingLevel();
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
      setInput('');
      if (trimmed.startsWith('/')) {
        void handleSlashCommand(trimmed).then(handled => {
          if (!handled) {
            setFeed(prev => appendFeed(prev, { id: `cmd-unk-${Date.now()}`, kind: 'system', text: `Unknown command "${trimmed.split(/\s+/)[0]}". Type /help for commands.` }));
          }
        });
        return;
      }
      const msgMeta = formatMessageMeta(activeModel?.label, thinkingLevel);
      setFeed(prev => appendFeed(prev, { id: `u-${Date.now()}`, kind: 'user', text: trimmed, meta: msgMeta }));
      setBusy(true);
      try {
        const { sessionId: activeSid, promise } = controller.startMessage({
          prompt: trimmed,
          sessionId,
          modelId: activeModel?.id,
          thinkingLevel,
        });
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
  const activeModelDisplay = activeModel ? activeModel.label : 'Unconfigured';

  return (
    <Box flexDirection="column" padding={1} gap={1}>
      {/* Status Bar */}
      <Box borderStyle="single" borderColor="cyan" paddingX={1} justifyContent="space-between">
        <Text bold color="cyan">Grantbound Agent Harness TUI</Text>
        <Box gap={2}>
          <Text color={activeModel?.configured ? 'magenta' : 'red'}>model={activeModelDisplay}</Text>
          <Text color={thinkingLevel === 'off' ? 'gray' : thinkingLevel === 'default' ? 'cyan' : 'blue'}>
            think={THINKING_LEVEL_LABELS[thinkingLevel]}
          </Text>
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
            <Box key={item.id} flexDirection="column">
              {item.meta && (item.kind === 'user' || item.kind === 'assistant') && (
                <Text dimColor>  [{item.meta}]</Text>
              )}
              <Text color={item.kind === 'user' ? 'green' : item.kind === 'tool' ? 'yellow' : item.kind === 'system' ? 'gray' : 'white'}>
                {item.kind === 'user' ? '> ' : ''}{item.text}
              </Text>
            </Box>
          ))}
          {streamingThinking && !streamingText && (
            <Box>
              <Text color="blue" dimColor>Thinking ({THINKING_LEVEL_LABELS[thinkingLevel]})…</Text>
            </Box>
          )}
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

      {/* Interactive Model Picker Overlay */}
      {pickerMode === 'model' && !pendingApproval && (
        <Box flexDirection="column" borderStyle="round" borderColor="magenta" paddingX={1} paddingY={0}>
          <Text bold color="magenta">Select Model for Next Message (↑/↓ or 1-9, Enter to confirm, Esc to cancel)</Text>
          {models.length === 0 ? (
            <Text dimColor>No configured models. Add one with `/model add &lt;id&gt; &lt;provider&gt; &lt;model&gt;` or `grantbound models add`.</Text>
          ) : (
            models.map((m, idx) => {
              const focused = idx === pickerIndex;
              const isCurrent = m.id === activeModel?.id;
              return (
                <Text key={m.id} color={focused ? 'magenta' : isCurrent ? 'cyan' : 'white'} bold={focused}>
                  {focused ? '❯ ' : '  '}{idx + 1}. {m.label} [{m.provider}{m.model ? ` · ${m.model}` : ''}]
                  {m.defaultThinking ? ` · think:${m.defaultThinking}` : ''}
                  {m.isDefault ? ' ★' : ''}
                  {m.configured ? '' : ' (needs key)'}
                </Text>
              );
            })
          )}
          <Text dimColor>Tip: Add models with `/model add &lt;id&gt; &lt;provider&gt; &lt;model&gt; [baseUrl]` or `grantbound models add`</Text>
        </Box>
      )}

      {/* Interactive Thinking Level Picker Overlay */}
      {pickerMode === 'thinking' && !pendingApproval && (
        <Box flexDirection="column" borderStyle="round" borderColor="blue" paddingX={1} paddingY={0}>
          <Text bold color="blue">Select Thinking Level for Next Message (↑/↓ or 1-6, Enter to confirm, Esc to cancel)</Text>
          {THINKING_LEVELS.map((lvl, idx) => {
            const focused = idx === pickerIndex;
            const isCurrent = lvl === thinkingLevel;
            return (
              <Text key={lvl} color={focused ? 'blue' : isCurrent ? 'cyan' : 'white'} bold={focused}>
                {focused ? '❯ ' : '  '}{idx + 1}. {THINKING_LEVEL_LABELS[lvl]} ({lvl}){isCurrent ? ' ✓' : ''}
              </Text>
            );
          })}
        </Box>
      )}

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

      {/* Prompt Input + Model/Thinking Shortcut Bar */}
      {!pendingApproval && (
        <Box flexDirection="column">
          <Box borderStyle="round" borderColor={busy ? 'gray' : 'green'} paddingX={1}>
            <Text color="green">{busy ? '… ' : '❯ '}</Text>
            <Text>{input}</Text>
          </Box>
          <Box justifyContent="space-between" paddingX={1}>
            <Text dimColor>
              [Ctrl+O] Model: {activeModelDisplay} ({models.length})  ·  [Ctrl+T] Thinking: {THINKING_LEVEL_LABELS[thinkingLevel]}
            </Text>
            <Text dimColor>/model · /think · /mode · /help</Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
