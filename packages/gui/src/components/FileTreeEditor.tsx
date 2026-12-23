import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatBytes, workspaceRawUrl } from '../api';
import type { DesktopBridge, WorkspaceFileContentDto } from '../types';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  EditIcon,
  FileTextIcon,
  FolderIcon,
  MessageIcon,
  RefreshIcon,
  SearchIcon,
  SidebarIcon,
  UndoIcon,
  XIcon,
} from './Icons';
import { MarkdownContent } from './Markdown';

export interface WorkspaceFileTreeNode {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  sizeBytes?: number;
  children?: WorkspaceFileTreeNode[];
}

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export interface CodeDiagnostic {
  file: string;
  line: number;
  column: number;
  severity: DiagnosticSeverity;
  code?: string;
  message: string;
  source?: string;
}

export interface FileTreeEditorProps {
  tree: WorkspaceFileTreeNode[];
  selectedPath: string | null;
  fileContent: WorkspaceFileContentDto | null;
  diagnostics?: CodeDiagnostic[];
  loadingTree?: boolean;
  loadingFile?: boolean;
  saving?: boolean;
  error?: string | null;
  workspaceRoot?: string;
  onSelectFile: (path: string) => Promise<void> | void;
  onSaveFile?: (path: string, content: string) => Promise<void> | void;
  onRefreshTree?: () => Promise<void> | void;
  onAskAgentAboutFile?: (path: string) => void;
  getRawFileUrl?: (path: string, opts?: { download?: boolean }) => string;
}

interface DesktopBridgeWithEditor extends DesktopBridge {
  openInEditor?: (
    targetPath: string,
    options?: { line?: number; column?: number; editor?: 'cursor' | 'code' | 'zed' },
  ) => Promise<unknown>;
  revealPath?: (targetPath: string) => Promise<unknown>;
}

type CodeLang = 'ts' | 'js' | 'py' | 'go' | 'rs' | 'json' | 'css' | 'html' | 'md' | 'sh' | 'plain';

type TokenKind = 'plain' | 'comment' | 'string' | 'keyword' | 'type' | 'number' | 'tag' | 'attr';

interface CodeToken {
  kind: TokenKind;
  text: string;
}

function getFileExtension(path: string): string {
  const name = path.split('/').pop() ?? path;
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function detectLanguage(path: string): CodeLang {
  const ext = getFileExtension(path);
  const base = (path.split('/').pop() ?? path).toLowerCase();
  if (ext === 'ts' || ext === 'tsx' || ext === 'mts' || ext === 'cts') return 'ts';
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs') return 'js';
  if (ext === 'py' || ext === 'pyi') return 'py';
  if (ext === 'go') return 'go';
  if (ext === 'rs') return 'rs';
  if (ext === 'json' || ext === 'jsonc' || ext === 'jsonl') return 'json';
  if (ext === 'css' || ext === 'scss' || ext === 'less') return 'css';
  if (ext === 'html' || ext === 'htm' || ext === 'xml' || ext === 'svg') return 'html';
  if (ext === 'md' || ext === 'mdx' || ext === 'markdown') return 'md';
  if (ext === 'sh' || ext === 'bash' || ext === 'zsh' || base === 'makefile' || base === 'dockerfile') return 'sh';
  return 'plain';
}

function fileBadgeMeta(name: string): { label: string; color: string } {
  const ext = getFileExtension(name);
  switch (ext) {
    case 'ts':
    case 'tsx':
      return { label: ext.toUpperCase(), color: 'var(--info)' };
    case 'js':
    case 'jsx':
    case 'mjs':
      return { label: ext.toUpperCase(), color: 'var(--warn)' };
    case 'py':
      return { label: 'PY', color: 'var(--success, var(--allow))' };
    case 'go':
      return { label: 'GO', color: 'var(--info)' };
    case 'rs':
      return { label: 'RS', color: 'var(--accent)' };
    case 'json':
    case 'yaml':
    case 'yml':
    case 'toml':
      return { label: ext.slice(0, 4).toUpperCase(), color: 'var(--warn)' };
    case 'md':
    case 'mdx':
      return { label: 'MD', color: 'var(--text-2)' };
    case 'css':
    case 'scss':
      return { label: 'CSS', color: 'var(--info)' };
    case 'html':
    case 'svg':
      return { label: ext.toUpperCase(), color: 'var(--accent)' };
    case 'csv':
    case 'tsv':
      return { label: ext.toUpperCase(), color: 'var(--success, var(--allow))' };
    case 'pdf':
      return { label: 'PDF', color: 'var(--danger)' };
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'webp':
    case 'gif':
      return { label: 'IMG', color: 'var(--info)' };
    case 'mp3':
    case 'wav':
    case 'ogg':
    case 'm4a':
      return { label: 'AUD', color: 'var(--warn)' };
    case 'sh':
    case 'bash':
    case 'zsh':
      return { label: 'SH', color: 'var(--success, var(--allow))' };
    default:
      return { label: ext ? ext.slice(0, 3).toUpperCase() : 'TXT', color: 'var(--muted)' };
  }
}

const KEYWORDS: Record<CodeLang, Set<string>> = {
  ts: new Set([
    'import', 'export', 'from', 'default', 'as', 'type', 'interface', 'enum', 'class', 'extends', 'implements',
    'function', 'const', 'let', 'var', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
    'continue', 'try', 'catch', 'finally', 'throw', 'new', 'async', 'await', 'of', 'in', 'typeof', 'keyof',
    'readonly', 'private', 'public', 'protected', 'static', 'abstract', 'declare', 'true', 'false', 'null',
    'undefined', 'void', 'this', 'super', 'satisfies',
  ]),
  js: new Set([
    'import', 'export', 'from', 'default', 'as', 'class', 'extends', 'function', 'const', 'let', 'var', 'return',
    'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'try', 'catch', 'finally', 'throw',
    'new', 'async', 'await', 'of', 'in', 'typeof', 'true', 'false', 'null', 'undefined', 'void', 'this', 'super',
  ]),
  py: new Set([
    'import', 'from', 'as', 'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'break', 'continue',
    'pass', 'try', 'except', 'finally', 'raise', 'with', 'yield', 'lambda', 'async', 'await', 'and', 'or', 'not',
    'in', 'is', 'None', 'True', 'False', 'global', 'nonlocal', 'assert', 'del',
  ]),
  go: new Set([
    'package', 'import', 'func', 'type', 'struct', 'interface', 'map', 'chan', 'var', 'const', 'return', 'if',
    'else', 'for', 'range', 'switch', 'case', 'default', 'break', 'continue', 'defer', 'go', 'select', 'fallthrough',
    'true', 'false', 'nil', 'iota',
  ]),
  rs: new Set([
    'use', 'mod', 'pub', 'fn', 'let', 'mut', 'const', 'static', 'struct', 'enum', 'trait', 'impl', 'for', 'in',
    'while', 'loop', 'if', 'else', 'match', 'return', 'break', 'continue', 'async', 'await', 'move', 'ref',
    'where', 'type', 'unsafe', 'extern', 'crate', 'self', 'Self', 'super', 'true', 'false', 'as',
  ]),
  json: new Set(['true', 'false', 'null']),
  css: new Set(['@media', '@import', '@keyframes', '@supports', '@layer', '!important']),
  html: new Set(),
  md: new Set(),
  sh: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'do', 'done', 'while', 'until', 'case', 'esac', 'in', 'function',
    'export', 'local', 'readonly', 'return', 'exit', 'echo', 'set', 'unset', 'true', 'false',
  ]),
  plain: new Set(),
};

