import React, { useMemo, useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon, CopyIcon, SparklesIcon } from './Icons';

// ---------------------------------------------------------------------------
// Shared Clipboard Helper
// ---------------------------------------------------------------------------

function useCopyText(text: string): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const finish = (ok: boolean) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    };
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(
        () => finish(true),
        () => finish(false),
      );
      return;
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      finish(ok);
    } catch {
      finish(false);
    }
  };
  return [copied, copy];
}

// ===========================================================================
// 1. HighlightedCode (Zero-Dep Syntax Highlighter)
// ===========================================================================

export interface HighlightedCodeProps {
  code: string;
  language?: string;
  showLineNumbers?: boolean;
  className?: string;
  maxHeight?: number | string;
}

type TokenKind =
  | 'plain'
  | 'comment'
  | 'string'
  | 'keyword'
  | 'type'
  | 'number'
  | 'punctuation'
  | 'tag'
  | 'property';

interface CodeToken {
  kind: TokenKind;
  value: string;
}

const LANG_KEYWORDS: Record<string, Set<string>> = {
  ts: new Set([
    'import', 'export', 'from', 'default', 'const', 'let', 'var', 'function', 'return', 'if', 'else',
    'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'try', 'catch', 'finally', 'throw',
    'new', 'typeof', 'instanceof', 'in', 'of', 'async', 'await', 'class', 'extends', 'implements',
    'interface', 'type', 'enum', 'public', 'private', 'protected', 'readonly', 'as', 'is', 'keyof',
    'void', 'null', 'undefined', 'true', 'false', 'this', 'super', 'yield', 'satisfies', 'declare',
  ]),
  py: new Set([
    'import', 'from', 'as', 'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'break',
    'continue', 'try', 'except', 'finally', 'raise', 'with', 'pass', 'yield', 'lambda', 'async',
    'await', 'and', 'or', 'not', 'in', 'is', 'None', 'True', 'False', 'global', 'nonlocal', 'assert',
    'del', 'match', 'case',
  ]),
  go: new Set([
    'package', 'import', 'func', 'return', 'var', 'const', 'type', 'struct', 'interface', 'map',
    'chan', 'go', 'defer', 'select', 'case', 'default', 'if', 'else', 'for', 'range', 'switch',
    'break', 'continue', 'fallthrough', 'nil', 'true', 'false', 'iota', 'make', 'new', 'len', 'cap',
  ]),
  rust: new Set([
    'use', 'mod', 'pub', 'fn', 'let', 'mut', 'const', 'static', 'struct', 'enum', 'trait', 'impl',
    'for', 'in', 'while', 'loop', 'if', 'else', 'match', 'return', 'break', 'continue', 'async',
    'await', 'move', 'ref', 'where', 'type', 'as', 'unsafe', 'extern', 'crate', 'self', 'Self',
    'super', 'true', 'false', 'Some', 'None', 'Ok', 'Err',
  ]),
  bash: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac',
    'function', 'return', 'export', 'local', 'readonly', 'unset', 'shift', 'exit', 'echo', 'printf',
    'set', 'source', 'true', 'false', 'cd', 'pwd', 'grep', 'sed', 'awk', 'curl', 'git', 'npm', 'npx',
  ]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'AS', 'INSERT',
    'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'IF', 'NOT', 'EXISTS', 'INDEX',
    'DROP', 'ALTER', 'ADD', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'NULL', 'DEFAULT', 'ORDER',
    'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'ASC', 'DESC', 'AND', 'OR', 'IN', 'IS', 'DISTINCT',
    'UNION', 'ALL', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'CONFLICT', 'DO', 'EXCLUDED', 'RETURNING',
  ]),
  css: new Set([
    'important', 'media', 'supports', 'keyframes', 'from', 'to', 'import', 'layer', 'root', 'var',
    'calc', 'rgb', 'rgba', 'hsl', 'flex', 'grid', 'none', 'auto', 'block', 'inline', 'solid', 'inherit',
  ]),
};

const BUILTIN_TYPES = new Set([
  'string', 'number', 'boolean', 'any', 'unknown', 'never', 'object', 'symbol', 'bigint', 'Record',
  'Array', 'Promise', 'Partial', 'Required', 'Omit', 'Pick', 'Map', 'Set', 'Date', 'Error', 'React',
  'int', 'float', 'str', 'bool', 'list', 'dict', 'tuple', 'bytes', 'Optional', 'Union',
  'int32', 'int64', 'uint32', 'uint64', 'float64', 'byte', 'rune', 'error', 'u8', 'u16', 'u32', 'u64',
  'usize', 'i32', 'i64', 'f64', 'String', 'Vec', 'Option', 'Result', 'Box', 'Arc',
  'TEXT', 'INTEGER', 'REAL', 'BLOB', 'VARCHAR', 'BOOLEAN', 'TIMESTAMP', 'JSONB', 'UUID',
]);

function normalizeLang(lang?: string): string {
  const l = (lang ?? '').trim().toLowerCase();
  if (['ts', 'tsx', 'typescript', 'js', 'jsx', 'javascript', 'mjs', 'cjs'].includes(l)) return 'ts';
  if (['py', 'python'].includes(l)) return 'py';
  if (['go', 'golang'].includes(l)) return 'go';
  if (['rs', 'rust'].includes(l)) return 'rust';
  if (['json', 'jsonc'].includes(l)) return 'json';
  if (['sh', 'bash', 'zsh', 'shell'].includes(l)) return 'bash';
  if (['css', 'scss', 'less'].includes(l)) return 'css';
  if (['html', 'htm', 'xml', 'svg'].includes(l)) return 'html';
  if (['sql', 'sqlite', 'postgres', 'postgresql'].includes(l)) return 'sql';
  return 'plain';
}

