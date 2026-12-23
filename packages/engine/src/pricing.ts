export interface ModelPricingRate {
  /** USD per 1 million input tokens. */
  inputPerMillion: number;
  /** USD per 1 million output tokens. */
  outputPerMillion: number;
  /** USD per 1 million cached input read tokens. Defaults to inputPerMillion if omitted. */
  cacheReadPerMillion?: number;
  /** USD per 1 million cache creation/write tokens. Defaults to inputPerMillion if omitted. */
  cacheWritePerMillion?: number;
  /** Typical context window size in tokens. */
  contextWindow?: number;
}

export interface UsageTokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export interface UsageCostEstimate {
  inputUsd: number;
  outputUsd: number;
  cacheReadUsd: number;
  cacheWriteUsd: number;
  totalUsd: number;
  matchedModel: string;
  known: boolean;
}

export type ContextFillStatus = 'ok' | 'warn' | 'critical';

export interface ContextFillResult {
  usedTokens: number;
  contextWindow: number;
  percent: number;
  status: ContextFillStatus;
}

const ZERO_LOCAL_RATE: ModelPricingRate = {
  inputPerMillion: 0,
  outputPerMillion: 0,
  cacheReadPerMillion: 0,
  cacheWritePerMillion: 0,
  contextWindow: 128_000,
};

/**
 * 2025–2026 model pricing table (USD per 1M tokens).
 * Longest normalized prefix wins during lookup, and user overrides always take precedence.
 */