const BUILTIN_TYPES = new Set([
  'string', 'number', 'boolean', 'unknown', 'any', 'never', 'object', 'symbol', 'bigint',
  'Promise', 'Record', 'Array', 'Map', 'Set', 'Partial', 'Omit', 'Pick', 'Readonly', 'Error',
  'React', 'JSX', 'HTMLDivElement', 'HTMLTextAreaElement',
  'int', 'int32', 'int64', 'uint', 'uint64', 'float64', 'bool', 'byte', 'rune', 'error',
  'str', 'dict', 'list', 'tuple', 'set', 'float', 'bytes',
  'u8', 'u16', 'u32', 'u64', 'usize', 'i8', 'i16', 'i32', 'i64', 'isize', 'f32', 'f64', 'String', 'Vec', 'Option', 'Result',
]);

function tokenizeLine(line: string, lang: CodeLang): CodeToken[] {
  if (!line || lang === 'plain') return [{ kind: 'plain', text: line }];

  if (lang === 'md') {
    if (/^\s*#{1,6}\s/.test(line)) return [{ kind: 'keyword', text: line }];
    if (/^\s*```/.test(line)) return [{ kind: 'comment', text: line }];
    if (/^\s*>\s/.test(line)) return [{ kind: 'string', text: line }];
    return [{ kind: 'plain', text: line }];
  }

  if (lang === 'html') {
    const tokens: CodeToken[] = [];
    const re = /(<!--[\s\S]*?-->|<\/?[A-Za-z][A-Za-z0-9:-]*|\/?>|[a-zA-Z_:][a-zA-Z0-9_.:-]*(?==)|"[^"]*"|'[^']*')/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) tokens.push({ kind: 'plain', text: line.slice(last, m.index) });
      const t = m[0];
      if (t.startsWith('<!--')) tokens.push({ kind: 'comment', text: t });
      else if (t.startsWith('<') || t === '>' || t === '/>') tokens.push({ kind: 'tag', text: t });
      else if (t.startsWith('"') || t.startsWith("'")) tokens.push({ kind: 'string', text: t });
      else tokens.push({ kind: 'attr', text: t });
      last = m.index + t.length;
    }
    if (last < line.length) tokens.push({ kind: 'plain', text: line.slice(last) });
    return tokens;
  }

  const tokens: CodeToken[] = [];
  const kws = KEYWORDS[lang];
  let i = 0;
  const n = line.length;

  const push = (kind: TokenKind, text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += text;
    } else {
      tokens.push({ kind, text });
    }
  };

  while (i < n) {
    const ch = line[i]!;
    const next = line[i + 1] ?? '';

    // Line comments
    if ((lang === 'ts' || lang === 'js' || lang === 'go' || lang === 'rs' || lang === 'css' || lang === 'json') && ch === '/' && next === '/') {
      push('comment', line.slice(i));
      break;
    }
    if ((lang === 'py' || lang === 'sh') && ch === '#') {
      push('comment', line.slice(i));
      break;
    }
    // Block comment single-line segment
    if (ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end >= 0) {
        push('comment', line.slice(i, end + 2));
        i = end + 2;
      } else {
        push('comment', line.slice(i));
        break;
      }
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'" || (ch === '`' && (lang === 'ts' || lang === 'js' || lang === 'go' || lang === 'sh'))) {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (line[j] === '\\' && j + 1 < n) {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      const raw = line.slice(i, j);
      // JSON property keys
      if (lang === 'json' && /^\s*:/.test(line.slice(j))) {
        push('attr', raw);
      } else {
        push('string', raw);
      }
      i = j;
      continue;
    }

    // CSS property / @rule / hex color
    if (lang === 'css') {
      if (ch === '@') {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_-]/.test(line[j]!)) j++;
        push('keyword', line.slice(i, j));
        i = j;
        continue;
      }
      if (ch === '#' && /[0-9a-fA-F]/.test(next)) {
        let j = i + 1;
        while (j < n && /[0-9a-fA-F]/.test(line[j]!)) j++;
        push('number', line.slice(i, j));
        i = j;
        continue;
      }
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]!))) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObB._]/.test(line[j]!)) j++;
      push('number', line.slice(i, j));
      i = j;
      continue;
    }

    // Identifiers / keywords / types
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$-]/.test(line[j]!)) {
        if (line[j] === '-' && lang !== 'css') break;
        j++;
      }
      const word = line.slice(i, j);
      if (kws.has(word)) {
        push('keyword', word);
      } else if (BUILTIN_TYPES.has(word) || (lang !== 'sh' && lang !== 'css' && /^[A-Z][A-Za-z0-9_]*$/.test(word))) {
        push('type', word);
      } else if (lang === 'css' && /^\s*:/.test(line.slice(j))) {
        push('attr', word);
      } else {
        push('plain', word);
      }
      i = j;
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
      return { color: 'var(--success, var(--allow))' };
    case 'keyword':
      return { color: 'var(--accent)', fontWeight: 600 };
    case 'type':
      return { color: 'var(--info)' };
    case 'number':
      return { color: 'var(--warn)' };
    case 'tag':
      return { color: 'var(--accent)' };
    case 'attr':
      return { color: 'var(--info)' };
    default:
      return undefined;
  }
}