function tokenizeLine(line: string, lang: string): CodeToken[] {
  if (!line) return [];
  const tokens: CodeToken[] = [];
  const keywords = LANG_KEYWORDS[lang];
  const isSql = lang === 'sql';
  const isHashComment = lang === 'py' || lang === 'bash';
  const isSlashComment = lang === 'ts' || lang === 'go' || lang === 'rust' || lang === 'json' || lang === 'css';
  const isDashComment = lang === 'sql';

  let i = 0;
  const push = (kind: TokenKind, value: string) => {
    if (!value) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      prev.value += value;
    } else {
      tokens.push({ kind, value });
    }
  };

  while (i < line.length) {
    const ch = line[i]!;
    const rest = line.slice(i);

    // Line comments
    if (isSlashComment && rest.startsWith('//')) {
      push('comment', rest);
      break;
    }
    if (isSlashComment && rest.startsWith('/*')) {
      const end = line.indexOf('*/', i + 2);
      const slice = end === -1 ? rest : line.slice(i, end + 2);
      push('comment', slice);
      i += slice.length;
      continue;
    }
    if (isHashComment && ch === '#') {
      push('comment', rest);
      break;
    }
    if (isDashComment && rest.startsWith('--')) {
      push('comment', rest);
      break;
    }
    if (lang === 'html' && rest.startsWith('<!--')) {
      const end = line.indexOf('-->', i + 4);
      const slice = end === -1 ? rest : line.slice(i, end + 3);
      push('comment', slice);
      i += slice.length;
      continue;
    }

    // HTML tags
    if (lang === 'html' && ch === '<') {
      const m = rest.match(/^<\/?[a-zA-Z][a-zA-Z0-9:-]*/);
      if (m) {
        push('tag', m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Strings: "...", '...', `...`
    if (ch === '"' || ch === "'" || (ch === '`' && (lang === 'ts' || lang === 'go' || lang === 'bash'))) {
      const quote = ch;
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\' && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      const strVal = line.slice(i, j);
      // JSON property keys: `"key":`
      if (lang === 'json' && /^\s*:/.test(line.slice(j))) {
        push('property', strVal);
      } else {
        push('string', strVal);
      }
      i = j;
      continue;
    }

    // CSS custom property `--foo` or property name `color:`
    if (lang === 'css') {
      const cssVar = rest.match(/^--[a-zA-Z0-9_-]+/);
      if (cssVar) {
        push('property', cssVar[0]);
        i += cssVar[0].length;
        continue;
      }
      const hexColor = rest.match(/^#[0-9a-fA-F]{3,8}\b/);
      if (hexColor) {
        push('number', hexColor[0]);
        i += hexColor[0].length;
        continue;
      }
    }

    // Bash variables `$VAR` or `${VAR}`
    if (lang === 'bash' && ch === '$') {
      const m = rest.match(/^\$(?:\{[^}]+\}|[a-zA-Z_][a-zA-Z0-9_]*|[0-9@#?*!$])/);
      if (m) {
        push('type', m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[a-zA-Z0-9_$]/.test(line[i - 1]!))) {
      const m = rest.match(/^(?:0x[0-9a-fA-F_]+|0b[01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)(?:px|rem|em|vh|vw|%|ms|s)?/);
      if (m) {
        push('number', m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Identifiers / Keywords / Types
    if (/[a-zA-Z_$]/.test(ch)) {
      const m = rest.match(/^[a-zA-Z_$][a-zA-Z0-9_$-]*/);
      const word = m ? m[0] : ch;
      if (lang === 'json' && (word === 'true' || word === 'false' || word === 'null')) {
        push('keyword', word);
      } else if (keywords && (keywords.has(word) || (isSql && keywords.has(word.toUpperCase())))) {
        push('keyword', word);
      } else if (
        BUILTIN_TYPES.has(word) ||
        (isSql && BUILTIN_TYPES.has(word.toUpperCase())) ||
        ((lang === 'ts' || lang === 'rust' || lang === 'go') && /^[A-Z][A-Za-z0-9_]*$/.test(word))
      ) {
        push('type', word);
      } else if (lang === 'css' && /^\s*:/.test(line.slice(i + word.length))) {
        push('property', word);
      } else {
        push('plain', word);
      }
      i += word.length;
      continue;
    }

    // Punctuation / Operators
    if (/[{}()[\].,;:+\-*/%=<>!&|^~?@#]/.test(ch)) {
      push('punctuation', ch);
      i++;
      continue;
    }

    push('plain', ch);
    i++;
  }

  return tokens;
}

function tokenStyle(kind: TokenKind): React.CSSProperties | undefined {
  switch (kind) {
    case 'comment':
      return { color: 'var(--muted)', fontStyle: 'italic' };
    case 'string':
      return { color: 'var(--allow)' };
    case 'keyword':
      return { color: 'var(--accent)', fontWeight: 600 };
    case 'type':
    case 'tag':
      return { color: 'var(--info)' };
    case 'number':
      return { color: 'var(--warn)' };
    case 'property':
      return { color: 'var(--info)' };
    case 'punctuation':
      return { color: 'var(--text-2)' };
    default:
      return undefined;
  }
}

export const HighlightedCode = React.memo(function HighlightedCode({
  code,
  language,
  showLineNumbers = false,
  className,
  maxHeight,
}: HighlightedCodeProps) {
  const normLang = normalizeLang(language);
  const lines = useMemo(() => code.split('\n'), [code]);

  return (
    <pre
      className={className}
      style={{
        margin: 0,
        padding: '10px 12px',
        background: 'var(--code-bg)',
        color: 'var(--text)',
        fontFamily: 'var(--mono)',
        fontSize: 12.2,
        lineHeight: 1.55,
        overflowX: 'auto',
        overflowY: maxHeight ? 'auto' : undefined,
        maxHeight,
        borderRadius: 8,
      }}
    >
      <code>
        {lines.map((line, idx) => {
          const tokens = tokenizeLine(line, normLang);
          return (
            <div key={idx} style={{ display: 'flex', minHeight: '1.55em' }}>
              {showLineNumbers && (
                <span
                  aria-hidden="true"
                  style={{
                    width: 36,
                    paddingRight: 10,
                    textAlign: 'right',
                    color: 'var(--muted)',
                    userSelect: 'none',
                    flexShrink: 0,
                    opacity: 0.72,
                  }}
                >
                  {idx + 1}
                </span>
              )}
              <span style={{ flex: 1, whiteSpace: 'pre' }}>
                {tokens.length === 0
                  ? '\u00A0'
                  : tokens.map((tok, tIdx) => (
                      <span key={tIdx} style={tokenStyle(tok.kind)}>
                        {tok.value}
                      </span>
                    ))}
              </span>
            </div>
          );
        })}
      </code>
    </pre>
  );
});

// ===========================================================================
// 2. MermaidDiagramCard (Zero-Dep SVG Flowchart / Sequence / State Renderer)
// ===========================================================================

export interface MermaidDiagramCardProps {
  code: string;
  title?: string;
  className?: string;
}

type FlowchartShape = 'rect' | 'round' | 'stadium' | 'diamond' | 'circle';

interface FlowNode {
  id: string;
  label: string;
  shape: FlowchartShape;
}

interface FlowEdge {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
  thick?: boolean;
}

interface ParsedFlowchart {
  kind: 'flowchart';
  direction: 'TD' | 'LR' | 'BT' | 'RL';
  nodes: FlowNode[];
  edges: FlowEdge[];
}

interface ParsedSequence {
  kind: 'sequence';
  participants: Array<{ id: string; label: string }>;
  messages: Array<{ from: string; to: string; label: string; dashed: boolean }>;
}

type ParsedMermaid = ParsedFlowchart | ParsedSequence | null;

function parseNodeSpec(raw: string): FlowNode {
  const trimmed = raw.trim();
  const patterns: Array<{ re: RegExp; shape: FlowchartShape }> = [
    { re: /^([A-Za-z0-9_.-]+)\s*\(\((.+)\)\)$/, shape: 'circle' },
    { re: /^([A-Za-z0-9_.-]+)\s*\(\[(.+)\]\)$/, shape: 'stadium' },
    { re: /^([A-Za-z0-9_.-]+)\s*\[(.+)\]$/, shape: 'rect' },
    { re: /^([A-Za-z0-9_.-]+)\s*\((.+)\)$/, shape: 'round' },
    { re: /^([A-Za-z0-9_.-]+)\s*\{(.+)\}$/, shape: 'diamond' },
  ];
  for (const p of patterns) {
    const m = trimmed.match(p.re);
    if (m) {
      const label = (m[2] ?? m[1]!).trim().replace(/^["']|["']$/g, '');
      return { id: m[1]!, label, shape: p.shape };
    }
  }
  const cleanId = trimmed.replace(/^["']|["']$/g, '');
  return { id: cleanId, label: cleanId, shape: 'rect' };
}

function parseMermaidDiagram(code: string): ParsedMermaid {
  const rawLines = code
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith('%%'));
  if (rawLines.length === 0) return null;

  const first = rawLines[0]!;

  // 1. Sequence diagram
  if (/^sequenceDiagram\b/i.test(first)) {
    const participants: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    const ensure = (id: string, label?: string) => {
      const clean = id.trim();
      if (!clean) return;
      if (!seen.has(clean)) {
        seen.add(clean);
        participants.push({ id: clean, label: label?.trim() || clean });
      }
    };
    const messages: ParsedSequence['messages'] = [];

    for (let i = 1; i < rawLines.length; i++) {
      const line = rawLines[i]!;
      const pMatch = line.match(/^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i);
      if (pMatch) {
        ensure(pMatch[1]!, pMatch[2]);
        continue;
      }
      const mMatch = line.match(/^([A-Za-z0-9_.-]+)\s*(--?>>?|--?\)|->)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (mMatch) {
        const from = mMatch[1]!;
        const arrow = mMatch[2]!;
        const to = mMatch[3]!;
        const label = mMatch[4]?.trim() ?? '';
        ensure(from);
        ensure(to);
        messages.push({ from, to, label, dashed: arrow.startsWith('--') });
      }
    }

    if (participants.length === 0) return null;
    return { kind: 'sequence', participants, messages };
  }

  // 2. Flowchart / Graph / StateDiagram
  const isState = /^stateDiagram(?:-v2)?\b/i.test(first);
  const flowMatch = first.match(/^(?:flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/i);
  if (!flowMatch && !isState) return null;

  const rawDir = (flowMatch?.[1] ?? 'TD').toUpperCase();
  const direction: ParsedFlowchart['direction'] =
    rawDir === 'TB' ? 'TD' : (rawDir as ParsedFlowchart['direction']);

  const nodeMap = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];

  const upsertNode = (spec: FlowNode) => {
    const prev = nodeMap.get(spec.id);
    if (!prev) {
      nodeMap.set(spec.id, spec);
    } else if (prev.label === prev.id && spec.label !== spec.id) {
      nodeMap.set(spec.id, spec);
    }
  };

  for (let i = 1; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (/^(?:subgraph|end|style|classDef|class|linkStyle|click|direction)\b/i.test(line)) {
      continue;
    }

    // State diagram alias: state "Description" as S1
    if (isState) {
      const alias = line.match(/^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i);
      if (alias) {
        upsertNode({ id: alias[2]!, label: alias[1]!, shape: 'round' });
        continue;
      }
      const stEdge = line.match(/^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/);
      if (stEdge) {
        const fromId = stEdge[1] === '[*]' ? '__start__' : stEdge[1]!;
        const toId = stEdge[2] === '[*]' ? '__end__' : stEdge[2]!;
        upsertNode({
          id: fromId,
          label: fromId === '__start__' ? 'Start' : fromId,
          shape: fromId === '__start__' ? 'circle' : 'round',
        });
        upsertNode({
          id: toId,
          label: toId === '__end__' ? 'End' : toId,
          shape: toId === '__end__' ? 'circle' : 'round',
        });
        edges.push({ from: fromId, to: toId, label: stEdge[3]?.trim() });
        continue;
      }
    }

    // Flowchart edge parsing (supports chained edges A --> B --> C and labels -->|lbl| or -- lbl -->)
    const edgeRe = /(--+>|\.-+>|-\.+->|==+>|---)(?:\|([^|]+)\|)?/g;
    // Normalize `-- label -->` into `-->|label|`
    const normalized = line.replace(/--\s+([^->\n]+?)\s+-->/g, '-->|$1|');
    const matches = Array.from(normalized.matchAll(edgeRe));

    if (matches.length > 0) {
      const segments: string[] = [];
      let lastPos = 0;
      for (const m of matches) {
        const idx = m.index ?? 0;
        segments.push(normalized.slice(lastPos, idx).trim());
        lastPos = idx + m[0].length;
      }
      segments.push(normalized.slice(lastPos).trim());

      for (let k = 0; k < matches.length; k++) {
        const leftRaw = segments[k];
        const rightRaw = segments[k + 1];
        if (!leftRaw || !rightRaw) continue;
        const leftNode = parseNodeSpec(leftRaw);
        const rightNode = parseNodeSpec(rightRaw);
        upsertNode(leftNode);
        upsertNode(rightNode);
        const arrow = matches[k]![1]!;
        const label = matches[k]![2]?.trim();
        edges.push({
          from: leftNode.id,
          to: rightNode.id,
          label,
          dashed: arrow.includes('.'),
          thick: arrow.includes('='),
        });
      }
    } else if (/^[A-Za-z0-9_.-]+\s*[[({]/.test(line)) {
      upsertNode(parseNodeSpec(line.replace(/;$/, '')));
    }
  }

  if (nodeMap.size === 0) return null;
  return {
    kind: 'flowchart',
    direction,
    nodes: Array.from(nodeMap.values()),
    edges,
  };
}

function FlowchartSvg({ parsed }: { parsed: ParsedFlowchart }) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const layout = useMemo(() => {
    const isHorizontal = parsed.direction === 'LR' || parsed.direction === 'RL';
    const isReversed = parsed.direction === 'BT' || parsed.direction === 'RL';

    // Compute topological layers (cycle-safe BFS)
    const inDeg = new Map<string, number>();
    const outgoing = new Map<string, string[]>();
    for (const n of parsed.nodes) {
      inDeg.set(n.id, 0);
      outgoing.set(n.id, []);
    }
    for (const e of parsed.edges) {
      outgoing.get(e.from)?.push(e.to);
      inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
    }

    const rank = new Map<string, number>();
    const queue: string[] = [];
    for (const n of parsed.nodes) {
      if ((inDeg.get(n.id) ?? 0) === 0) {
        rank.set(n.id, 0);
        queue.push(n.id);
      }
    }
    if (queue.length === 0 && parsed.nodes[0]) {
      rank.set(parsed.nodes[0].id, 0);
      queue.push(parsed.nodes[0].id);
    }

    let safety = 0;
    const maxSteps = parsed.nodes.length * (parsed.edges.length + 2) + 20;
    while (queue.length > 0 && safety++ < maxSteps) {
      const cur = queue.shift()!;
      const curRank = rank.get(cur) ?? 0;
      for (const next of outgoing.get(cur) ?? []) {
        const nextRank = Math.min(parsed.nodes.length, curRank + 1);
        if ((rank.get(next) ?? -1) < nextRank) {
          rank.set(next, nextRank);
          queue.push(next);
        }
      }
    }
    for (const n of parsed.nodes) {
      if (!rank.has(n.id)) rank.set(n.id, 0);
    }

    const maxRank = Math.max(0, ...Array.from(rank.values()));
    const layers = new Map<number, FlowNode[]>();
    for (const n of parsed.nodes) {
      const r = isReversed ? maxRank - (rank.get(n.id) ?? 0) : (rank.get(n.id) ?? 0);
      const arr = layers.get(r) ?? [];
      arr.push(n);
      layers.set(r, arr);
    }

    const pad = 28;
    const nodeH = 40;
    const gapMain = isHorizontal ? 70 : 54;
    const gapCross = isHorizontal ? 26 : 30;

    const nodeDims = new Map<string, { w: number; h: number }>();
    for (const n of parsed.nodes) {
      const w = Math.max(92, Math.min(220, n.label.length * 7.6 + 30));
      const h = n.shape === 'diamond' ? 50 : n.shape === 'circle' ? 46 : nodeH;
      nodeDims.set(n.id, { w, h });
    }

    const coords = new Map<string, { x: number; y: number; w: number; h: number }>();
    const layerIndices = Array.from(layers.keys()).sort((a, b) => a - b);

    // Compute layer sizes to center cross axis
    const layerCrossSizes = new Map<number, number>();
    let maxCross = 0;
    for (const li of layerIndices) {
      const items = layers.get(li)!;
      const totalCross =
        items.reduce((acc, n) => acc + (isHorizontal ? nodeDims.get(n.id)!.h : nodeDims.get(n.id)!.w), 0) +
        Math.max(0, items.length - 1) * gapCross;
      layerCrossSizes.set(li, totalCross);
      maxCross = Math.max(maxCross, totalCross);
    }

    let mainCursor = pad;
    for (const li of layerIndices) {
      const items = layers.get(li)!;
      const layerCross = layerCrossSizes.get(li)!;
      let crossCursor = pad + (maxCross - layerCross) / 2;
      let layerMaxMain = 0;

      for (const n of items) {
        const d = nodeDims.get(n.id)!;
        if (isHorizontal) {
          coords.set(n.id, { x: mainCursor, y: crossCursor, w: d.w, h: d.h });
          crossCursor += d.h + gapCross;
          layerMaxMain = Math.max(layerMaxMain, d.w);
        } else {
          coords.set(n.id, { x: crossCursor, y: mainCursor, w: d.w, h: d.h });
          crossCursor += d.w + gapCross;
          layerMaxMain = Math.max(layerMaxMain, d.h);
        }
      }
      mainCursor += layerMaxMain + gapMain;
    }

    const width = Math.max(320, (isHorizontal ? mainCursor - gapMain + pad : maxCross + pad * 2));
    const height = Math.max(140, (isHorizontal ? maxCross + pad * 2 : mainCursor - gapMain + pad));

    return { coords, width, height, isHorizontal };
  }, [parsed]);

  const markerId = useMemo(() => `mermaid-arrow-${Math.random().toString(36).slice(2, 8)}`, []);

  return (
    <div style={{ overflowX: 'auto', padding: '10px 8px', background: 'var(--code-bg)', borderRadius: 8 }}>
      <svg
        width="100%"
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        style={{ display: 'block', minWidth: Math.min(layout.width, 520), maxHeight: 420 }}
        role="img"
        aria-label="Mermaid flowchart diagram"
      >
        <defs>
          <marker
            id={markerId}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--muted)" />
          </marker>
        </defs>

        {/* Edges */}
        {parsed.edges.map((edge, idx) => {
          const from = layout.coords.get(edge.from);
          const to = layout.coords.get(edge.to);
          if (!from || !to) return null;

          let x1: number, y1: number, x2: number, y2: number, d: string;
          if (layout.isHorizontal) {
            const goingRight = to.x >= from.x;
            x1 = goingRight ? from.x + from.w : from.x;
            y1 = from.y + from.h / 2;
            x2 = goingRight ? to.x : to.x + to.w;
            y2 = to.y + to.h / 2;
            const mx = (x1 + x2) / 2;
            d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
          } else {
            const goingDown = to.y >= from.y;
            x1 = from.x + from.w / 2;
            y1 = goingDown ? from.y + from.h : from.y;
            x2 = to.x + to.w / 2;
            y2 = goingDown ? to.y : to.y + to.h;
            const my = (y1 + y2) / 2;
            d = `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
          }

          const highlighted = hoveredId === edge.from || hoveredId === edge.to;
          const lx = (x1 + x2) / 2;
          const ly = (y1 + y2) / 2;

          return (
            <g key={idx}>
              <path
                d={d}
                fill="none"
                stroke={highlighted ? 'var(--accent)' : 'var(--muted)'}
                strokeWidth={edge.thick ? 2.4 : highlighted ? 2 : 1.5}
                strokeDasharray={edge.dashed ? '5 4' : undefined}
                markerEnd={`url(#${markerId})`}
              />
              {edge.label && (
                <g transform={`translate(${lx}, ${ly})`}>
                  <rect
                    x={-(edge.label.length * 3.5 + 8)}
                    y={-10}
                    width={edge.label.length * 7 + 16}
                    height={20}
                    rx={5}
                    fill="var(--surface)"
                    stroke="var(--border)"
                    strokeWidth={1}
                  />
                  <text
                    textAnchor="middle"
                    dominantBaseline="central"
                    fontSize={10.5}
                    fill="var(--text-2)"
                    fontFamily="var(--sans)"
                  >
                    {edge.label}
                  </text>
                </g>
              )}
            </g>
          );
        })}

        {/* Nodes */}
        {parsed.nodes.map(node => {
          const box = layout.coords.get(node.id);
          if (!box) return null;
          const active = hoveredId === node.id;
          const cx = box.x + box.w / 2;
          const cy = box.y + box.h / 2;

          return (
            <g
              key={node.id}
              onMouseEnter={() => setHoveredId(node.id)}
              onMouseLeave={() => setHoveredId(null)}
              style={{ cursor: 'default' }}
            >
              {node.shape === 'diamond' ? (
                <polygon
                  points={`${cx},${box.y} ${box.x + box.w},${cy} ${cx},${box.y + box.h} ${box.x},${cy}`}
                  fill={active ? 'var(--accent-soft)' : 'var(--surface)'}
                  stroke={active ? 'var(--accent)' : 'var(--border)'}
                  strokeWidth={active ? 2 : 1.5}
                />
              ) : node.shape === 'circle' ? (
                <ellipse
                  cx={cx}
                  cy={cy}
                  rx={box.w / 2}
                  ry={box.h / 2}
                  fill={active ? 'var(--accent-soft)' : 'var(--surface)'}
                  stroke={active ? 'var(--accent)' : 'var(--accent)'}
                  strokeWidth={active ? 2.2 : 1.6}
                />
              ) : (
                <rect
                  x={box.x}
                  y={box.y}
                  width={box.w}
                  height={box.h}
                  rx={node.shape === 'stadium' ? box.h / 2 : node.shape === 'round' ? 11 : 6}
                  fill={active ? 'var(--accent-soft)' : 'var(--surface)'}
                  stroke={active ? 'var(--accent)' : 'var(--border)'}
                  strokeWidth={active ? 2 : 1.5}
                />
              )}
              <text
                x={cx}
                y={cy}
                textAnchor="middle"
                dominantBaseline="central"
                fontSize={12}
                fontWeight={550}
                fill="var(--text)"
                fontFamily="var(--sans)"
              >
                {node.label.length > 26 ? `${node.label.slice(0, 24)}…` : node.label}
              </text>
              <title>{node.label}</title>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function SequenceSvg({ parsed }: { parsed: ParsedSequence }) {
  const colW = 148;
  const padX = 26;
  const topY = 18;
  const boxH = 34;
  const rowH = 42;
  const width = Math.max(320, padX * 2 + parsed.participants.length * colW);
  const lifelineTop = topY + boxH;
  const lifelineBottom = lifelineTop + Math.max(1, parsed.messages.length) * rowH + 22;
  const height = lifelineBottom + boxH + 18;
  const markerId = useMemo(() => `seq-arrow-${Math.random().toString(36).slice(2, 8)}`, []);

  const xByParticipant = new Map<string, number>();
  parsed.participants.forEach((p, idx) => {
    xByParticipant.set(p.id, padX + idx * colW + colW / 2);
  });

  return (
    <div style={{ overflowX: 'auto', padding: '10px 8px', background: 'var(--code-bg)', borderRadius: 8 }}>
      <svg
        width="100%"
        viewBox={`0 0 ${width} ${height}`}
        style={{ display: 'block', minWidth: Math.min(width, 480), maxHeight: 420 }}
        role="img"
        aria-label="Mermaid sequence diagram"
      >
        <defs>
          <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--info)" />
          </marker>
        </defs>

        {/* Lifelines & Participant Boxes */}
        {parsed.participants.map(p => {
          const cx = xByParticipant.get(p.id)!;
          const bw = Math.min(124, Math.max(76, p.label.length * 7.6 + 24));
          return (
            <g key={p.id}>
              <line
                x1={cx}
                y1={lifelineTop}
                x2={cx}
                y2={lifelineBottom}
                stroke="var(--border)"
                strokeWidth={1.3}
                strokeDasharray="4 4"
              />
              {[topY, lifelineBottom].map((yPos, bIdx) => (
                <g key={bIdx}>
                  <rect
                    x={cx - bw / 2}
                    y={yPos}
                    width={bw}
                    height={boxH}
                    rx={7}
                    fill="var(--surface)"
                    stroke="var(--border)"
                    strokeWidth={1.5}
                  />
                  <text
                    x={cx}
                    y={yPos + boxH / 2}
                    textAnchor="middle"
                    dominantBaseline="central"
                    fontSize={11.5}
                    fontWeight={600}
                    fill="var(--text)"
                    fontFamily="var(--sans)"
                  >
                    {p.label.length > 16 ? `${p.label.slice(0, 14)}…` : p.label}
                  </text>
                </g>
              ))}
            </g>
          );
        })}

        {/* Messages */}
        {parsed.messages.map((m, idx) => {
          const x1 = xByParticipant.get(m.from);
          const x2 = xByParticipant.get(m.to);
          if (x1 === undefined || x2 === undefined) return null;
          const y = lifelineTop + 26 + idx * rowH;
          const isSelf = x1 === x2;
          return (
            <g key={idx}>
              {isSelf ? (
                <path
                  d={`M ${x1} ${y - 6} H ${x1 + 36} V ${y + 12} H ${x1 + 2}`}
                  fill="none"
                  stroke="var(--info)"
                  strokeWidth={1.6}
                  strokeDasharray={m.dashed ? '4 3' : undefined}
                  markerEnd={`url(#${markerId})`}
                />
              ) : (
                <line
                  x1={x1}
                  y1={y}
                  x2={x2}
                  y2={y}
                  stroke="var(--info)"
                  strokeWidth={1.6}
                  strokeDasharray={m.dashed ? '4 3' : undefined}
                  markerEnd={`url(#${markerId})`}
                />
              )}
              {m.label && (
                <text
                  x={isSelf ? x1 + 42 : (x1 + x2) / 2}
                  y={y - 7}
                  textAnchor={isSelf ? 'start' : 'middle'}
                  fontSize={11}
                  fill="var(--text-2)"
                  fontFamily="var(--sans)"
                >
                  {m.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function MermaidDiagramCard({ code, title, className }: MermaidDiagramCardProps) {
  const parsed = useMemo(() => parseMermaidDiagram(code), [code]);
  const [view, setView] = useState<'diagram' | 'source'>(parsed ? 'diagram' : 'source');
  const [copied, handleCopy] = useCopyText(code);

  const kindLabel = parsed
    ? parsed.kind === 'sequence'
      ? 'Mermaid · Sequence'
      : `Mermaid · Flowchart ${parsed.direction}`
    : 'Mermaid Source';

  return (
    <div
      className={className}
      style={{
        border: '1px solid var(--border)',
        borderRadius: 10,
        background: 'var(--surface)',
        overflow: 'hidden',
        margin: '8px 0',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '7px 11px',
          borderBottom: '1px solid var(--border-soft)',
          background: 'var(--surface-alt)',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, fontWeight: 600, color: 'var(--text)' }}>
          <SparklesIcon size={13} />
          <span>{title || kindLabel}</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {parsed && (
            <div className="segmented-control" style={{ padding: 2, borderRadius: 7 }}>
              <button
                type="button"
                className={`btn tiny${view === 'diagram' ? ' primary' : ' subtle'}`}
                style={{ padding: '2px 8px', fontSize: 11, border: 'none' }}
                onClick={() => setView('diagram')}
              >
                Diagram
              </button>
              <button
                type="button"
                className={`btn tiny${view === 'source' ? ' primary' : ' subtle'}`}
                style={{ padding: '2px 8px', fontSize: 11, border: 'none' }}
                onClick={() => setView('source')}
              >
                Source
              </button>
            </div>
          )}

          <button type="button" className="btn subtle tiny" style={{ padding: '3px 8px', fontSize: 11 }} onClick={handleCopy}>
            <CopyIcon size={12} /> {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>

      <div style={{ padding: 8 }}>
        {view === 'diagram' && parsed ? (
          parsed.kind === 'flowchart' ? (
            <FlowchartSvg parsed={parsed} />
          ) : (
            <SequenceSvg parsed={parsed} />
          )
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {!parsed && (
              <div style={{ fontSize: 11.5, color: 'var(--muted)', padding: '2px 4px' }}>
                Showing Mermaid source (preview supports flowchart/graph, sequenceDiagram, and stateDiagram).
              </div>
            )}
            <HighlightedCode code={code} language="plain" showLineNumbers />
          </div>
        )}
      </div>
    </div>
  );
}

// ===========================================================================
// 3. MathBlock (Zero-Dep Typographic LaTeX Renderer)
// ===========================================================================

export interface MathBlockProps {
  tex: string;
  inline?: boolean;
  className?: string;
}

const LATEX_SYMBOLS: Record<string, string> = {
  // Lowercase Greek
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
  rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
  phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  // Uppercase Greek
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  // Operators & Relations
  pm: '±', mp: '∓', times: '×', div: '÷', cdot: '·', circ: '∘', bullet: '•',
  ast: '∗', star: '⋆', oplus: '⊕', otimes: '⊗',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈',
  equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝',
  ll: '≪', gg: '≫',
  // Set & Logic
  in: '∈', notin: '∉', ni: '∋', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
  cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅', setminus: '∖',
  forall: '∀', exists: '∃', nexists: '∄', neg: '¬', lnot: '¬', land: '∧', lor: '∨',
  therefore: '∴', because: '∵', top: '⊤', bot: '⊥',
  // Calculus & Big Ops
  sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
  partial: '∂', nabla: '∇', infty: '∞', aleph: 'ℵ', hbar: 'ℏ', ell: 'ℓ',
  // Arrows
  to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⇔', implies: '⇒',
  mapsto: '↦', uparrow: '↑', downarrow: '↓', updownarrow: '↕',
  // Delimiters & Ellipses
  langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
  dots: '…', ldots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱',
  quad: ' ', qquad: '  ', ',': ' ', ';': ' ', '!': '', ' ': ' ',
  '%': '%', '{': '{', '}': '}', '_': '_', '&': '&', '#': '#', '$': '$',
};

const BLACKBOARD_BOLD: Record<string, string> = {
  R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', E: '𝔼', P: 'ℙ', F: '𝔽', H: 'ℍ',
};

function readBalancedGroup(src: string, start: number): { content: string; end: number } {
  if (src[start] === '{') {
    let depth = 1;
    let i = start + 1;
    while (i < src.length && depth > 0) {
      if (src[i] === '\\' && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (src[i] === '{') depth++;
      else if (src[i] === '}') depth--;
      i++;
    }
    return { content: src.slice(start + 1, Math.max(start + 1, i - 1)), end: i };
  }
  if (src[start] === '\\') {
    const m = src.slice(start).match(/^\\([a-zA-Z]+|.)/);
    if (m) return { content: m[0], end: start + m[0].length };
  }
  return { content: src[start] ?? '', end: Math.min(src.length, start + 1) };
}

const MAX_TEX_DEPTH = 24;

function renderTexNodes(src: string, keyPrefix = 'm', depth = 0): React.ReactNode[] {
  if (depth > MAX_TEX_DEPTH) {
    return [<React.Fragment key={`${keyPrefix}-max`}>{src}</React.Fragment>];
  }
  const nodes: React.ReactNode[] = [];
  let i = 0;
  let k = 0;
  const nextKey = () => `${keyPrefix}-${k++}`;

  while (i < src.length) {
    const ch = src[i]!;

    if (ch === '^' || ch === '_') {
      const isSup = ch === '^';
      i++;
      while (i < src.length && src[i] === ' ') i++;
      const grp = readBalancedGroup(src, i);
      i = grp.end;
      const children = renderTexNodes(grp.content, nextKey(), depth + 1);
      nodes.push(
        isSup ? (
          <sup key={nextKey()} style={{ fontSize: '0.72em', lineHeight: 0 }}>
            {children}
          </sup>
        ) : (
          <sub key={nextKey()} style={{ fontSize: '0.72em', lineHeight: 0 }}>
            {children}
          </sub>
        ),
      );
      continue;
    }

    if (ch === '{') {
      const grp = readBalancedGroup(src, i);
      i = grp.end;
      nodes.push(<React.Fragment key={nextKey()}>{renderTexNodes(grp.content, nextKey(), depth + 1)}</React.Fragment>);
      continue;
    }

    if (ch === '\\') {
      const rest = src.slice(i);
      if (rest.startsWith('\\\\')) {
        nodes.push(<br key={nextKey()} />);
        i += 2;
        continue;
      }
      const cmdMatch = rest.match(/^\\([a-zA-Z]+|[^a-zA-Z])/);
      if (!cmdMatch) {
        i++;
        continue;
      }
      const cmd = cmdMatch[1]!;
      i += cmdMatch[0].length;

      // Skip layout sizing prefixes
      if (cmd === 'left' || cmd === 'right' || cmd === 'big' || cmd === 'Big' || cmd === 'bigg' || cmd === 'displaystyle') {
        continue;
      }

      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
        while (i < src.length && src[i] === ' ') i++;
        const num = readBalancedGroup(src, i);
        i = num.end;
        while (i < src.length && src[i] === ' ') i++;
        const den = readBalancedGroup(src, i);
        i = den.end;
        nodes.push(
          <span
            key={nextKey()}
            style={{
              display: 'inline-flex',
              flexDirection: 'column',
              alignItems: 'center',
              verticalAlign: 'middle',
              margin: '0 3px',
              lineHeight: 1.15,
              fontSize: '0.88em',
            }}
          >
            <span style={{ padding: '0 3px', borderBottom: '1px solid currentColor' }}>
              {renderTexNodes(num.content, nextKey(), depth + 1)}
            </span>
            <span style={{ padding: '1px 3px 0' }}>{renderTexNodes(den.content, nextKey(), depth + 1)}</span>
          </span>,
        );
        continue;
      }

      if (cmd === 'sqrt') {
        let rootIdx: string | null = null;
        while (i < src.length && src[i] === ' ') i++;
        if (src[i] === '[') {
          const close = src.indexOf(']', i + 1);
          if (close !== -1) {
            rootIdx = src.slice(i + 1, close);
            i = close + 1;
          }
        }
        while (i < src.length && src[i] === ' ') i++;
        const rad = readBalancedGroup(src, i);
        i = rad.end;
        nodes.push(
          <span key={nextKey()} style={{ display: 'inline-flex', alignItems: 'baseline', margin: '0 2px' }}>
            {rootIdx && <sup style={{ fontSize: '0.65em', marginRight: -2 }}>{rootIdx}</sup>}
            <span aria-hidden="true">√</span>
            <span style={{ borderTop: '1px solid currentColor', padding: '0 2px' }}>
              {renderTexNodes(rad.content, nextKey(), depth + 1)}
            </span>
          </span>,
        );
        continue;
      }

      if (cmd === 'text' || cmd === 'mathrm' || cmd === 'operatorname') {
        while (i < src.length && src[i] === ' ') i++;
        const grp = readBalancedGroup(src, i);
        i = grp.end;
        nodes.push(
          <span key={nextKey()} style={{ fontStyle: 'normal', fontFamily: 'var(--sans)', fontSize: '0.92em' }}>
            {grp.content}
          </span>,
        );
        continue;
      }

      if (cmd === 'mathbf' || cmd === 'boldsymbol') {
        while (i < src.length && src[i] === ' ') i++;
        const grp = readBalancedGroup(src, i);
        i = grp.end;
        nodes.push(
          <strong key={nextKey()} style={{ fontStyle: 'normal' }}>
            {renderTexNodes(grp.content, nextKey(), depth + 1)}
          </strong>,
        );
        continue;
      }

      if (cmd === 'mathbb') {
        while (i < src.length && src[i] === ' ') i++;
        const grp = readBalancedGroup(src, i);
        i = grp.end;
        const mapped = grp.content
          .split('')
          .map(c => BLACKBOARD_BOLD[c] ?? c)
          .join('');
        nodes.push(
          <span key={nextKey()} style={{ fontStyle: 'normal', fontWeight: 600 }}>
            {mapped}
          </span>,
        );
        continue;
      }

      if (cmd === 'hat' || cmd === 'bar' || cmd === 'vec' || cmd === 'tilde' || cmd === 'overline') {
        while (i < src.length && src[i] === ' ') i++;
        const grp = readBalancedGroup(src, i);
        i = grp.end;
        const accent =
          cmd === 'hat' ? '\u0302' : cmd === 'bar' ? '\u0304' : cmd === 'vec' ? '\u20D7' : cmd === 'tilde' ? '\u0303' : '';
        nodes.push(
          <span
            key={nextKey()}
            style={cmd === 'overline' ? { textDecoration: 'overline' } : undefined}
          >
            {renderTexNodes(grp.content, nextKey(), depth + 1)}
            {accent}
          </span>,
        );
        continue;
      }

      if (cmd in LATEX_SYMBOLS) {
        nodes.push(<React.Fragment key={nextKey()}>{LATEX_SYMBOLS[cmd]}</React.Fragment>);
        continue;
      }

      // Standard trig/math functions rendered upright
      if (['sin', 'cos', 'tan', 'log', 'ln', 'exp', 'lim', 'max', 'min', 'arg', 'det', 'dim', 'Pr'].includes(cmd)) {
        nodes.push(
          <span key={nextKey()} style={{ fontStyle: 'normal', marginRight: 2 }}>
            {cmd}
          </span>,
        );
        continue;
      }

      nodes.push(<React.Fragment key={nextKey()}>{cmd}</React.Fragment>);
      continue;
    }

    // Plain character
    let j = i + 1;
    while (j < src.length && !['\\', '^', '_', '{', '}'].includes(src[j]!)) {
      j++;
    }
    const chunk = src.slice(i, j).replace(/-/g, '−');
    nodes.push(<React.Fragment key={nextKey()}>{chunk}</React.Fragment>);
    i = j;
  }

  return nodes;
}

export function MathBlock({ tex, inline = false, className }: MathBlockProps) {
  const [copied, handleCopy] = useCopyText(tex);
  const rendered = useMemo(() => renderTexNodes(tex.trim()), [tex]);

  const mathFont = "'Cambria Math', 'STIX Two Math', 'Times New Roman', Georgia, serif";

  if (inline) {
    return (
      <span
        role="math"
        aria-label={tex}
        className={className}
        style={{
          fontFamily: mathFont,
          fontStyle: 'italic',
          fontSize: '1.05em',
          padding: '0 2px',
          color: 'var(--text)',
        }}
      >
        {rendered}
      </span>
    );
  }

  return (
    <div
      role="math"
      aria-label={tex}
      className={className}
      style={{
        position: 'relative',
        margin: '10px 0',
        padding: '14px 36px 14px 16px',
        borderRadius: 10,
        background: 'var(--surface-alt)',
        border: '1px solid var(--border-soft)',
        textAlign: 'center',
        overflowX: 'auto',
        fontFamily: mathFont,
        fontStyle: 'italic',
        fontSize: '1.18em',
        lineHeight: 1.6,
        color: 'var(--text)',
      }}
    >
      <div>{rendered}</div>
      <button
        type="button"
        title="Copy LaTeX source"
        aria-label="Copy LaTeX source"
        onClick={handleCopy}
        className="icon-btn"
        style={{
          position: 'absolute',
          top: 6,
          right: 6,
          padding: '3px 6px',
          fontSize: 10.5,
          fontStyle: 'normal',
          fontFamily: 'var(--sans)',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
        }}
      >
        <CopyIcon size={11} />
        {copied && <span>Copied</span>}
      </button>
    </div>
  );
}

// ===========================================================================
// 4. SandboxedHtmlArtifact (Strictly Isolated Generative UI Widget)
// ===========================================================================

export interface SandboxedHtmlArtifactProps {
  html: string;
  title?: string;
  height?: number;
  className?: string;
}

const ARTIFACT_SECURITY_HEAD_TAGS = [
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none';" />`,
  `<meta http-equiv="x-dns-prefetch-control" content="off" />`,
].join('\n');

export function prepareSandboxedSrcDoc(html: string): string {
  // Strip attacker-supplied <meta> (e.g. refresh/CSP overrides) and network-hint <link> tags
  const sanitized = html
    .trim()
    .replace(/<meta\b[^>]*>/gi, '')
    .replace(/<link\b[^>]*\brel\s*=\s*['"]?(?:dns-prefetch|preconnect|prefetch|preload|prerender|modulepreload)[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '');

  if (/^<!doctype\s+html/i.test(sanitized) || /^<html[\s>]/i.test(sanitized)) {
    if (/<head[\s>]/i.test(sanitized)) {
      return sanitized.replace(/<head([^>]*)>/i, `<head$1>\n${ARTIFACT_SECURITY_HEAD_TAGS}\n`);
    }
    if (/<html([^>]*)>/i.test(sanitized)) {
      return sanitized.replace(/<html([^>]*)>/i, `<html$1>\n<head>\n${ARTIFACT_SECURITY_HEAD_TAGS}\n</head>\n`);
    }
    return `<!doctype html>\n<html>\n<head>\n${ARTIFACT_SECURITY_HEAD_TAGS}\n</head>\n${sanitized}`;
  }
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
${ARTIFACT_SECURITY_HEAD_TAGS}
<style>
  html, body {
    margin: 0;
    padding: 12px;
    font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    box-sizing: border-box;
  }
  *, *::before, *::after { box-sizing: inherit; }
</style>
</head>
<body>
${sanitized}
</body>
</html>`;
}

export function SandboxedHtmlArtifact({
  html,
  title = 'Interactive Widget',
  height = 360,
  className,
}: SandboxedHtmlArtifactProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [previewArmed, setPreviewArmed] = useState(false);
  const [copied, handleCopy] = useCopyText(html);

  const srcDoc = useMemo(() => prepareSandboxedSrcDoc(html), [html]);
  const frameHeight = expanded ? Math.max(580, height * 1.7) : height;

  return (
    <div
      className={className}
      style={{
        border: '1px solid var(--border)',
        borderRadius: 11,
        background: 'var(--surface)',
        overflow: 'hidden',
        margin: '10px 0',
      }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '8px 11px',
          borderBottom: collapsed ? 'none' : '1px solid var(--border-soft)',
          background: 'var(--surface-alt)',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <button
            type="button"
            className="icon-btn"
            aria-label={collapsed ? 'Expand widget' : 'Collapse widget'}
            onClick={() => setCollapsed(prev => !prev)}
            style={{ padding: 2 }}
          >
            {collapsed ? <ChevronRightIcon size={13} /> : <ChevronDownIcon size={13} />}
          </button>
          <span style={{ fontSize: 12.5, fontWeight: 650, color: 'var(--text)' }}>{title}</span>
          <span className="badge allow" style={{ fontSize: 10 }}>
            Sandboxed · Offline
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {!collapsed && !showSource && previewArmed && (
            <button
              type="button"
              className="btn subtle tiny"
              style={{ padding: '2px 8px', fontSize: 11 }}
              onClick={() => setExpanded(prev => !prev)}
            >
              {expanded ? 'Compact' : 'Expand'}
            </button>
          )}
          {!collapsed && (
            <button
              type="button"
              className="btn subtle tiny"
              style={{ padding: '2px 8px', fontSize: 11 }}
              onClick={() => setShowSource(prev => !prev)}
            >
              {showSource ? 'Preview' : 'View Source'}
            </button>
          )}
          <button
            type="button"
            className="btn subtle tiny"
            style={{ padding: '2px 8px', fontSize: 11 }}
            onClick={handleCopy}
          >
            <CopyIcon size={11} /> {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>

      {/* Warning banner */}
      {!collapsed && !showSource && (
        <div
          style={{
            padding: '5px 11px',
            fontSize: 11,
            color: 'var(--muted)',
            background: 'var(--surface)',
            borderBottom: '1px solid var(--border-soft)',
          }}
        >
          Model-generated preview (network blocked) — never enter credentials or secrets here.
        </div>
      )}

      {/* Body */}
      {!collapsed &&
        (showSource ? (
          <div style={{ padding: 8 }}>
            <HighlightedCode code={html} language="html" showLineNumbers maxHeight={frameHeight} />
          </div>
        ) : !previewArmed ? (
          <div
            style={{
              padding: '22px 16px',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 10,
              background: 'var(--surface)',
              textAlign: 'center',
            }}
          >
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>
              Click to render this isolated offline HTML artifact, or inspect its source first.
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn primary tiny"
                onClick={() => setPreviewArmed(true)}
              >
                Render Preview
              </button>
              <button
                type="button"
                className="btn subtle tiny"
                onClick={() => setShowSource(true)}
              >
                Inspect Source
              </button>
            </div>
          </div>
        ) : (
          <iframe
            title={title}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            style={{
              width: '100%',
              height: frameHeight,
              border: 'none',
              display: 'block',
              background: '#ffffff',
            }}
          />
        ))}
    </div>
  );
}

// ===========================================================================
// 5. LcsDiffBlock (Client-Side LCS Hunk Diff Renderer w/ Batch edits[])
// ===========================================================================

export interface DiffEditItem {
  oldText?: string;
  newText?: string;
  oldString?: string;
  newString?: string;
  label?: string;
}

export interface DiffLine {
  kind: 'context' | 'add' | 'del';
  text: string;
  oldLineNo: number | null;
  newLineNo: number | null;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface LcsDiffBlockProps {
  oldText: string;
  newText: string;
  filePath?: string;
  edits?: DiffEditItem[];
  contextLines?: number;
  className?: string;
}

const MAX_LCS_CELLS = 1_200_000;

function computeLcsDiffLines(oldText: string, newText: string): DiffLine[] {
  const oldLines = oldText === '' ? [] : oldText.split('\n');
  const newLines = newText === '' ? [] : newText.split('\n');

  // Trim identical leading & trailing lines first for speed
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  const result: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    result.push({ kind: 'context', text: oldLines[i]!, oldLineNo: i + 1, newLineNo: i + 1 });
  }

  const m = midOld.length;
  const n = midNew.length;

  if (m === 0 && n === 0) {
    // Identical texts
  } else if (m === 0) {
    for (let j = 0; j < n; j++) {
      result.push({ kind: 'add', text: midNew[j]!, oldLineNo: null, newLineNo: prefix + j + 1 });
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i++) {
      result.push({ kind: 'del', text: midOld[i]!, oldLineNo: prefix + i + 1, newLineNo: null });
    }
  } else if (m * n > MAX_LCS_CELLS) {
    // Guard against huge inputs blocking the main thread
    for (let i = 0; i < m; i++) {
      result.push({ kind: 'del', text: midOld[i]!, oldLineNo: prefix + i + 1, newLineNo: null });
    }
    for (let j = 0; j < n; j++) {
      result.push({ kind: 'add', text: midNew[j]!, oldLineNo: null, newLineNo: prefix + j + 1 });
    }
  } else {
    // Classic bottom-up LCS DP table using flat Int32Array
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      const lineA = midOld[i]!;
      for (let j = n - 1; j >= 0; j--) {
        if (lineA === midNew[j]!) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        result.push({
          kind: 'context',
          text: midOld[i]!,
          oldLineNo: prefix + i + 1,
          newLineNo: prefix + j + 1,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        result.push({
          kind: 'del',
          text: midOld[i]!,
          oldLineNo: prefix + i + 1,
          newLineNo: null,
        });
        i++;
      } else {
        result.push({
          kind: 'add',
          text: midNew[j]!,
          oldLineNo: null,
          newLineNo: prefix + j + 1,
        });
        j++;
      }
    }
    while (i < m) {
      result.push({ kind: 'del', text: midOld[i]!, oldLineNo: prefix + i + 1, newLineNo: null });
      i++;
    }
    while (j < n) {
      result.push({ kind: 'add', text: midNew[j]!, oldLineNo: null, newLineNo: prefix + j + 1 });
      j++;
    }
  }

  for (let s = 0; s < suffix; s++) {
    const oldIdx = oldLines.length - suffix + s;
    const newIdx = newLines.length - suffix + s;
    result.push({
      kind: 'context',
      text: oldLines[oldIdx]!,
      oldLineNo: oldIdx + 1,
      newLineNo: newIdx + 1,
    });
  }

  return result;
}

function buildHunks(lines: DiffLine[], contextLines: number): DiffHunk[] {
  const changedIndices: number[] = [];
  lines.forEach((l, idx) => {
    if (l.kind !== 'context') changedIndices.push(idx);
  });
  if (changedIndices.length === 0) return [];

  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(lines.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  return ranges.map(([start, end]) => {
    const slice = lines.slice(start, end + 1);
    const firstOld = slice.find(l => l.oldLineNo !== null)?.oldLineNo ?? 1;
    const firstNew = slice.find(l => l.newLineNo !== null)?.newLineNo ?? 1;
    const oldCount = slice.filter(l => l.kind !== 'add').length;
    const newCount = slice.filter(l => l.kind !== 'del').length;
    return {
      oldStart: firstOld,
      oldCount,
      newStart: firstNew,
      newCount,
      lines: slice,
    };
  });
}

function DiffLinesTable({ lines, hunks, showAll }: { lines: DiffLine[]; hunks: DiffHunk[]; showAll: boolean }) {
  if (!showAll && hunks.length === 0) {
    return (
      <div style={{ padding: '10px 12px', fontSize: 12, color: 'var(--muted)', fontStyle: 'italic' }}>
        No line changes detected.
      </div>
    );
  }

  const renderRow = (line: DiffLine, key: string) => {
    const bg =
      line.kind === 'add'
        ? 'var(--allow-soft)'
        : line.kind === 'del'
          ? 'var(--danger-soft)'
          : 'transparent';
    const signColor =
      line.kind === 'add'
        ? 'var(--allow)'
        : line.kind === 'del'
          ? 'var(--danger)'
          : 'var(--muted)';
    const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';

    return (
      <div
        key={key}
        style={{
          display: 'flex',
          alignItems: 'stretch',
          background: bg,
          fontFamily: 'var(--mono)',
          fontSize: 12,
          lineHeight: '20px',
          minWidth: 'max-content',
        }}
      >
        <span
          style={{
            width: 38,
            padding: '0 6px',
            textAlign: 'right',
            color: 'var(--muted)',
            userSelect: 'none',
            borderRight: '1px solid var(--border-soft)',
            flexShrink: 0,
            opacity: 0.78,
          }}
        >
          {line.oldLineNo ?? ''}
        </span>
        <span
          style={{
            width: 38,
            padding: '0 6px',
            textAlign: 'right',
            color: 'var(--muted)',
            userSelect: 'none',
            borderRight: '1px solid var(--border-soft)',
            flexShrink: 0,
            opacity: 0.78,
          }}
        >
          {line.newLineNo ?? ''}
        </span>
        <span
          style={{
            width: 20,
            textAlign: 'center',
            color: signColor,
            fontWeight: 700,
            userSelect: 'none',
            flexShrink: 0,
          }}
        >
          {sign}
        </span>
        <span
          style={{
            flex: 1,
            paddingRight: 12,
            whiteSpace: 'pre',
            color: 'var(--text)',
          }}
        >
          {line.text || '\u00A0'}
        </span>
      </div>
    );
  };

  if (showAll) {
    return <div>{lines.map((l, idx) => renderRow(l, `all-${idx}`))}</div>;
  }

  return (
    <div>
      {hunks.map((hunk, hIdx) => (
        <div key={hIdx}>
          <div
            style={{
              padding: '3px 10px',
              background: 'var(--info-soft)',
              color: 'var(--info)',
              fontFamily: 'var(--mono)',
              fontSize: 11,
              borderTop: hIdx > 0 ? '1px solid var(--border-soft)' : 'none',
              borderBottom: '1px solid var(--border-soft)',
              userSelect: 'none',
            }}
          >
            @@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@
          </div>
          {hunk.lines.map((l, lIdx) => renderRow(l, `h-${hIdx}-${lIdx}`))}
        </div>
      ))}
    </div>
  );
}

export function LcsDiffBlock({
  oldText,
  newText,
  filePath,
  edits,
  contextLines = 3,
  className,
}: LcsDiffBlockProps) {
  const [showAll, setShowAll] = useState(false);

  const computedSections = useMemo(() => {
    const items: Array<{ label?: string; oldStr: string; newStr: string }> =
      edits && edits.length > 0
        ? edits.map((ed, idx) => ({
            label: ed.label ?? (edits.length > 1 ? `Edit ${idx + 1} of ${edits.length}` : undefined),
            oldStr: ed.oldText ?? ed.oldString ?? '',
            newStr: ed.newText ?? ed.newString ?? '',
          }))
        : [{ oldStr: oldText, newStr: newText }];

    return items.map(item => {
      const lines = computeLcsDiffLines(item.oldStr, item.newStr);
      const hunks = buildHunks(lines, contextLines);
      const added = lines.filter(l => l.kind === 'add').length;
      const removed = lines.filter(l => l.kind === 'del').length;
      const hiddenCount = lines.length - hunks.reduce((acc, h) => acc + h.lines.length, 0);
      return { label: item.label, lines, hunks, added, removed, hiddenCount };
    });
  }, [oldText, newText, edits, contextLines]);

  const totals = useMemo(() => {
    let added = 0;
    let removed = 0;
    let hasHidden = false;
    for (const s of computedSections) {
      added += s.added;
      removed += s.removed;
      if (s.hiddenCount > 0) hasHidden = true;
    }
    return { added, removed, hasHidden };
  }, [computedSections]);

  return (
    <div
      className={className}
      style={{
        border: '1px solid var(--border)',
        borderRadius: 10,
        background: 'var(--code-bg)',
        overflow: 'hidden',
        margin: '6px 0',
      }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '7px 11px',
          background: 'var(--surface-alt)',
          borderBottom: '1px solid var(--border-soft)',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span
            style={{
              fontFamily: 'var(--mono)',
              fontSize: 12,
              fontWeight: 600,
              color: 'var(--text)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {filePath || (computedSections.length > 1 ? `${computedSections.length} edits` : 'Diff')}
          </span>
          <span
            style={{
              fontFamily: 'var(--mono)',
              fontSize: 11,
              fontWeight: 650,
              color: 'var(--allow)',
              background: 'var(--allow-soft)',
              padding: '0 6px',
              borderRadius: 999,
            }}
          >
            +{totals.added}
          </span>
          <span
            style={{
              fontFamily: 'var(--mono)',
              fontSize: 11,
              fontWeight: 650,
              color: 'var(--danger)',
              background: 'var(--danger-soft)',
              padding: '0 6px',
              borderRadius: 999,
            }}
          >
            -{totals.removed}
          </span>
        </div>

        {totals.hasHidden && (
          <button
            type="button"
            className="btn subtle tiny"
            style={{ padding: '2px 8px', fontSize: 11 }}
            onClick={() => setShowAll(prev => !prev)}
          >
            {showAll ? 'Hunks only' : 'Show all lines'}
          </button>
        )}
      </div>

      {/* Diff Sections */}
      <div style={{ overflowX: 'auto' }}>
        {computedSections.map((sec, idx) => (
          <div key={idx}>
            {sec.label && (
              <div
                style={{
                  padding: '4px 10px',
                  fontSize: 11,
                  fontWeight: 650,
                  color: 'var(--text-2)',
                  background: 'var(--surface)',
                  borderTop: idx > 0 ? '1px solid var(--border)' : 'none',
                  borderBottom: '1px solid var(--border-soft)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <span>{sec.label}</span>
                <span style={{ fontFamily: 'var(--mono)', fontSize: 10.5, color: 'var(--muted)' }}>
                  +{sec.added} / -{sec.removed}
                </span>
              </div>
            )}
            <DiffLinesTable lines={sec.lines} hunks={sec.hunks} showAll={showAll} />
          </div>
        ))}
      </div>
    </div>
  );
}