export const DEFAULT_MODEL_PRICING: Readonly<Record<string, ModelPricingRate>> = Object.freeze({
  // Anthropic Claude (2025–2026)
  'claude-opus-4-6': { inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25, contextWindow: 1_000_000 },
  'claude-opus-4-5': { inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25, contextWindow: 200_000 },
  'claude-opus-4-1': { inputPerMillion: 15, outputPerMillion: 75, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75, contextWindow: 200_000 },
  'claude-opus-4': { inputPerMillion: 15, outputPerMillion: 75, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75, contextWindow: 200_000 },
  'claude-opus': { inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25, contextWindow: 200_000 },
  'claude-sonnet-4-6': { inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, contextWindow: 1_000_000 },
  'claude-sonnet-4-5': { inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, contextWindow: 200_000 },
  'claude-sonnet-4': { inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, contextWindow: 200_000 },
  'claude-3-7-sonnet': { inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, contextWindow: 200_000 },
  'claude-3-5-sonnet': { inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, contextWindow: 200_000 },
  'claude-sonnet': { inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, contextWindow: 200_000 },
  'claude-haiku-4-5': { inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.1, cacheWritePerMillion: 1.25, contextWindow: 200_000 },
  'claude-3-5-haiku': { inputPerMillion: 0.8, outputPerMillion: 4, cacheReadPerMillion: 0.08, cacheWritePerMillion: 1, contextWindow: 200_000 },
  'claude-3-haiku': { inputPerMillion: 0.25, outputPerMillion: 1.25, cacheReadPerMillion: 0.03, cacheWritePerMillion: 0.3, contextWindow: 200_000 },
  'claude-haiku': { inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.1, cacheWritePerMillion: 1.25, contextWindow: 200_000 },
  'claude-fable': { inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25, contextWindow: 1_000_000 },

  // OpenAI GPT & o-series (2025–2026)
  'gpt-4o-mini': { inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.075, contextWindow: 128_000 },
  'gpt-4o': { inputPerMillion: 2.5, outputPerMillion: 10, cacheReadPerMillion: 1.25, contextWindow: 128_000 },
  'gpt-4-1-nano': { inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025, contextWindow: 1_000_000 },
  'gpt-4-1-mini': { inputPerMillion: 0.4, outputPerMillion: 1.6, cacheReadPerMillion: 0.1, contextWindow: 1_000_000 },
  'gpt-4-1': { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5, contextWindow: 1_000_000 },
  'gpt-5-nano': { inputPerMillion: 0.05, outputPerMillion: 0.4, cacheReadPerMillion: 0.005, contextWindow: 400_000 },
  'gpt-5-mini': { inputPerMillion: 0.25, outputPerMillion: 2, cacheReadPerMillion: 0.025, contextWindow: 400_000 },
  'gpt-5-codex': { inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, contextWindow: 400_000 },
  'gpt-5-3-codex': { inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, contextWindow: 400_000 },
  'gpt-5-2': { inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, contextWindow: 400_000 },
  'gpt-5-4': { inputPerMillion: 2.5, outputPerMillion: 15, cacheReadPerMillion: 0.25, contextWindow: 1_000_000 },
  'gpt-5': { inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125, contextWindow: 400_000 },
  'gpt-6-mini': { inputPerMillion: 0.4, outputPerMillion: 3, cacheReadPerMillion: 0.04, contextWindow: 1_000_000 },
  'gpt-6': { inputPerMillion: 2.5, outputPerMillion: 15, cacheReadPerMillion: 0.25, contextWindow: 1_000_000 },
  'o3-pro': { inputPerMillion: 20, outputPerMillion: 80, cacheReadPerMillion: 5, contextWindow: 200_000 },
  'o3-mini': { inputPerMillion: 1.1, outputPerMillion: 4.4, cacheReadPerMillion: 0.55, contextWindow: 200_000 },
  'o3': { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5, contextWindow: 200_000 },
  'o4-mini': { inputPerMillion: 1.1, outputPerMillion: 4.4, cacheReadPerMillion: 0.275, contextWindow: 200_000 },

  // Google Gemini (2025–2026)
  'gemini-2-5-flash-lite': { inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025, contextWindow: 1_000_000 },
  'gemini-2-5-flash': { inputPerMillion: 0.3, outputPerMillion: 2.5, cacheReadPerMillion: 0.075, contextWindow: 1_000_000 },
  'gemini-2-5-pro': { inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.3125, contextWindow: 1_000_000 },
  'gemini-3-1-flash': { inputPerMillion: 0.5, outputPerMillion: 3, cacheReadPerMillion: 0.05, contextWindow: 1_000_000 },
  'gemini-3-1-pro': { inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0.2, contextWindow: 1_000_000 },
  'gemini-3-flash': { inputPerMillion: 0.5, outputPerMillion: 3, cacheReadPerMillion: 0.05, contextWindow: 1_000_000 },
  'gemini-3-pro': { inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0.2, contextWindow: 1_000_000 },
  'gemini-4-flash': { inputPerMillion: 0.5, outputPerMillion: 3, cacheReadPerMillion: 0.05, contextWindow: 1_000_000 },
  'gemini-4-pro': { inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0.2, contextWindow: 2_000_000 },

  // DeepSeek
  'deepseek-reasoner': { inputPerMillion: 0.55, outputPerMillion: 2.19, cacheReadPerMillion: 0.14, contextWindow: 128_000 },
  'deepseek-r1': { inputPerMillion: 0.55, outputPerMillion: 2.19, cacheReadPerMillion: 0.14, contextWindow: 128_000 },
  'deepseek-v3': { inputPerMillion: 0.27, outputPerMillion: 1.1, cacheReadPerMillion: 0.07, contextWindow: 128_000 },
  'deepseek-chat': { inputPerMillion: 0.27, outputPerMillion: 1.1, cacheReadPerMillion: 0.07, contextWindow: 128_000 },

  // Qwen
  'qwen3-coder': { inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.075, contextWindow: 256_000 },
  'qwen3': { inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.075, contextWindow: 128_000 },
  'qwen-2-5-coder': { inputPerMillion: 0.2, outputPerMillion: 0.8, cacheReadPerMillion: 0.05, contextWindow: 128_000 },
  'qwen-max': { inputPerMillion: 1.6, outputPerMillion: 6.4, cacheReadPerMillion: 0.4, contextWindow: 128_000 },
  'qwen-plus': { inputPerMillion: 0.4, outputPerMillion: 1.2, cacheReadPerMillion: 0.1, contextWindow: 128_000 },
  'qwen-turbo': { inputPerMillion: 0.05, outputPerMillion: 0.2, cacheReadPerMillion: 0.0125, contextWindow: 128_000 },

  // Local / self-hosted models ($0)
  'ollama': ZERO_LOCAL_RATE,
  'local': ZERO_LOCAL_RATE,
  'lmstudio': ZERO_LOCAL_RATE,
  'vllm': ZERO_LOCAL_RATE,
});

