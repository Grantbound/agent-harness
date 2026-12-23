import React, { useState } from 'react';
import { CopyIcon } from './Icons';
import {
  HighlightedCode,
  LcsDiffBlock,
  MathBlock,
  MermaidDiagramCard,
  SandboxedHtmlArtifact,
  type DiffEditItem,
} from './RichArtifacts';

/**
 * Find the matching closing parenthesis for a Markdown link URL, supporting
 * one level of balanced parentheses such as Wikipedia URLs.
 */
function findMatchingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    } else if (ch === ' ' || ch === '\n') {
      return -1;
    }
  }
  return -1;
}

const LINKABLE_FILE_EXTENSIONS = new Set([
  'md', 'markdown', 'mdx', 'txt', 'srt', 'vtt', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml',
  'py', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'php',
  'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'r', 'ipynb', 'sh', 'bash', 'zsh', 'sql', 'graphql', 'proto', 'prisma',
  'html', 'htm', 'css', 'scss', 'less', 'vue', 'svelte', 'astro', 'xml', 'svg',
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'pdf', 'mp3', 'wav', 'm4a', 'ogg', 'flac', 'mp4',
  'log', 'ini', 'cfg', 'conf', 'env', 'diff', 'patch', 'tf', 'docx', 'xlsx', 'pptx', 'zip', 'tar', 'gz',
]);

const NON_FILE_BRAND_NAMES = new Set([
  'node.js', 'next.js', 'nuxt.js', 'vue.js', 'react.js', 'express.js', 'three.js', 'd3.js',
  'chart.js', 'alpine.js', 'solid.js', 'svelte.js', 'ember.js', 'backbone.js', 'angular.js',
  'p5.js', 'pixi.js', 'anime.js', 'moment.js', 'day.js', 'lodash.js', 'underscore.js',
  'require.js', 'system.js', 'reveal.js', 'pdf.js', 'prism.js', 'highlight.js',
]);

