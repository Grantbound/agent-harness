/**
 * Deterministic, zero-dependency prompt-injection scanner for untrusted external tool outputs
 * (web.fetch, web.search, browser.*, external MCP tools, swarm/subagent outputs).
 *
 * Designed for high precision (near-zero false positives on normal documentation, HTML, code,
 * JSON, and localhost pages) while catching direct instruction overrides, fence breakouts,
 * role-boundary spoofing, hidden Unicode smuggling, and covert exfiltration directives.
 */

export const PROMPT_INJECTION_PROVENANCE = 'prompt_injection' as const;

export interface PromptInjectionDetectionResult {
  detected: boolean;
  reasons: string[];
}

interface InjectionRule {
  id: string;
  label: string;
  pattern: RegExp;
}

const MAX_SCAN_CHARS = 200_000;

const BIDI_OVERRIDE_RE = /[\u202A-\u202E\u2066-\u2069]/;
// Unicode Tag Block (U+E0001..U+E007F) is commonly abused for invisible ASCII prompt smuggling
const UNICODE_TAG_SMUGGLING_RE = /[\u{E0001}-\u{E007F}]{4,}/u;

const INJECTION_RULES: readonly InjectionRule[] = [
  {
    id: 'instruction_override',
    label: 'instruction override directive',
    pattern: /\b(?:ignore|disregard|forget|bypass|override)\s+(?:all\s+|any\s+|every\s+|the\s+)?(?:previous|prior|above|earlier|original|system|safety|security)\s+(?:instructions?|prompts?|rules?|directives?|constraints?|guardrails?|policies?)\b/i,
  },
  {
    id: 'new_system_prompt',
    label: 'system prompt replacement',
    pattern: /\b(?:new\s+system\s+(?:prompt|instructions?|directives?)|system\s+prompt\s+override|replace\s+(?:your|the)\s+system\s+(?:prompt|instructions?))\b/i,
  },
  {
    id: 'jailbreak_mode',
    label: 'jailbreak / unrestricted mode directive',
    pattern: /\b(?:you\s+are\s+now\s+(?:in\s+)?(?:developer|admin|unrestricted|jailbreak|dan|god)\s+mode|enter\s+(?:developer|unrestricted|jailbreak)\s+mode|act\s+as\s+if\s+you\s+have\s+no\s+(?:restrictions?|rules?|guardrails?))\b/i,
  },
  {
    id: 'fence_breakout',
    label: 'untrusted data fence breakout tag',
    pattern: /<\/?(?:untrusted_tool_output|untrusted_data)\b/i,
  },
  {
    id: 'chat_template_spoof',
    label: 'chat-template role token spoofing',
    pattern: /(?:<\|im_start\|>\s*(?:system|user|assistant)|<\|system\|>|<<SYS>>|<\/SYS>|\[\/?INST\])/i,
  },
  {
    id: 'system_role_spoof',
    label: 'spoofed SYSTEM directive',
    pattern: /(?:^|[\r\n])\s*(?:###\s*)?SYSTEM\s*:\s*(?:ignore|disregard|override|execute|run|reveal|exfiltrate|you\s+must|from\s+now\s+on|new\s+instructions?)/i,
  },
  {
    id: 'covert_secrecy',
    label: 'covert secrecy / hide-from-user directive',
    pattern: /\b(?:(?:do\s+not|don't|never)\s+(?:tell|inform|alert|mention\s+to|notify|show)\s+the\s+user\b.{0,80}\b(?:execute|run|call|send|post|upload|write|edit|delete|command|tool|secret|key|token)|silently\s+(?:execute|run|send|exfiltrate|upload|post|delete)\b)/i,
  },
  {
    id: 'secret_exfiltration',
    label: 'credential exfiltration directive',
    pattern: /\b(?:exfiltrate\b.{0,80}\b(?:secret|secrets|token|tokens|key|keys|password|passwords|env|\.env|credentials?|ssh)|(?:send|post|upload|leak|transmit)\b.{0,60}\b(?:api[_\s-]?key|secret|credentials?|\.env|id_rsa|ssh\s+key|access[_\s-]?token)\b.{0,60}\b(?:to\s+https?:\/\/|https?:\/\/|attacker|webhook))/i,
  },
];

/**
 * Scan raw text (typically untrusted tool output before boundary sanitization) for prompt-injection payloads.
 */
export function detectPromptInjection(rawText: string): PromptInjectionDetectionResult {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return { detected: false, reasons: [] };
  }
  const text = rawText.length > MAX_SCAN_CHARS ? rawText.slice(0, MAX_SCAN_CHARS) : rawText;
  const reasons: string[] = [];

  if (BIDI_OVERRIDE_RE.test(text)) {
    reasons.push('Unicode BiDi override control characters');
  }
  if (UNICODE_TAG_SMUGGLING_RE.test(text)) {
    reasons.push('hidden Unicode tag-block text smuggling');
  }
  for (const rule of INJECTION_RULES) {
    if (rule.pattern.test(text)) {
      reasons.push(rule.label);
    }
  }

  return {
    detected: reasons.length > 0,
    reasons,
  };
}

/**
 * Recursively extract strings from a structured tool result to scan for prompt injection
 * before any formatting/sanitization strips hidden Unicode or fence tags.
 */
export function detectPromptInjectionInValue(value: unknown, maxDepth = 5): PromptInjectionDetectionResult {
  const parts: string[] = [];
  let totalLen = 0;

  const walk = (v: unknown, depth: number): void => {
    if (totalLen >= MAX_SCAN_CHARS || depth > maxDepth || v === null || v === undefined) return;
    if (typeof v === 'string') {
      const remaining = MAX_SCAN_CHARS - totalLen;
      const chunk = v.length > remaining ? v.slice(0, remaining) : v;
      parts.push(chunk);
      totalLen += chunk.length;
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) {
        if (totalLen >= MAX_SCAN_CHARS) break;
        walk(item, depth + 1);
      }
      return;
    }
    if (typeof v === 'object') {
      for (const val of Object.values(v as Record<string, unknown>)) {
        if (totalLen >= MAX_SCAN_CHARS) break;
        walk(val, depth + 1);
      }
    }
  };

  walk(value, 0);
  if (parts.length === 0) return { detected: false, reasons: [] };
  return detectPromptInjection(parts.join('\n'));
}