const LOCAL_PREFIXES = ['ollama/', 'ollama:', 'local/', 'local:', 'lmstudio/', 'vllm/', 'llamacpp/'];
const PROVIDER_PREFIXES = [
  'openrouter/',
  'anthropic/',
  'openai/',
  'google/',
  'gemini/',
  'models/',
  'deepseek/',
  'qwen/',
  'bedrock/',
  'vertex/',
  'azure/',
  'xai/',
];

function isLocalModelName(rawLower: string): boolean {
  if (LOCAL_PREFIXES.some(p => rawLower.startsWith(p))) return true;
  // Common Ollama tag format like "llama3.3:70b", "qwen2.5-coder:32b", "mistral:latest"
  if (/^[a-z0-9._-]+:[a-z0-9._-]+$/i.test(rawLower)) return true;
  return false;
}

function normalizeModelKey(raw: string): string {
  let clean = raw.trim().toLowerCase();
  // Strip known cloud provider prefixes iteratively (e.g. openrouter/anthropic/claude-sonnet-4.5)
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const prefix of PROVIDER_PREFIXES) {
      if (clean.startsWith(prefix)) {
        clean = clean.slice(prefix.length);
        stripped = true;
        break;
      }
    }
  }
  // Normalize dots/underscores to hyphens so "gpt-4.1" and "claude-sonnet-4.5" match canonical keys
  return clean.replace(/[._]/g, '-');
}

function findLongestPrefixMatch(
  normalized: string,
  table: Readonly<Record<string, ModelPricingRate>>,
): { key: string; rate: ModelPricingRate } | undefined {
  let bestKey: string | undefined;
  let bestRate: ModelPricingRate | undefined;
  let bestNormLen = -1;

  for (const [key, rate] of Object.entries(table)) {
    const normKey = normalizeModelKey(key);
    if (!normKey) continue;
    const isExact = normalized === normKey;
    const isPrefix =
      normalized.startsWith(`${normKey}-`)
      || normalized.startsWith(`${normKey}/`)
      || normalized.startsWith(`${normKey}:`);
    if (isExact || isPrefix) {
      if (normKey.length > bestNormLen) {
        bestNormLen = normKey.length;
        bestKey = key;
        bestRate = rate;
      }
    }
  }

  return bestKey && bestRate ? { key: bestKey, rate: bestRate } : undefined;
}

export interface ResolvedModelPricing {
  rate?: ModelPricingRate;
  matchedModel: string;
  known: boolean;
}

export function resolveModelPricing(
  model: string,
  overrides?: Readonly<Record<string, ModelPricingRate>>,
): ResolvedModelPricing {
  const trimmed = model.trim();
  if (!trimmed) {
    return { matchedModel: '', known: false };
  }
  const lower = trimmed.toLowerCase();

  // 1. User overrides take top precedence (exact raw, then normalized prefix)
  if (overrides) {
    if (trimmed in overrides) {
      return { rate: overrides[trimmed]!, matchedModel: trimmed, known: true };
    }
    if (lower in overrides) {
      return { rate: overrides[lower]!, matchedModel: lower, known: true };
    }
    const normalized = normalizeModelKey(trimmed);
    const overrideMatch = findLongestPrefixMatch(normalized, overrides);
    if (overrideMatch) {
      return { rate: overrideMatch.rate, matchedModel: overrideMatch.key, known: true };
    }
  }

  // 2. Local / Ollama models are always $0
  if (isLocalModelName(lower)) {
    return { rate: ZERO_LOCAL_RATE, matchedModel: lower.startsWith('ollama') ? 'ollama' : 'local', known: true };
  }

  // 3. Built-in 2025–2026 table via normalized longest prefix match
  const normalized = normalizeModelKey(trimmed);
  const builtInMatch = findLongestPrefixMatch(normalized, DEFAULT_MODEL_PRICING);
  if (builtInMatch) {
    return { rate: builtInMatch.rate, matchedModel: builtInMatch.key, known: true };
  }

  return { matchedModel: trimmed, known: false };
}

