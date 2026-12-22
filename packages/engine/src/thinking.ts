export type ThinkingLevel = 'default' | 'off' | 'low' | 'medium' | 'high' | 'max';

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  'default',
  'off',
  'low',
  'medium',
  'high',
  'max',
] as const;

export const THINKING_LEVEL_LABELS: Record<ThinkingLevel, string> = {
  default: 'Auto',
  off: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  max: 'Max',
};

/**
 * Normalize user-facing thinking / reasoning effort strings into a canonical ThinkingLevel.
 * Returns `undefined` when empty or unrecognized so callers can strictly validate user input.
 */
export function normalizeThinkingLevel(raw?: string | null): ThinkingLevel | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return undefined;
  if (cleaned === 'default' || cleaned === 'auto' || cleaned === 'automatic') return 'default';
  if (cleaned === 'off' || cleaned === 'none') return 'off';
  if (cleaned === 'low' || cleaned === 'minimal') return 'low';
  if (cleaned === 'medium' || cleaned === 'med') return 'medium';
  if (cleaned === 'high') return 'high';
  if (cleaned === 'max' || cleaned === 'xhigh') return 'max';
  return undefined;
}

/** Map canonical thinking level to Anthropic extended thinking budget_tokens. */
export function anthropicThinkingBudget(raw?: string): number | undefined {
  const level = normalizeThinkingLevel(raw);
  switch (level) {
    case 'low':
      return 2048;
    case 'medium':
      return 8192;
    case 'high':
      return 16384;
    case 'max':
      return 32768;
    default:
      return undefined;
  }
}

/** Map thinking / reasoning effort to OpenAI-compatible `reasoning_effort` wire value. */
export function openAiReasoningEffort(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned === 'default' || cleaned === 'auto' || cleaned === 'automatic' || cleaned === 'none' || cleaned === 'off') {
    return undefined;
  }
  if (cleaned === 'max') return 'high';
  if (cleaned === 'med') return 'medium';
  if (cleaned === 'minimal' || cleaned === 'low' || cleaned === 'medium' || cleaned === 'high' || cleaned === 'xhigh') {
    return cleaned;
  }
  return undefined;
}

/** Allowlisted `--effort` value for Claude Code CLI. */
export function claudeCliEffortFlag(raw?: string): 'low' | 'medium' | 'high' | 'max' | undefined {
  const level = normalizeThinkingLevel(raw);
  if (level === 'low' || level === 'medium' || level === 'high' || level === 'max') {
    return level;
  }
  return undefined;
}

/** Allowlisted `model_reasoning_effort` value for OpenAI Codex CLI. */
export function codexCliEffortConfig(raw?: string): 'low' | 'medium' | 'high' | 'xhigh' | undefined {
  const level = normalizeThinkingLevel(raw);
  if (level === 'low' || level === 'medium' || level === 'high') return level;
  if (level === 'max') return 'xhigh';
  return undefined;
}