export function normalizeFileLinkCandidate(raw: string): string | null {
  const trimmed = raw.trim().replace(/^["'(<[{]+/, '').replace(/[>"')\]}.,;:!?]+$/, '');
  if (!trimmed || trimmed.length > 260) return null;
  if (/^(?:https?:|mailto:|javascript:|data:|tel:|#)/i.test(trimmed)) return null;
  if (trimmed.includes('@') || trimmed.includes('://') || trimmed.includes('..') || /\s/.test(trimmed)) return null;
  const cleaned = trimmed
    .replace(/^file:\/\//i, '')
    .replace(/#L\d+(?:-L?\d+)?$/i, '')
    .replace(/:\d+(?:-\d+)?(?::\d+)?$/, '')
    .replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.startsWith('.harness/') || cleaned.startsWith('.git/')) {
    return null;
  }
  const lower = cleaned.toLowerCase();
  if (NON_FILE_BRAND_NAMES.has(lower)) return null;
  const lastSegment = cleaned.split('/').pop() ?? '';
  const dotIdx = lastSegment.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === lastSegment.length - 1) return null;
  const stem = lastSegment.slice(0, dotIdx);
  const ext = lastSegment.slice(dotIdx + 1).toLowerCase();
  if (!LINKABLE_FILE_EXTENSIONS.has(ext)) return null;
  // Avoid matching numeric version strings like `1.2` or single-char prose abbreviations
  if (/^\d+(?:\.\d+)*$/.test(stem)) return null;
  if (stem.length < 2 && !cleaned.includes('/')) return null;
  return cleaned;
}

/**
 * Attempt to parse an inline `$...$` LaTeX expression starting at `start` (where `text[start] === '$'`).
 * Strictly rejects currency expressions such as `$100`, `$5.99`, `$50-$75`, `cost $5 and $10`, etc.
 */
function matchInlineMath(text: string, start: number): { end: number; tex: string } | null {
  if (text[start] !== '$') return null;
  // Ignore escaped `\$`, display `$$`, or `$` directly attached to a preceding identifier char
  if (start > 0 && (text[start - 1] === '\\' || text[start - 1] === '$' || /[a-zA-Z0-9_]/.test(text[start - 1]!))) {
    return null;
  }
  const nextChar = text[start + 1];
  if (!nextChar || nextChar === '$' || /\s/.test(nextChar)) {
    return null;
  }

  let close = -1;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\n') return null;
    if (ch === '\\') {
      i++; // skip escaped character
      continue;
    }
    if (ch === '$') {
      // Closing `$` cannot be preceded by whitespace, nor followed by a digit or `$`
      if (/\s/.test(text[i - 1]!)) return null;
      const after = text[i + 1];
      if (after && (after === '$' || /[0-9]/.test(after))) return null;
      close = i;
      break;
    }
  }
  if (close <= start + 1) return null;

  const inner = text.slice(start + 1, close);
  // Reject bare currency / numbers like `$100$`, `$1,200.50$`
  if (/^\d[\d,]*(?:\.\d+)?[kKmMbB%]?$/.test(inner)) return null;
  // Reject prose spans trapped between two currency amounts (e.g. `$10 to $20` without math syntax)
  const hasMathSyntax = /[\\^_={}<>+\-*/|()[\]]/.test(inner);
  if (!hasMathSyntax) {
    // Allow single-variable / short identifier math like `$x$`, `$n$`, `$xy$` but reject multi-word prose
    if (/\s/.test(inner)) return null;
    if (/^\d/.test(inner)) return null;
    if (inner.length > 12) return null;
  } else {
    // Even with punctuation, if it starts with a currency-like amount followed by English words, reject
    if (/^\d[\d,]*(?:\.\d+)?\s+[a-zA-Z]{2,}/.test(inner) && !/[\\^_=<>]/.test(inner)) {
      return null;
    }
  }

  return { end: close + 1, tex: inner };
}

function renderPlainTextSegment(
  segment: string,
  keyBase: () => number,
  onOpenFile?: (filePath: string) => void,
): React.ReactNode[] {
  if (!onOpenFile || !segment) return [segment];
  const out: React.ReactNode[] = [];
  // Match URLs first (to leave untouched / non-file), or candidate relative paths/filenames
  const pattern = /(https?:\/\/[^\s<>()]+|[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|(?<![a-zA-Z0-9_@/:])(?:\.\/)?(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9][a-zA-Z0-9._-]*\.[a-zA-Z0-9]{1,8}(?::\d+(?:-\d+)?)?(?![a-zA-Z0-9_/-]))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(segment)) !== null) {
    const token = m[0];
    const start = m.index;
    const end = start + token.length;
    if (/^https?:\/\//i.test(token) || token.includes('@')) {
      continue;
    }
    const candidate = normalizeFileLinkCandidate(token);
    if (!candidate) continue;
    if (start > last) {
      out.push(segment.slice(last, start));
    }
    out.push(
      <button
        key={keyBase()}
        type="button"
        className="md-file-link"
        data-file-path={candidate}
        title={`Open ${candidate} in artifact / file viewer`}
        onClick={() => onOpenFile(candidate)}
      >
        {token}
      </button>,
    );
    last = end;
  }
  if (last === 0) return [segment];
  if (last < segment.length) out.push(segment.slice(last));
  return out;
}

export function renderInline(text: string, onOpenFile?: (filePath: string) => void): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*|\[([^\]]+)\]\(|\$)/g;
  let cursor = 0;
  let key = 0;
  const nextKey = () => key++;

  while (cursor < text.length) {
    tokenRegex.lastIndex = cursor;
    const match = tokenRegex.exec(text);
    if (!match) {
      nodes.push(...renderPlainTextSegment(text.slice(cursor), nextKey, onOpenFile));
      break;
    }
    if (match.index > cursor) {
      nodes.push(...renderPlainTextSegment(text.slice(cursor, match.index), nextKey, onOpenFile));
    }
    const token = match[0];
    if (token === '$') {
      const mathMatch = matchInlineMath(text, match.index);
      if (mathMatch) {
        nodes.push(<MathBlock key={nextKey()} tex={mathMatch.tex} inline className="md-inline-math" />);
        cursor = mathMatch.end;
      } else {
        nodes.push('$');
        cursor = match.index + 1;
      }
    } else if (token.startsWith('`')) {
      const inner = token.slice(1, -1);
      const fileCandidate = onOpenFile ? normalizeFileLinkCandidate(inner) : null;
      if (fileCandidate && onOpenFile) {
        nodes.push(
          <button
            key={nextKey()}
            type="button"
            className="md-file-link is-code"
            data-file-path={fileCandidate}
            title={`Open ${fileCandidate} in artifact / file viewer`}
            onClick={() => onOpenFile(fileCandidate)}
          >
            <code className="inline-code">{inner}</code>
          </button>,
        );
      } else {
        nodes.push(<code key={nextKey()} className="inline-code">{inner}</code>);
      }
      cursor = match.index + token.length;
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={nextKey()}>{renderInline(token.slice(2, -2), onOpenFile)}</strong>);
      cursor = match.index + token.length;
    } else if (token.startsWith('~~')) {
      nodes.push(<del key={nextKey()}>{renderInline(token.slice(2, -2), onOpenFile)}</del>);
      cursor = match.index + token.length;
    } else if (token.startsWith('*')) {
      nodes.push(<em key={nextKey()}>{renderInline(token.slice(1, -1), onOpenFile)}</em>);
      cursor = match.index + token.length;
    } else if (match[2] !== undefined) {
      const openParenIdx = match.index + token.length - 1;
      const closeParenIdx = findMatchingParen(text, openParenIdx);
      const url = closeParenIdx > openParenIdx ? text.slice(openParenIdx + 1, closeParenIdx) : '';
      if (url && /^https?:\/\//i.test(url)) {
        nodes.push(
          <a key={nextKey()} href={url} target="_blank" rel="noreferrer" className="md-link">
            {match[2]}
          </a>,
        );
        cursor = closeParenIdx + 1;
      } else if (url && onOpenFile) {
        const fileCandidate = normalizeFileLinkCandidate(url);
        if (fileCandidate) {
          nodes.push(
            <button
              key={nextKey()}
              type="button"
              className="md-file-link"
              data-file-path={fileCandidate}
              title={`Open ${fileCandidate} in artifact / file viewer`}
              onClick={() => onOpenFile(fileCandidate)}
            >
              {match[2]}
            </button>,
          );
          cursor = closeParenIdx + 1;
        } else {
          nodes.push(token);
          cursor = match.index + token.length;
        }
      } else {
        nodes.push(token);
        cursor = match.index + token.length;
      }
    } else {
      nodes.push(token);
      cursor = match.index + token.length;
    }
  }

  return nodes;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const handleCopy = () => {
    const finish = (ok: boolean) => {
      setCopyState(ok ? 'copied' : 'failed');
      window.setTimeout(() => setCopyState('idle'), 1500);
    };
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(code).then(
        () => finish(true),
        () => finish(false),
      );
      return;
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = code;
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
  return (
    <div className="code-block">
      <div className="code-block-header">
        <span>{lang || 'code'}</span>
        <button type="button" className="icon-text-btn" onClick={handleCopy}>
          <CopyIcon size={12} /> {copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Copy failed' : 'Copy'}
        </button>
      </div>
      <HighlightedCode code={code} language={lang} className="code md-highlighted-code" />
    </div>
  );
}

function parseFenceInfo(rawInfo: string): { lang: string; title?: string } {
  const trimmed = rawInfo.trim();
  if (!trimmed) return { lang: '' };
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx < 0) return { lang: trimmed };
  const lang = trimmed.slice(0, spaceIdx);
  const rest = trimmed.slice(spaceIdx + 1).trim();
  const titleAttr = rest.match(/title=["']([^"']+)["']/i);
  if (titleAttr?.[1]) return { lang, title: titleAttr[1].trim() };
  return { lang, title: rest.replace(/^["']|["']$/g, '').trim() || undefined };
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map(cell => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  const cells = parseTableRow(trimmed);
  return cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c));
}

function isBlockStarter(line: string, nextLine?: string): boolean {
  if (!line.trim()) return true;
  if (line.trimStart().startsWith('```')) return true;
  if (line.trimStart().startsWith('$$')) return true;
  if (/^#{1,6}\s+/.test(line)) return true;
  if (/^\s*([-*_])\1\1+\s*$/.test(line)) return true;
  if (/^\s*>\s?/.test(line)) return true;
  if (/^\s*[-*+]\s+/.test(line)) return true;
  if (/^\s*\d+\.\s+/.test(line)) return true;
  if (line.includes('|') && nextLine !== undefined && isTableSeparator(nextLine)) return true;
  return false;
}

const MAX_BLOCKQUOTE_DEPTH = 16;

export const MarkdownContent = React.memo(function MarkdownContent({
  text,
  depth = 0,
  onOpenFile,
}: {
  text: string;
  depth?: number;
  onOpenFile?: (filePath: string) => void;
}) {
  const blocks: React.ReactNode[] = [];
  const lines = text.split('\n');
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Fenced code block (with rich Mermaid & Sandboxed HTML widget dispatch)
    if (line.trimStart().startsWith('```')) {
      const { lang, title } = parseFenceInfo(line.trimStart().slice(3));
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trimStart().startsWith('```')) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      const code = codeLines.join('\n');
      const lowerLang = lang.toLowerCase();
      if (lowerLang === 'mermaid') {
        blocks.push(<MermaidDiagramCard key={key++} code={code} title={title} className="mermaid-card" />);
      } else if (
        lowerLang === 'html-widget'
        || lowerLang === 'artifact-html'
        || lowerLang === 'generative-ui'
      ) {
        blocks.push(
          <SandboxedHtmlArtifact
            key={key++}
            html={code}
            title={title || 'Interactive Widget'}
            className="html-artifact-card"
          />,
        );
      } else {
        blocks.push(<CodeBlock key={key++} lang={lang} code={code} />);
      }
      continue;
    }

    // Display math block: $$...$$ (single-line or multi-line)
    if (line.trimStart().startsWith('$$')) {
      const trimmed = line.trim();
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        const tex = trimmed.slice(2, -2).trim();
        if (tex) {
          blocks.push(<MathBlock key={key++} tex={tex} className="math-block" />);
        }
        i++;
        continue;
      }
      const mathLines: string[] = [];
      const afterOpen = trimmed.slice(2).trim();
      if (afterOpen) mathLines.push(afterOpen);
      i++;
      while (i < lines.length) {
        const cur = lines[i]!;
        const curTrim = cur.trim();
        if (curTrim === '$$') {
          i++;
          break;
        }
        if (curTrim.endsWith('$$')) {
          const beforeClose = curTrim.slice(0, -2).trim();
          if (beforeClose) mathLines.push(beforeClose);
          i++;
          break;
        }
        mathLines.push(cur);
        i++;
      }
      const tex = mathLines.join('\n').trim();
      if (tex) {
        blocks.push(<MathBlock key={key++} tex={tex} className="math-block" />);
      }
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1\1+\s*$/.test(line)) {
      blocks.push(<hr key={key++} className="md-hr" />);
      i++;
      continue;
    }

    // Headings (h1-h6)
    const hMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1]!.length;
      const content = renderInline(hMatch[2]!, onOpenFile);
      if (level === 1) blocks.push(<h3 key={key++} className="md-h1">{content}</h3>);
      else if (level === 2) blocks.push(<h4 key={key++} className="md-h2">{content}</h4>);
      else if (level === 3) blocks.push(<h5 key={key++} className="md-h3">{content}</h5>);
      else blocks.push(<h6 key={key++} className="md-h4">{content}</h6>);
      i++;
      continue;
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = parseTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) {
        rows.push(parseTableRow(lines[i]!));
        i++;
      }
      blocks.push(
        <div key={key++} className="table-scroll md-table-wrap">
          <table className="data-table md-table">
            <thead>
              <tr>
                {headers.map((h, hIdx) => (
                  <th key={hIdx}>{renderInline(h, onOpenFile)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {headers.map((_, cIdx) => (
                    <td key={cIdx}>{renderInline(row[cIdx] ?? '', onOpenFile)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote (bounded recursion depth to prevent stack overflow on pathological `> > > ...` inputs)
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(
        <blockquote key={key++} className="md-blockquote">
          {depth < MAX_BLOCKQUOTE_DEPTH ? (
            <MarkdownContent text={quoteLines.join('\n')} depth={depth + 1} onOpenFile={onOpenFile} />
          ) : (
            <p className="md-p">{renderInline(quoteLines.join('\n'), onOpenFile)}</p>
          )}
        </blockquote>,
      );
      continue;
    }

    // Bullet list (preserves indentation depth for nested items)
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: React.ReactNode[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        const rawLine = lines[i]!;
        const indentMatch = rawLine.match(/^(\s*)/);
        const indentDepth = Math.min(3, Math.floor((indentMatch?.[1]?.length ?? 0) / 2));
        items.push(
          <li key={items.length} style={indentDepth > 0 ? { marginLeft: `${indentDepth * 18}px` } : undefined}>
            {renderInline(rawLine.replace(/^\s*[-*+]\s+/, ''), onOpenFile)}
          </li>,
        );
        i++;
      }
      blocks.push(<ul key={key++} className="md-list">{items}</ul>);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: React.ReactNode[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        const rawLine = lines[i]!;
        const indentMatch = rawLine.match(/^(\s*)/);
        const indentDepth = Math.min(3, Math.floor((indentMatch?.[1]?.length ?? 0) / 2));
        items.push(
          <li key={items.length} style={indentDepth > 0 ? { marginLeft: `${indentDepth * 18}px` } : undefined}>
            {renderInline(rawLine.replace(/^\s*\d+\.\s+/, ''), onOpenFile)}
          </li>,
        );
        i++;
      }
      blocks.push(<ol key={key++} className="md-list">{items}</ol>);
      continue;
    }

    // Paragraph (collect contiguous plain lines)
    const paraLines: string[] = [];
    while (i < lines.length && !isBlockStarter(lines[i]!, lines[i + 1])) {
      paraLines.push(lines[i]!);
      i++;
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i]!);
      i++;
    }
    blocks.push(
      <p key={key++} className="md-p">
        {paraLines.map((pl, idx) => (
          <React.Fragment key={idx}>
            {idx > 0 && <br />}
            {renderInline(pl, onOpenFile)}
          </React.Fragment>
        ))}
      </p>,
    );
  }

  return <div className="md-body">{blocks}</div>;
});

export function DiffPreview({
  path,
  oldString,
  newString,
  edits,
}: {
  path?: string;
  oldString: string;
  newString: string;
  edits?: DiffEditItem[];
}) {
  return (
    <LcsDiffBlock
      filePath={path}
      oldText={oldString}
      newText={newString}
      edits={edits}
      className="diff-preview"
    />
  );
}