function safeNonNegativeTokens(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Estimate token usage cost in USD for a model (with optional user pricing overrides). */
export function estimateUsageCost(
  model: string,
  usage: UsageTokenCounts,
  overrides?: Readonly<Record<string, ModelPricingRate>>,
): UsageCostEstimate {
  const resolved = resolveModelPricing(model, overrides);
  if (!resolved.known || !resolved.rate) {
    return {
      inputUsd: 0,
      outputUsd: 0,
      cacheReadUsd: 0,
      cacheWriteUsd: 0,
      totalUsd: 0,
      matchedModel: resolved.matchedModel,
      known: false,
    };
  }

  const rate = resolved.rate;
  const inputTokens = safeNonNegativeTokens(usage.inputTokens);
  const outputTokens = safeNonNegativeTokens(usage.outputTokens);
  const cacheReadTokens = safeNonNegativeTokens(usage.cacheReadTokens);
  const cacheCreationTokens = safeNonNegativeTokens(usage.cacheCreationTokens);

  const cacheReadRate = rate.cacheReadPerMillion ?? rate.inputPerMillion;
  const cacheWriteRate = rate.cacheWritePerMillion ?? rate.inputPerMillion;

  const inputUsd = roundUsd((inputTokens / 1_000_000) * rate.inputPerMillion);
  const outputUsd = roundUsd((outputTokens / 1_000_000) * rate.outputPerMillion);
  const cacheReadUsd = roundUsd((cacheReadTokens / 1_000_000) * cacheReadRate);
  const cacheWriteUsd = roundUsd((cacheCreationTokens / 1_000_000) * cacheWriteRate);
  const totalUsd = roundUsd(inputUsd + outputUsd + cacheReadUsd + cacheWriteUsd);

  return {
    inputUsd,
    outputUsd,
    cacheReadUsd,
    cacheWriteUsd,
    totalUsd,
    matchedModel: resolved.matchedModel,
    known: true,
  };
}

/** Look up the default context window for a model (defaults to 128,000 if unknown). */
export function getModelContextWindow(
  model: string,
  overrides?: Readonly<Record<string, ModelPricingRate>>,
): number {
  const resolved = resolveModelPricing(model, overrides);
  return resolved.rate?.contextWindow ?? 128_000;
}

/**
 * Compute context window utilization percentage and health status (`ok` | `warn` | `critical`).
 * Default thresholds: `warn >= 70%`, `critical >= 90%`.
 */
export function computeContextFill(
  estimatedTokens: number,
  contextWindow: number,
  thresholds?: { warnPercent?: number; criticalPercent?: number },
): ContextFillResult {
  const usedTokens = Math.max(0, Number.isFinite(estimatedTokens) ? Math.round(estimatedTokens) : 0);
  const safeWindow = Math.max(0, Number.isFinite(contextWindow) ? Math.round(contextWindow) : 0);
  const warnPercent = thresholds?.warnPercent ?? 70;
  const criticalPercent = thresholds?.criticalPercent ?? 90;

  if (safeWindow === 0) {
    const percent = usedTokens > 0 ? 100 : 0;
    return {
      usedTokens,
      contextWindow: 0,
      percent,
      status: usedTokens > 0 ? 'critical' : 'ok',
    };
  }

  const rawPercent = (usedTokens / safeWindow) * 100;
  const percent = Math.min(100, Math.max(0, Math.round(rawPercent * 100) / 100));
  const status: ContextFillStatus =
    percent >= criticalPercent
      ? 'critical'
      : percent >= warnPercent
        ? 'warn'
        : 'ok';

  return {
    usedTokens,
    contextWindow: safeWindow,
    percent,
    status,
  };
}