function parseDelimitedTable(content: string, delimiter: ',' | '\t'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      // skip CR
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter(r => r.some(c => c.length > 0));
}

function fuzzyMatch(query: string, target: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const t = target.toLowerCase();
  if (t.includes(q)) return true;
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) qi++;
  }
  return qi === q.length;
}

function filterTree(nodes: WorkspaceFileTreeNode[], query: string): WorkspaceFileTreeNode[] {
  const q = query.trim();
  if (!q) return nodes;
  const out: WorkspaceFileTreeNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'dir') {
      const filteredChildren = filterTree(node.children ?? [], q);
      if (filteredChildren.length > 0 || fuzzyMatch(q, node.path)) {
        out.push({ ...node, children: filteredChildren });
      }
    } else if (fuzzyMatch(q, node.path) || fuzzyMatch(q, node.name)) {
      out.push(node);
    }
  }
  return out;
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function diagnosticMatchesPath(diagFile: string, targetPath: string): boolean {
  const d = normalizeRelPath(diagFile);
  const t = normalizeRelPath(targetPath);
  if (!d || !t) return false;
  return d === t || d.endsWith(`/${t}`) || t.endsWith(`/${d}`);
}

export function FileTreeEditor({
  tree,
  selectedPath,
  fileContent,
  diagnostics = [],
  loadingTree = false,
  loadingFile = false,
  saving = false,
  error = null,
  workspaceRoot,
  onSelectFile,
  onSaveFile,
  onRefreshTree,
  onAskAgentAboutFile,
  getRawFileUrl = workspaceRawUrl,
}: FileTreeEditorProps) {
  const [filter, setFilter] = useState('');
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [mode, setMode] = useState<'view' | 'edit'>('view');
  const [markdownRendered, setMarkdownRendered] = useState(true);
  const [csvTableView, setCsvTableView] = useState(true);
  const [draftContent, setDraftContent] = useState('');
  const [dirty, setDirty] = useState(false);
  const [copied, setCopied] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [highlightedLine, setHighlightedLine] = useState<number | null>(null);
  const [diagExpanded, setDiagExpanded] = useState(true);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const viewerScrollRef = useRef<HTMLDivElement | null>(null);

  // Sync draft content when selected file loads/changes
  useEffect(() => {
    setDraftContent(fileContent?.content ?? '');
    setDirty(false);
    setLocalError(null);
    setSaveNotice(null);
    setHighlightedLine(null);
  }, [fileContent?.path, fileContent?.content]);

  // Expand parent folders of selectedPath automatically
  useEffect(() => {
    if (!selectedPath) return;
    const parts = normalizeRelPath(selectedPath).split('/');
    if (parts.length <= 1) return;
    setExpandedDirs(prev => {
      const next = { ...prev };
      let acc = '';
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i]!;
        next[acc] = true;
      }
      return next;
    });
  }, [selectedPath]);

  const filteredTree = useMemo(() => filterTree(tree, filter), [tree, filter]);

  // Map diagnostics counts by relative path and ancestor dirs
  const diagCountsByPath = useMemo(() => {
    const errors = new Map<string, number>();
    const warnings = new Map<string, number>();
    const addCount = (pathKey: string, sev: DiagnosticSeverity) => {
      if (sev === 'error') errors.set(pathKey, (errors.get(pathKey) ?? 0) + 1);
      else if (sev === 'warning') warnings.set(pathKey, (warnings.get(pathKey) ?? 0) + 1);
    };
    for (const d of diagnostics) {
      const norm = normalizeRelPath(d.file);
      addCount(norm, d.severity);
      // Roll up to parent directories
      const parts = norm.split('/');
      let acc = '';
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i]!;
        addCount(acc, d.severity);
      }
    }
    return { errors, warnings };
  }, [diagnostics]);

  const activeFileDiagnostics = useMemo(() => {
    if (!selectedPath) return [];
    return diagnostics
      .filter(d => diagnosticMatchesPath(d.file, selectedPath))
      .sort((a, b) => a.line - b.line || a.column - b.column);
  }, [diagnostics, selectedPath]);

  const diagByLine = useMemo(() => {
    const map = new Map<number, CodeDiagnostic[]>();
    for (const d of activeFileDiagnostics) {
      const list = map.get(d.line) ?? [];
      list.push(d);
      map.set(d.line, list);
    }
    return map;
  }, [activeFileDiagnostics]);

  const ext = selectedPath ? getFileExtension(selectedPath) : '';
  const isPdf = ext === 'pdf' || fileContent?.mimeType === 'application/pdf';
  const isImage =
    fileContent?.kind === 'image' ||
    ['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp'].includes(ext);
  const isAudio =
    fileContent?.kind === 'audio' ||
    ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac'].includes(ext);
  const isBinaryOnly = isPdf || isImage || isAudio || Boolean(fileContent?.isBinary);
  const isMarkdown =
    !isBinaryOnly &&
    (fileContent?.kind === 'markdown' || ext === 'md' || ext === 'markdown' || ext === 'mdx');
  const isCsv =
    !isBinaryOnly && (fileContent?.kind === 'csv' || ext === 'csv' || ext === 'tsv');

  // Force back to View mode if user selects a binary/media file
  useEffect(() => {
    if (isBinaryOnly && mode === 'edit') {
      setMode('view');
    }
  }, [isBinaryOnly, mode]);

  const lang = useMemo(() => (selectedPath ? detectLanguage(selectedPath) : 'plain'), [selectedPath]);
  const codeLines = useMemo(() => (fileContent?.content ?? '').split('\n'), [fileContent?.content]);
  const csvRows = useMemo(() => {
    if (!isCsv || !fileContent?.content) return [];
    return parseDelimitedTable(fileContent.content, ext === 'tsv' ? '\t' : ',');
  }, [isCsv, fileContent?.content, ext]);

  const desktopBridge =
    typeof window !== 'undefined'
      ? (window.grantboundDesktop as DesktopBridgeWithEditor | undefined)
      : undefined;
  const canOpenInEditor = Boolean(desktopBridge?.openInEditor);
  const canRevealPath = Boolean(desktopBridge?.revealPath);

  const resolveExternalPath = (relPath: string): string => {
    if (!workspaceRoot || relPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(relPath)) {
      return relPath;
    }
    const base = workspaceRoot.replace(/[/\\]+$/, '');
    return `${base}/${relPath.replace(/^\/+/, '')}`;
  };

  const handleSave = useCallback(async () => {
    if (!selectedPath || !onSaveFile || !dirty || saving) return;
    setLocalError(null);
    setSaveNotice(null);
    try {
      await onSaveFile(selectedPath, draftContent);
      setDirty(false);
      setSaveNotice('Saved');
      window.setTimeout(() => setSaveNotice(null), 2000);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  }, [selectedPath, onSaveFile, dirty, saving, draftContent]);

  const handleCopy = async () => {
    const text = mode === 'edit' ? draftContent : (fileContent?.content ?? '');
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setLocalError('Unable to copy to clipboard.');
    }
  };

  const handleOpenInEditor = async () => {
    if (!selectedPath || !desktopBridge?.openInEditor) return;
    try {
      await desktopBridge.openInEditor(resolveExternalPath(selectedPath), {
        ...(highlightedLine ? { line: highlightedLine } : {}),
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevealPath = async () => {
    if (!selectedPath || !desktopBridge?.revealPath) return;
    try {
      await desktopBridge.revealPath(resolveExternalPath(selectedPath));
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const jumpToLine = (lineNum: number) => {
    setHighlightedLine(lineNum);
    if (mode === 'edit' && textareaRef.current) {
      const lines = draftContent.split('\n');
      let offset = 0;
      for (let i = 0; i < Math.min(lineNum - 1, lines.length); i++) {
        offset += lines[i]!.length + 1;
      }
      textareaRef.current.focus();
      textareaRef.current.setSelectionRange(offset, offset);
      return;
    }
    const rowEl = viewerScrollRef.current?.querySelector(`[data-line-number="${lineNum}"]`);
    if (rowEl && 'scrollIntoView' in rowEl) {
      (rowEl as HTMLElement).scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  };

  const toggleDir = (dirPath: string) => {
    setExpandedDirs(prev => ({ ...prev, [dirPath]: !prev[dirPath] }));
  };

  const renderTreeNodes = (nodes: WorkspaceFileTreeNode[], depth: number): React.ReactNode => {
    const forceExpand = filter.trim().length > 0;
    return nodes.map(node => {
      const normPath = normalizeRelPath(node.path);
      const errCount = diagCountsByPath.errors.get(normPath) ?? 0;
      const warnCount = diagCountsByPath.warnings.get(normPath) ?? 0;

      if (node.kind === 'dir') {
        const isOpen = forceExpand || Boolean(expandedDirs[normPath]);
        return (
          <div key={node.path}>
            <button
              type="button"
              onClick={() => toggleDir(normPath)}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                padding: `4px 8px 4px ${8 + depth * 14}px`,
                border: 'none',
                borderRadius: 6,
                background: 'transparent',
                color: 'var(--text)',
                cursor: 'pointer',
                textAlign: 'left',
                fontSize: 12.5,
              }}
              title={node.path}
            >
              <span style={{ color: 'var(--muted)', display: 'inline-flex', flexShrink: 0 }}>
                {isOpen ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
              </span>
              <span style={{ color: 'var(--warn)', display: 'inline-flex', flexShrink: 0 }}>
                <FolderIcon size={13} />
              </span>
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontWeight: 500,
                }}
              >
                {node.name}
              </span>
              {errCount > 0 && (
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: '50%',
                    background: 'var(--danger)',
                    flexShrink: 0,
                  }}
                  title={`${errCount} error${errCount === 1 ? '' : 's'}`}
                />
              )}
              {errCount === 0 && warnCount > 0 && (
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: '50%',
                    background: 'var(--warn)',
                    flexShrink: 0,
                  }}
                  title={`${warnCount} warning${warnCount === 1 ? '' : 's'}`}
                />
              )}
            </button>
            {isOpen && node.children && node.children.length > 0 && (
              <div>{renderTreeNodes(node.children, depth + 1)}</div>
            )}
          </div>
        );
      }

      const isSelected = selectedPath !== null && normalizeRelPath(selectedPath) === normPath;
      const badge = fileBadgeMeta(node.name);

      return (
        <button
          key={node.path}
          type="button"
          onClick={() => void onSelectFile(node.path)}
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: `4px 8px 4px ${18 + depth * 14}px`,
            border: 'none',
            borderRadius: 6,
            background: isSelected ? 'var(--accent-soft)' : 'transparent',
            color: isSelected ? 'var(--text)' : 'var(--text-2)',
            fontWeight: isSelected ? 600 : 400,
            cursor: 'pointer',
            textAlign: 'left',
            fontSize: 12.5,
          }}
          title={node.path}
        >
          <span
            className="mono"
            style={{
              fontSize: 9,
              fontWeight: 700,
              color: badge.color,
              width: 24,
              textAlign: 'center',
              flexShrink: 0,
            }}
          >
            {badge.label}
          </span>
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {node.name}
          </span>
          {errCount > 0 && (
            <span
              className="mono"
              style={{
                fontSize: 10,
                fontWeight: 700,
                padding: '0 5px',
                borderRadius: 999,
                background: 'var(--danger-soft)',
                color: 'var(--danger)',
                flexShrink: 0,
              }}
              title={`${errCount} diagnostic error${errCount === 1 ? '' : 's'}`}
            >
              {errCount}
            </span>
          )}
          {errCount === 0 && warnCount > 0 && (
            <span
              className="mono"
              style={{
                fontSize: 10,
                fontWeight: 700,
                padding: '0 5px',
                borderRadius: 999,
                background: 'var(--warn-soft)',
                color: 'var(--warn)',
                flexShrink: 0,
              }}
              title={`${warnCount} diagnostic warning${warnCount === 1 ? '' : 's'}`}
            >
              {warnCount}
            </span>
          )}
        </button>
      );
    });
  };

  const breadcrumbs = selectedPath ? normalizeRelPath(selectedPath).split('/') : [];
  const rawUrl = selectedPath ? getRawFileUrl(selectedPath) : '';
  const downloadUrl = selectedPath ? getRawFileUrl(selectedPath, { download: true }) : '';
  const editLineCount = useMemo(() => draftContent.split('\n').length, [draftContent]);

  const activeErrorCount = activeFileDiagnostics.filter(d => d.severity === 'error').length;
  const activeWarnCount = activeFileDiagnostics.filter(d => d.severity === 'warning').length;

  return (
    <div
      style={{
        display: 'flex',
        height: '100%',
        minHeight: 0,
        background: 'var(--bg)',
        color: 'var(--text)',
        overflow: 'hidden',
      }}
    >
      {/* Left Collapsible File Tree */}
      {!treeCollapsed && (
        <aside
          aria-label="Workspace file tree"
          style={{
            width: 248,
            minWidth: 185,
            maxWidth: '38%',
            borderRight: '1px solid var(--border)',
            background: 'var(--sidebar-bg)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            flexShrink: 0,
          }}
        >
          <div
            style={{
              padding: '8px 8px 6px',
              borderBottom: '1px solid var(--border-soft)',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
              <span
                style={{
                  position: 'absolute',
                  left: 8,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--muted)',
                  display: 'inline-flex',
                  pointerEvents: 'none',
                }}
              >
                <SearchIcon size={12} />
              </span>
              <input
                value={filter}
                onChange={e => setFilter(e.target.value)}
                placeholder="Filter files…"
                aria-label="Filter files"
                style={{
                  width: '100%',
                  padding: '5px 24px 5px 26px',
                  fontSize: 12,
                  borderRadius: 6,
                  border: '1px solid var(--border)',
                  background: 'var(--surface)',
                  color: 'var(--text)',
                }}
              />
              {filter && (
                <button
                  type="button"
                  onClick={() => setFilter('')}
                  title="Clear filter"
                  style={{
                    position: 'absolute',
                    right: 4,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--muted)',
                    cursor: 'pointer',
                    padding: 2,
                    display: 'inline-flex',
                  }}
                >
                  <XIcon size={11} />
                </button>
              )}
            </div>
            {onRefreshTree && (
              <button
                type="button"
                className="btn subtle tiny"
                disabled={loadingTree}
                onClick={() => void onRefreshTree()}
                title="Refresh file tree"
              >
                <RefreshIcon size={12} />
              </button>
            )}
          </div>

          <div style={{ flex: 1, overflowY: 'auto', padding: '6px 4px 12px' }}>
            {loadingTree && tree.length === 0 ? (
              <div style={{ padding: 14, fontSize: 12, color: 'var(--muted)' }}>Loading workspace files…</div>
            ) : filteredTree.length === 0 ? (
              <div style={{ padding: 14, fontSize: 12, color: 'var(--muted)' }}>
                {filter.trim() ? 'No matching files.' : 'Workspace directory is empty.'}
              </div>
            ) : (
              renderTreeNodes(filteredTree, 0)
            )}
          </div>
        </aside>
      )}

      {/* Right / Main Viewer & Editor */}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        {/* Header Bar */}
        <div
          style={{
            padding: '8px 12px',
            borderBottom: '1px solid var(--border)',
            background: 'var(--surface-alt)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            className="btn subtle tiny"
            onClick={() => setTreeCollapsed(v => !v)}
            title={treeCollapsed ? 'Show file tree' : 'Hide file tree'}
          >
            <SidebarIcon size={13} />
          </button>

          {/* File Path Breadcrumb */}
          <div
            className="mono"
            style={{
              flex: 1,
              minWidth: 120,
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 12,
              overflow: 'hidden',
              whiteSpace: 'nowrap',
            }}
            title={selectedPath ?? 'No file selected'}
          >
            {breadcrumbs.length === 0 ? (
              <span style={{ color: 'var(--muted)', fontFamily: 'var(--sans)' }}>Select a file to inspect or edit</span>
            ) : (
              breadcrumbs.map((seg, idx) => (
                <React.Fragment key={`${idx}:${seg}`}>
                  {idx > 0 && <span style={{ color: 'var(--muted)' }}>/</span>}
                  <span
                    style={{
                      color: idx === breadcrumbs.length - 1 ? 'var(--text)' : 'var(--muted)',
                      fontWeight: idx === breadcrumbs.length - 1 ? 650 : 400,
                    }}
                  >
                    {seg}
                  </span>
                </React.Fragment>
              ))
            )}
            {dirty && (
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: 'var(--warn)',
                  marginLeft: 4,
                  flexShrink: 0,
                }}
                title="Unsaved changes"
              />
            )}
            {fileContent && (
              <span style={{ color: 'var(--muted)', fontSize: 11, marginLeft: 6 }}>
                {formatBytes(fileContent.sizeBytes)}
              </span>
            )}
            {fileContent?.truncated && (
              <span className="badge warn" style={{ fontSize: 10, marginLeft: 4 }}>
                truncated
              </span>
            )}
          </div>

          {/* Actions */}
          {selectedPath && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {!isBinaryOnly && (
                <div
                  style={{
                    display: 'inline-flex',
                    background: 'var(--bg)',
                    border: '1px solid var(--border)',
                    borderRadius: 7,
                    padding: 2,
                    gap: 2,
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setMode('view')}
                    style={{
                      border: 'none',
                      borderRadius: 5,
                      padding: '3px 8px',
                      fontSize: 11.5,
                      fontWeight: mode === 'view' ? 600 : 500,
                      cursor: 'pointer',
                      background: mode === 'view' ? 'var(--surface)' : 'transparent',
                      color: mode === 'view' ? 'var(--text)' : 'var(--muted)',
                    }}
                  >
                    View
                  </button>
                  <button
                    type="button"
                    disabled={!onSaveFile || fileContent?.truncated}
                    onClick={() => setMode('edit')}
                    title={fileContent?.truncated ? 'Cannot edit truncated files' : 'Edit file'}
                    style={{
                      border: 'none',
                      borderRadius: 5,
                      padding: '3px 8px',
                      fontSize: 11.5,
                      fontWeight: mode === 'edit' ? 600 : 500,
                      cursor: onSaveFile && !fileContent?.truncated ? 'pointer' : 'not-allowed',
                      background: mode === 'edit' ? 'var(--surface)' : 'transparent',
                      color: mode === 'edit' ? 'var(--text)' : 'var(--muted)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                    }}
                  >
                    <EditIcon size={11} /> Edit
                  </button>
                </div>
              )}

              {mode === 'view' && isMarkdown && (
                <button
                  type="button"
                  className="btn subtle tiny"
                  onClick={() => setMarkdownRendered(v => !v)}
                >
                  {markdownRendered ? 'Source' : 'Preview'}
                </button>
              )}

              {mode === 'view' && isCsv && (
                <button
                  type="button"
                  className="btn subtle tiny"
                  onClick={() => setCsvTableView(v => !v)}
                >
                  {csvTableView ? 'Raw CSV' : 'Table'}
                </button>
              )}

              {mode === 'edit' && onSaveFile && (
                <>
                  {dirty && (
                    <button
                      type="button"
                      className="btn subtle tiny"
                      disabled={saving}
                      onClick={() => {
                        setDraftContent(fileContent?.content ?? '');
                        setDirty(false);
                      }}
                      title="Revert unsaved edits"
                    >
                      <UndoIcon size={12} /> Revert
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn primary tiny"
                    disabled={!dirty || saving}
                    onClick={() => void handleSave()}
                    title="Save file through Grantbound policy (Cmd+S)"
                  >
                    {saving ? 'Saving…' : saveNotice ? 'Saved' : 'Save (⌘S)'}
                  </button>
                </>
              )}

              {!isBinaryOnly && (
                <button type="button" className="btn subtle tiny" onClick={() => void handleCopy()} title="Copy file contents">
                  {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
              )}

              {canOpenInEditor && (
                <button
                  type="button"
                  className="btn subtle tiny"
                  onClick={() => void handleOpenInEditor()}
                  title="Open in external code editor"
                >
                  Open in Editor
                </button>
              )}

              {canRevealPath && (
                <button
                  type="button"
                  className="btn subtle tiny"
                  onClick={() => void handleRevealPath()}
                  title="Reveal file in system file manager"
                >
                  Reveal
                </button>
              )}

              {onAskAgentAboutFile && (
                <button
                  type="button"
                  className="btn secondary tiny"
                  onClick={() => onAskAgentAboutFile(selectedPath)}
                  title="Ask the active agent about this file"
                >
                  <MessageIcon size={12} /> Ask agent
                </button>
              )}
            </div>
          )}
        </div>

        {/* Error strip */}
        {(error || localError) && (
          <div style={{ padding: '6px 12px', borderBottom: '1px solid var(--border-soft)', flexShrink: 0 }}>
            <div style={{ fontSize: 12, color: 'var(--danger)', background: 'var(--danger-soft)', padding: '6px 9px', borderRadius: 6 }}>
              {error || localError}
            </div>
          </div>
        )}

        {/* Main Content Body */}
        <div ref={viewerScrollRef} style={{ flex: 1, minHeight: 0, overflow: 'auto', position: 'relative' }}>
          {!selectedPath ? (
            <div
              style={{
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                color: 'var(--muted)',
                padding: 24,
              }}
            >
              <FileTextIcon size={28} />
              <div style={{ fontSize: 13.5, fontWeight: 550, color: 'var(--text-2)' }}>No file selected</div>
              <div style={{ fontSize: 12.5 }}>Choose a file from the workspace tree to view, preview, or edit.</div>
            </div>
          ) : loadingFile ? (
            <div style={{ padding: 24, color: 'var(--muted)', fontSize: 13 }}>Loading {selectedPath}…</div>
          ) : isPdf ? (
            <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 420 }}>
              <div
                style={{
                  padding: '6px 12px',
                  background: 'var(--surface-alt)',
                  borderBottom: '1px solid var(--border-soft)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 12,
                  color: 'var(--muted)',
                }}
              >
                <span>Inline PDF preview</span>
                <a href={downloadUrl} className="btn subtle tiny" style={{ textDecoration: 'none' }}>
                  <DownloadIcon size={12} /> Download PDF
                </a>
              </div>
              <iframe
                src={rawUrl}
                title={selectedPath}
                sandbox=""
                style={{ flex: 1, width: '100%', border: 'none', background: '#ffffff' }}
              />
            </div>
          ) : isImage ? (
            <div
              style={{
                padding: 24,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 12,
              }}
            >
              <img
                src={rawUrl}
                alt={selectedPath}
                style={{
                  maxWidth: '100%',
                  maxHeight: '72vh',
                  borderRadius: 8,
                  border: '1px solid var(--border)',
                  background: 'var(--surface-alt)',
                }}
              />
              <a href={downloadUrl} className="btn subtle tiny" style={{ textDecoration: 'none' }}>
                <DownloadIcon size={12} /> Download image
              </a>
            </div>
          ) : isAudio ? (
            <div
              style={{
                padding: 28,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 12,
              }}
            >
              <audio controls src={rawUrl} style={{ width: '100%', maxWidth: 480 }} />
              <a href={downloadUrl} className="btn subtle tiny" style={{ textDecoration: 'none' }}>
                <DownloadIcon size={12} /> Download audio
              </a>
            </div>
          ) : isBinaryOnly ? (
            <div
              style={{
                padding: 32,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 10,
                color: 'var(--muted)',
              }}
            >
              <FileTextIcon size={28} />
              <div style={{ fontSize: 13.5, color: 'var(--text)' }}>Binary file preview unavailable</div>
              <div className="mono" style={{ fontSize: 12 }}>
                {fileContent?.mimeType || 'application/octet-stream'} · {formatBytes(fileContent?.sizeBytes ?? 0)}
              </div>
              <a href={downloadUrl} className="btn secondary tiny" style={{ textDecoration: 'none' }}>
                <DownloadIcon size={12} /> Download file
              </a>
            </div>
          ) : mode === 'edit' ? (
            <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
              <textarea
                ref={textareaRef}
                value={draftContent}
                onChange={e => {
                  setDraftContent(e.target.value);
                  setDirty(e.target.value !== (fileContent?.content ?? ''));
                }}
                onKeyDown={e => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    void handleSave();
                    return;
                  }
                  if (e.key === 'Tab') {
                    e.preventDefault();
                    const el = e.currentTarget;
                    const start = el.selectionStart;
                    const end = el.selectionEnd;
                    const nextVal = `${draftContent.slice(0, start)}  ${draftContent.slice(end)}`;
                    setDraftContent(nextVal);
                    setDirty(nextVal !== (fileContent?.content ?? ''));
                    window.requestAnimationFrame(() => {
                      el.selectionStart = el.selectionEnd = start + 2;
                    });
                  }
                }}
                spellCheck={false}
                style={{
                  flex: 1,
                  width: '100%',
                  minHeight: 260,
                  border: 'none',
                  outline: 'none',
                  resize: 'none',
                  padding: '12px 16px',
                  fontFamily: 'var(--mono)',
                  fontSize: 12.5,
                  lineHeight: 1.55,
                  background: 'var(--code-bg)',
                  color: 'var(--text)',
                  tabSize: 2,
                }}
              />
              <div
                style={{
                  padding: '5px 12px',
                  borderTop: '1px solid var(--border-soft)',
                  background: 'var(--surface-alt)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 11.5,
                  color: 'var(--muted)',
                }}
              >
                <span className="mono">
                  {editLineCount} line{editLineCount === 1 ? '' : 's'} · {draftContent.length} chars
                  {dirty ? ' · Modified' : ' · Saved'}
                </span>
                <span>Press Cmd+S to save (governed by Grantbound)</span>
              </div>
            </div>
          ) : isMarkdown && markdownRendered ? (
            <div style={{ padding: '18px 22px', maxWidth: 860 }}>
              <MarkdownContent text={fileContent?.content ?? ''} onOpenFile={p => void onSelectFile(p)} />
            </div>
          ) : isCsv && csvTableView && csvRows.length > 0 ? (
            <div style={{ padding: 12, overflowX: 'auto' }}>
              <table
                style={{
                  width: '100%',
                  borderCollapse: 'collapse',
                  fontSize: 12,
                  fontFamily: 'var(--mono)',
                }}
              >
                <thead>
                  <tr>
                    <th
                      style={{
                        padding: '6px 8px',
                        border: '1px solid var(--border)',
                        background: 'var(--surface-alt)',
                        color: 'var(--muted)',
                        textAlign: 'right',
                        width: 40,
                      }}
                    >
                      #
                    </th>
                    {csvRows[0]!.map((header, colIdx) => (
                      <th
                        key={colIdx}
                        style={{
                          padding: '6px 10px',
                          border: '1px solid var(--border)',
                          background: 'var(--surface-alt)',
                          textAlign: 'left',
                          fontWeight: 650,
                          color: 'var(--text)',
                        }}
                      >
                        {header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {csvRows.slice(1, 501).map((row, rowIdx) => (
                    <tr key={rowIdx} style={{ background: rowIdx % 2 === 1 ? 'var(--surface-alt)' : 'transparent' }}>
                      <td
                        style={{
                          padding: '5px 8px',
                          border: '1px solid var(--border-soft)',
                          color: 'var(--muted)',
                          textAlign: 'right',
                        }}
                      >
                        {rowIdx + 1}
                      </td>
                      {csvRows[0]!.map((_, colIdx) => (
                        <td
                          key={colIdx}
                          style={{
                            padding: '5px 10px',
                            border: '1px solid var(--border-soft)',
                            color: 'var(--text-2)',
                            whiteSpace: 'pre-wrap',
                          }}
                        >
                          {row[colIdx] ?? ''}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {csvRows.length > 501 && (
                <div style={{ marginTop: 8, fontSize: 11.5, color: 'var(--muted)' }}>
                  Showing first 500 of {csvRows.length - 1} rows. Switch to Raw CSV to inspect all rows.
                </div>
              )}
            </div>
          ) : (
            /* Syntax-Highlighted Line-Numbered Code View */
            <div
              style={{
                background: 'var(--code-bg)',
                minHeight: '100%',
                fontFamily: 'var(--mono)',
                fontSize: 12.5,
                lineHeight: 1.55,
                padding: '10px 0',
              }}
            >
              {codeLines.map((lineText, idx) => {
                const lineNum = idx + 1;
                const lineDiags = diagByLine.get(lineNum);
                const hasError = lineDiags?.some(d => d.severity === 'error');
                const hasWarn = !hasError && lineDiags?.some(d => d.severity === 'warning');
                const isHighlighted = highlightedLine === lineNum;
                const tokens = tokenizeLine(lineText, lang);

                return (
                  <div
                    key={lineNum}
                    data-line-number={lineNum}
                    onClick={() => setHighlightedLine(lineNum)}
                    title={lineDiags ? lineDiags.map(d => `[${d.severity}] ${d.message}`).join('\n') : undefined}
                    style={{
                      display: 'flex',
                      alignItems: 'stretch',
                      background: isHighlighted
                        ? 'var(--accent-soft)'
                        : hasError
                          ? 'var(--danger-soft)'
                          : hasWarn
                            ? 'var(--warn-soft)'
                            : 'transparent',
                      minWidth: 'fit-content',
                    }}
                  >
                    <span
                      style={{
                        width: 52,
                        flexShrink: 0,
                        textAlign: 'right',
                        paddingRight: 12,
                        color: hasError ? 'var(--danger)' : hasWarn ? 'var(--warn)' : 'var(--muted)',
                        fontWeight: hasError || hasWarn ? 700 : 400,
                        userSelect: 'none',
                        borderRight: '1px solid var(--border-soft)',
                        fontSize: 11.5,
                      }}
                    >
                      {lineNum}
                    </span>
                    <span
                      style={{
                        flex: 1,
                        padding: '0 14px',
                        whiteSpace: 'pre',
                        textDecoration: hasError
                          ? 'underline wavy var(--danger)'
                          : hasWarn
                            ? 'underline wavy var(--warn)'
                            : undefined,
                      }}
                    >
                      {tokens.length === 0 ? ' ' : tokens.map((tok, ti) => (
                        <span key={ti} style={tokenStyle(tok.kind)}>
                          {tok.text}
                        </span>
                      ))}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Diagnostics Footer Strip */}
        {selectedPath && (
          <div
            style={{
              borderTop: '1px solid var(--border)',
              background: 'var(--surface-alt)',
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              onClick={() => setDiagExpanded(v => !v)}
              style={{
                width: '100%',
                border: 'none',
                background: 'transparent',
                padding: '6px 12px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                cursor: 'pointer',
                fontSize: 12,
                color: 'var(--text-2)',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontWeight: 600 }}>
                {diagExpanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                <span>Diagnostics</span>
                <span className={`badge ${activeErrorCount > 0 ? 'danger' : ''}`} style={{ fontSize: 10.5 }}>
                  {activeErrorCount} error{activeErrorCount === 1 ? '' : 's'}
                </span>
                <span className={`badge ${activeWarnCount > 0 ? 'warn' : ''}`} style={{ fontSize: 10.5 }}>
                  {activeWarnCount} warning{activeWarnCount === 1 ? '' : 's'}
                </span>
              </span>
              <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                {lang.toUpperCase()}
              </span>
            </button>

            {diagExpanded && activeFileDiagnostics.length > 0 && (
              <div
                style={{
                  maxHeight: 140,
                  overflowY: 'auto',
                  borderTop: '1px solid var(--border-soft)',
                  padding: '4px 8px 8px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 3,
                }}
              >
                {activeFileDiagnostics.map((d, idx) => {
                  const sevColor =
                    d.severity === 'error'
                      ? 'var(--danger)'
                      : d.severity === 'warning'
                        ? 'var(--warn)'
                        : 'var(--info)';
                  return (
                    <button
                      key={`${d.line}:${d.column}:${idx}`}
                      type="button"
                      onClick={() => jumpToLine(d.line)}
                      style={{
                        display: 'flex',
                        alignItems: 'baseline',
                        gap: 8,
                        padding: '4px 8px',
                        borderRadius: 6,
                        border: 'none',
                        background: 'transparent',
                        cursor: 'pointer',
                        textAlign: 'left',
                        fontSize: 12,
                        color: 'var(--text)',
                      }}
                    >
                      <span
                        className="mono"
                        style={{
                          fontSize: 10.5,
                          fontWeight: 700,
                          textTransform: 'uppercase',
                          color: sevColor,
                          width: 54,
                          flexShrink: 0,
                        }}
                      >
                        {d.severity}
                      </span>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--muted)', flexShrink: 0 }}>
                        Ln {d.line}:{d.column}
                      </span>
                      <span style={{ flex: 1, minWidth: 0 }}>{d.message}</span>
                      {(d.source || d.code) && (
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--muted)', flexShrink: 0 }}>
                          {[d.source, d.code].filter(Boolean).join(' ')}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
