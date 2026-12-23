import { lookup } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { createConnection, isIP } from 'node:net';
import { defineCapability, type Capability, type ExecutionContext, type Grantbound } from '@grantbound/core';
import { scrubEnv } from './sandbox.js';
import { redactSecretPatterns } from './secrets.js';
import { extractHtmlContent, isBlockedIpAddress } from './web-tools.js';

const DEFAULT_SESSION_ID = 'default';
const MAX_LOG_ENTRIES = 200;
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_VIEWPORT: BrowserViewport = { width: 1280, height: 800 };
const USER_AGENT = 'Grantbound-Browser-Agent/1.4 (+https://github.com/Grantbound/agent-harness)';

export const DEFAULT_PREVIEW_PORTS = [
  3000,
  3001,
  3002,
  4000,
  4173,
  4200,
  4321,
  5000,
  5173,
  5174,
  8000,
  8080,
  8081,
  8787,
  8888,
  9000,
] as const;

export const BROWSER_CAPABILITIES = [
  'browser.navigate',
  'browser.click',
  'browser.type',
  'browser.screenshot',
  'browser.eval_dom',
  'browser.console_logs',
  'browser.network_logs',
] as const;

export type BrowserCapabilityId = (typeof BROWSER_CAPABILITIES)[number];

export interface BrowserPolicyConfig {
  allowedDomains?: string[];
  deniedDomains?: string[];
  /** Allow localhost / loopback targets for previewing local dev servers (default: true). */
  allowLocalhost?: boolean;
  /** Optional explicit allowlist of loopback ports when allowLocalhost is true. */
  allowedLocalhostPorts?: number[];
  /** Loopback ports explicitly blocked (e.g., Studio's own control server port). */
  blockedPorts?: number[];
  /** Block non-localhost private/RFC1918/link-local IPs and internal domains (default: true). */
  blockPrivateIps?: boolean;
}

export interface BrowserViewport {
  width: number;
  height: number;
}

export type BrowserSessionStatus = 'idle' | 'active' | 'human_control' | 'closed';
export type BrowserDriverKind = 'playwright' | 'http-dom';
export type BrowserConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug';

export interface BrowserConsoleLog {
  level: BrowserConsoleLevel;
  text: string;
  timestamp: string;
  source?: string;
}

export interface BrowserNetworkLog {
  method: string;
  url: string;
  status?: number;
  contentType?: string;
  durationMs?: number;
  ok?: boolean;
  error?: string;
  timestamp: string;
}

export interface BrowserSessionState {
  id: string;
  url: string;
  title: string;
  status: BrowserSessionStatus;
  consoleLogs: BrowserConsoleLog[];
  networkLogs: BrowserNetworkLog[];
  lastScreenshotBase64?: string;
  lastScreenshotMimeType?: 'image/png' | 'image/svg+xml';
  viewport: BrowserViewport;
  driver: BrowserDriverKind;
  scrollY: number;
  lastStatusCode?: number;
  createdAt: string;
  updatedAt: string;
}

export type BrowserSessionUpdateKind =
  | 'navigate'
  | 'click'
  | 'type'
  | 'scroll'
  | 'screenshot'
  | 'console'
  | 'network'
  | 'human_control'
  | 'close';

export interface BrowserSessionUpdateEvent {
  type: BrowserSessionUpdateKind;
  sessionId: string;
  state: BrowserSessionState;
  timestamp: string;
}

export interface BrowserNavigateResult {
  sessionId: string;
  url: string;
  title: string;
  status: number;
  driver: BrowserDriverKind;
  textPreview: string;
  linksCount: number;
  inputsCount: number;
  screenshotBase64?: string;
  screenshotMimeType?: 'image/png' | 'image/svg+xml';
}

export interface BrowserClickCoords {
  x: number;
  y: number;
}

export interface BrowserClickResult {
  sessionId: string;
  clicked: true;
  target: string | BrowserClickCoords;
  navigated?: boolean;
  url: string;
  title: string;
  driver: BrowserDriverKind;
}

export interface BrowserTypeResult {
  sessionId: string;
  selector: string;
  length: number;
  url: string;
  driver: BrowserDriverKind;
}

export interface BrowserScrollResult {
  sessionId: string;
  deltaY: number;
  scrollY: number;
  driver: BrowserDriverKind;
}

export interface BrowserScreenshotResult {
  sessionId: string;
  driver: BrowserDriverKind;
  url: string;
  title: string;
  viewport: BrowserViewport;
  mimeType: 'image/png' | 'image/svg+xml';
  base64: string;
  dataUrl: string;
}

export interface BrowserEvalDomResult {
  sessionId: string;
  expression: string;
  value: unknown;
  driver: BrowserDriverKind;
  url: string;
}

export interface LocalPreviewTarget {
  port: number;
  host: '127.0.0.1' | '::1';
  url: string;
  latencyMs: number;
}

export type BrowserDnsLookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface PlaywrightRouteLike {
  request(): { url(): string };
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
}

export interface PlaywrightPageLike {
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<{ status(): number } | null>;
  title(): Promise<string>;
  url(): string;
  click(selector: string, options?: { timeout?: number }): Promise<void>;
  fill(selector: string, value: string, options?: { timeout?: number }): Promise<void>;
  screenshot(options?: { type?: 'png' | 'jpeg'; fullPage?: boolean }): Promise<Buffer>;
  evaluate<T = unknown, Arg = unknown>(pageFunction: ((arg: Arg) => T) | string, arg?: Arg): Promise<T>;
  mouse: {
    click(x: number, y: number): Promise<void>;
    wheel(deltaX: number, deltaY: number): Promise<void>;
  };
  route?(url: string, handler: (route: PlaywrightRouteLike) => Promise<void> | void): Promise<void>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  close(): Promise<void>;
}

export interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

export interface PlaywrightBrowserLike {
  newContext(options?: { viewport?: BrowserViewport; userAgent?: string }): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
}

export interface PlaywrightModuleLike {
  chromium: {
    launch(options?: { headless?: boolean; env?: Record<string, string> }): Promise<PlaywrightBrowserLike>;
  };
}

export interface BrowserSessionManagerOptions {
  policy?: BrowserPolicyConfig;
  preferredDriver?: 'auto' | BrowserDriverKind;
  defaultViewport?: BrowserViewport;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  dnsLookup?: BrowserDnsLookup;
  playwrightLoader?: () => Promise<PlaywrightModuleLike | null>;
}

// ---------------------------------------------------------------------------
// 1. Domain Policy & URL Guard
// ---------------------------------------------------------------------------

function normalizeHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function ipv4FromMappedIpv6(clean: string): string | null {
  if (!clean.startsWith('::ffff:')) return null;
  const rest = clean.slice('::ffff:'.length);
  if (isIP(rest) === 4) return rest;
  const hexParts = rest.split(':');
  if (hexParts.length === 2) {
    const hi = parseInt(hexParts[0] ?? '', 16);
    const lo = parseInt(hexParts[1] ?? '', 16);
    if (Number.isFinite(hi) && Number.isFinite(lo)) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

export function isLocalhostHostname(hostname: string): boolean {
  const clean = normalizeHost(hostname);
  if (!clean) return false;
  if (clean === 'localhost' || clean.endsWith('.localhost')) return true;
  if (clean === '::1') return true;
  if (isIP(clean) === 4 && clean.startsWith('127.')) return true;
  const mappedV4 = ipv4FromMappedIpv6(clean);
  if (mappedV4 && mappedV4.startsWith('127.')) return true;
  return false;
}

export function isCloudMetadataTarget(hostnameOrIp: string): boolean {
  const clean = normalizeHost(hostnameOrIp);
  if (!clean) return false;
  if (
    clean === 'metadata.google.internal'
    || clean === 'metadata.goog'
    || clean === 'metadata'
    || clean === 'instance-data'
    || clean === 'fd00:ec2::254'
    || clean === '100.100.100.200'
  ) {
    return true;
  }
  if (clean.startsWith('169.254.')) return true;
  const mappedV4 = ipv4FromMappedIpv6(clean);
  if (mappedV4 && (mappedV4.startsWith('169.254.') || mappedV4 === '100.100.100.200')) {
    return true;
  }
  return false;
}

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function matchesDomainPattern(host: string, port: string, rawPattern: string): boolean {
  const trimmed = rawPattern
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/\.$/, '');
  if (!trimmed) return false;

  const hasPortInPattern = !trimmed.startsWith('[') && /:\d+$/.test(trimmed);
  const candidate = hasPortInPattern ? `${host}:${port}` : host;

  if (trimmed.includes('*') || trimmed.includes('?')) {
    const regexStr = `^${trimmed
      .split('*')
      .map(seg => seg.split('?').map(escapeRegexLiteral).join('.'))
      .join('.*')}$`;
    return new RegExp(regexStr, 'i').test(candidate);
  }

  if (hasPortInPattern) {
    return candidate === trimmed;
  }
  return host === trimmed || host.endsWith(`.${trimmed}`);
}

function isInternalPrivateHostname(cleanHost: string): boolean {
  return cleanHost.endsWith('.internal') || cleanHost.endsWith('.local');
}

/**
 * Synchronous URL & domain policy validator for browser navigation.
 * Enforces http(s) protocol, rejects embedded credentials and dangerous schemes
 * (`file:`, `javascript:`, `data:`), always blocks cloud metadata endpoints,
 * enforces `deniedDomains` / `allowedDomains` globs, and applies `allowLocalhost`
 * (default `true`) and `blockPrivateIps` (default `true` for non-localhost).
 */
export function validateBrowserUrl(rawUrl: string, policy?: BrowserPolicyConfig): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('BROWSER_INVALID_URL: url must be a non-empty http:// or https:// URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('BROWSER_INVALID_URL: url must be a valid http:// or https:// URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`BROWSER_INVALID_URL: scheme "${parsed.protocol}" is forbidden; only http:// and https:// are allowed`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('BROWSER_INVALID_URL: embedded credentials in URL are not allowed');
  }

  const cleanHost = normalizeHost(parsed.hostname);
  if (!cleanHost) {
    throw new Error('BROWSER_INVALID_URL: hostname is empty');
  }

  // Reject integer/octal/hex IPv4 obfuscation if not already canonicalized
  if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(cleanHost)) {
    throw new Error(`BROWSER_SSRF_BLOCKED: obfuscated numeric host "${cleanHost}" is not allowed`);
  }

  // Cloud metadata targets are unconditionally blocked regardless of policy flags
  if (isCloudMetadataTarget(cleanHost)) {
    throw new Error(`BROWSER_SSRF_BLOCKED: cloud metadata endpoint "${cleanHost}" is forbidden`);
  }

  const allowLocalhost = policy?.allowLocalhost ?? true;
  const blockPrivateIps = policy?.blockPrivateIps ?? true;
  const isLocal = isLocalhostHostname(cleanHost);
  const effectivePort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  const effectivePortNum = Number(effectivePort);

  if (isLocal) {
    if (!allowLocalhost) {
      throw new Error(`BROWSER_SSRF_BLOCKED: localhost target "${cleanHost}" is disabled by browser policy`);
    }
    if (policy?.blockedPorts && policy.blockedPorts.includes(effectivePortNum)) {
      throw new Error(`BROWSER_SSRF_BLOCKED: localhost port ${effectivePortNum} is blocked by browser policy`);
    }
    if (
      policy?.allowedLocalhostPorts
      && policy.allowedLocalhostPorts.length > 0
      && !policy.allowedLocalhostPorts.includes(effectivePortNum)
    ) {
      throw new Error(`BROWSER_SSRF_BLOCKED: localhost port ${effectivePortNum} is not in allowedLocalhostPorts`);
    }
  }

  if (!isLocal && blockPrivateIps) {
    if (isIP(cleanHost) !== 0 && isBlockedIpAddress(cleanHost)) {
      throw new Error(`BROWSER_SSRF_BLOCKED: private or reserved IP "${cleanHost}" is blocked by browser policy`);
    }
    if (isInternalPrivateHostname(cleanHost)) {
      throw new Error(`BROWSER_SSRF_BLOCKED: internal hostname "${cleanHost}" is blocked by browser policy`);
    }
  }

  // Denylist always takes precedence
  const denied = (policy?.deniedDomains ?? []).filter(d => typeof d === 'string' && d.trim().length > 0);
  if (denied.some(pattern => matchesDomainPattern(cleanHost, effectivePort, pattern))) {
    throw new Error(`BROWSER_POLICY_DENIED: host "${cleanHost}" matches deniedDomains policy`);
  }

  // Allowlist (when non-empty) restricts navigation strictly to matching domains
  const allowed = (policy?.allowedDomains ?? []).filter(d => typeof d === 'string' && d.trim().length > 0);
  if (allowed.length > 0 && !allowed.some(pattern => matchesDomainPattern(cleanHost, effectivePort, pattern))) {
    throw new Error(`BROWSER_POLICY_DENIED: host "${cleanHost}" is not in allowedDomains policy`);
  }

  return parsed;
}

/**
 * Full async validation combining `validateBrowserUrl` with DNS resolution checks
 * to block DNS rebinding to cloud metadata or private/loopback IPs from external hosts.
 */
export async function validateBrowserUrlWithDns(
  rawUrl: string,
  policy?: BrowserPolicyConfig,
  dnsLookup?: BrowserDnsLookup,
): Promise<URL> {
  const parsed = validateBrowserUrl(rawUrl, policy);
  const cleanHost = normalizeHost(parsed.hostname);
  const blockPrivateIps = policy?.blockPrivateIps ?? true;

  // Localhost (when explicitly allowed) and literal IPs were already validated synchronously
  if (isLocalhostHostname(cleanHost) || isIP(cleanHost) !== 0) {
    return parsed;
  }

  const resolver = dnsLookup ?? (async (host: string) => lookup(host, { all: true }));
  let records: Array<{ address: string; family: number }>;
  try {
    records = await resolver(cleanHost);
  } catch (err) {
    throw new Error(`BROWSER_DNS_FAILED: could not resolve "${cleanHost}": ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!records || records.length === 0) {
    throw new Error(`BROWSER_DNS_FAILED: no DNS records found for "${cleanHost}"`);
  }

  for (const rec of records) {
    if (isCloudMetadataTarget(rec.address)) {
      throw new Error(`BROWSER_SSRF_BLOCKED: host "${cleanHost}" resolved to cloud metadata IP ${rec.address}`);
    }
    if (blockPrivateIps && isBlockedIpAddress(rec.address)) {
      throw new Error(`BROWSER_SSRF_BLOCKED: host "${cleanHost}" resolved to private/reserved IP ${rec.address}`);
    }
  }

  return parsed;
}

// ---------------------------------------------------------------------------
// 2. Lightweight HTML/DOM Model & SVG Wireframe Preview (http-dom driver)
// ---------------------------------------------------------------------------

interface ParsedLink {
  text: string;
  href: string;
  resolvedHref: string;
  id?: string;
  className?: string;
}

interface ParsedButton {
  text: string;
  id?: string;
  name?: string;
  type: string;
  className?: string;
  formIndex?: number;
}

interface ParsedInput {
  tag: 'input' | 'textarea' | 'select';
  type: string;
  name?: string;
  id?: string;
  placeholder?: string;
  value: string;
  className?: string;
  formIndex?: number;
}

interface ParsedForm {
  action: string;
  resolvedAction: string;
  method: 'GET' | 'POST';
  id?: string;
}

interface ParsedHeading {
  level: number;
  text: string;
}

interface HttpDomDocument {
  url: string;
  status: number;
  contentType: string;
  title: string;
  text: string;
  rawHtml: string;
  headings: ParsedHeading[];
  links: ParsedLink[];
  buttons: ParsedButton[];
  inputs: ParsedInput[];
  forms: ParsedForm[];
}

function decodeHtml(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}

function parseAttributes(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrString)) !== null) {
    const key = (m[1] ?? '').toLowerCase();
    if (!key) continue;
    const rawVal = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = decodeHtml(rawVal);
  }
  return attrs;
}

function stripTags(html: string): string {
  return decodeHtml(html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

function resolveRelativeUrl(href: string, baseUrl: string): string {
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
}

function parseHttpDomDocument(url: string, status: number, contentType: string, rawBody: string): HttpDomDocument {
  const isHtml = /text\/html|application\/xhtml\+xml/i.test(contentType) || /^\s*<(?:!doctype|html|head|body)/i.test(rawBody);
  if (!isHtml) {
    return {
      url,
      status,
      contentType,
      title: url,
      text: rawBody,
      rawHtml: rawBody,
      headings: [],
      links: [],
      buttons: [],
      inputs: [],
      forms: [],
    };
  }

  const extracted = extractHtmlContent(rawBody, 'text');
  const title = extracted.title ?? '';

  // Track form spans so inputs/buttons can be associated with their enclosing form
  const forms: ParsedForm[] = [];
  const formSpans: Array<{ index: number; start: number; end: number }> = [];
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let fm: RegExpExecArray | null;
  while ((fm = formRe.exec(rawBody)) !== null) {
    const attrs = parseAttributes(fm[1] ?? '');
    const action = attrs.action ?? '';
    const methodRaw = (attrs.method ?? 'GET').toUpperCase();
    const index = forms.length;
    forms.push({
      action,
      resolvedAction: action ? resolveRelativeUrl(action, url) : url,
      method: methodRaw === 'POST' ? 'POST' : 'GET',
      ...(attrs.id ? { id: attrs.id } : {}),
    });
    formSpans.push({ index, start: fm.index, end: fm.index + fm[0].length });
  }

  const findFormIndex = (offset: number): number | undefined => {
    const span = formSpans.find(s => offset >= s.start && offset <= s.end);
    return span?.index;
  };

  // Headings
  const headings: ParsedHeading[] = [];
  const headingRe = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let hm: RegExpExecArray | null;
  while ((hm = headingRe.exec(rawBody)) !== null) {
    const text = stripTags(hm[2] ?? '');
    if (text) headings.push({ level: Number(hm[1]), text });
  }

  // Links
  const links: ParsedLink[] = [];
  const linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let lm: RegExpExecArray | null;
  while ((lm = linkRe.exec(rawBody)) !== null) {
    const attrs = parseAttributes(lm[1] ?? '');
    if (!attrs.href) continue;
    links.push({
      text: stripTags(lm[2] ?? ''),
      href: attrs.href,
      resolvedHref: resolveRelativeUrl(attrs.href, url),
      ...(attrs.id ? { id: attrs.id } : {}),
      ...(attrs.class ? { className: attrs.class } : {}),
    });
  }

  // Buttons
  const buttons: ParsedButton[] = [];
  const btnRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  let bm: RegExpExecArray | null;
  while ((bm = btnRe.exec(rawBody)) !== null) {
    const attrs = parseAttributes(bm[1] ?? '');
    const formIndex = findFormIndex(bm.index);
    buttons.push({
      text: stripTags(bm[2] ?? ''),
      type: (attrs.type ?? 'submit').toLowerCase(),
      ...(attrs.id ? { id: attrs.id } : {}),
      ...(attrs.name ? { name: attrs.name } : {}),
      ...(attrs.class ? { className: attrs.class } : {}),
      ...(formIndex !== undefined ? { formIndex } : {}),
    });
  }

  // Inputs, textareas, selects
  const inputs: ParsedInput[] = [];
  const inputRe = /<input\b([^>]*)\/?>/gi;
  let im: RegExpExecArray | null;
  while ((im = inputRe.exec(rawBody)) !== null) {
    const attrs = parseAttributes(im[1] ?? '');
    const type = (attrs.type ?? 'text').toLowerCase();
    const formIndex = findFormIndex(im.index);
    if (type === 'submit' || type === 'button') {
      buttons.push({
        text: attrs.value ?? attrs.name ?? type,
        type,
        ...(attrs.id ? { id: attrs.id } : {}),
        ...(attrs.name ? { name: attrs.name } : {}),
        ...(attrs.class ? { className: attrs.class } : {}),
        ...(formIndex !== undefined ? { formIndex } : {}),
      });
    } else {
      inputs.push({
        tag: 'input',
        type,
        value: attrs.value ?? '',
        ...(attrs.name ? { name: attrs.name } : {}),
        ...(attrs.id ? { id: attrs.id } : {}),
        ...(attrs.placeholder ? { placeholder: attrs.placeholder } : {}),
        ...(attrs.class ? { className: attrs.class } : {}),
        ...(formIndex !== undefined ? { formIndex } : {}),
      });
    }
  }

  const textareaRe = /<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi;
  let tm: RegExpExecArray | null;
  while ((tm = textareaRe.exec(rawBody)) !== null) {
    const attrs = parseAttributes(tm[1] ?? '');
    const formIndex = findFormIndex(tm.index);
    inputs.push({
      tag: 'textarea',
      type: 'textarea',
      value: decodeHtml(tm[2] ?? ''),
      ...(attrs.name ? { name: attrs.name } : {}),
      ...(attrs.id ? { id: attrs.id } : {}),
      ...(attrs.placeholder ? { placeholder: attrs.placeholder } : {}),
      ...(attrs.class ? { className: attrs.class } : {}),
      ...(formIndex !== undefined ? { formIndex } : {}),
    });
  }

  return {
    url,
    status,
    contentType,
    title,
    text: extracted.content,
    rawHtml: rawBody,
    headings,
    links,
    buttons,
    inputs,
    forms,
  };
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateLine(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

function renderWireframeSvg(doc: HttpDomDocument | undefined, viewport: BrowserViewport, scrollY: number): string {
  const w = Math.max(320, viewport.width);
  const h = Math.max(240, viewport.height);
  const urlDisplay = truncateLine(doc?.url || 'about:blank', 96);
  const titleDisplay = truncateLine(doc?.title || '(Untitled page)', 72);
  const statusText = doc ? `HTTP ${doc.status}` : 'IDLE';
  const statusColor = doc ? (doc.status >= 400 ? '#dc2626' : '#16a34a') : '#64748b';

  const lines: string[] = [];
  if (doc) {
    const bodyLines = doc.text
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean);
    const skipLines = Math.max(0, Math.floor(scrollY / 24));
    for (const line of bodyLines.slice(skipLines, skipLines + 18)) {
      lines.push(truncateLine(line, 110));
    }
  } else {
    lines.push('No page loaded. Call browser.navigate to open a URL.');
  }

  let y = 128;
  const textEls = lines
    .map(line => {
      const el = `<text x="32" y="${y}" font-family="ui-sans-serif, system-ui, sans-serif" font-size="14" fill="#cbd5e1">${escapeXml(line)}</text>`;
      y += 22;
      return el;
    })
    .join('\n  ');

  const inputPreview = (doc?.inputs ?? []).slice(0, 4).map((inp, idx) => {
    const iy = Math.min(h - 110, Math.max(y + 12, 340)) + idx * 34;
    const label = inp.name || inp.id || inp.placeholder || inp.type;
    const val = inp.type === 'password' ? '[REDACTED_PASSWORD]' : (inp.value || inp.placeholder || '');
    return `<rect x="32" y="${iy}" width="420" height="26" rx="4" fill="#1e293b" stroke="#475569"/>`
      + `<text x="42" y="${iy + 17}" font-family="ui-monospace, monospace" font-size="12" fill="#e2e8f0">${escapeXml(truncateLine(`${label}: ${val}`, 54))}</text>`;
  }).join('\n  ');

  const linksSummary = doc
    ? `Links: ${doc.links.length} · Buttons: ${doc.buttons.length} · Inputs: ${doc.inputs.length} · ScrollY: ${scrollY}px`
    : 'Driver: http-dom';

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`,
    `  <rect width="${w}" height="${h}" fill="#0f172a"/>`,
    `  <rect x="0" y="0" width="${w}" height="48" fill="#1e293b"/>`,
    `  <circle cx="22" cy="24" r="6" fill="#ef4444"/>`,
    `  <circle cx="42" cy="24" r="6" fill="#f59e0b"/>`,
    `  <circle cx="62" cy="24" r="6" fill="#22c55e"/>`,
    `  <rect x="84" y="10" width="${w - 230}" height="28" rx="6" fill="#0f172a" stroke="#334155"/>`,
    `  <text x="96" y="29" font-family="ui-monospace, monospace" font-size="13" fill="#94a3b8">${escapeXml(urlDisplay)}</text>`,
    `  <rect x="${w - 134}" y="12" width="118" height="24" rx="12" fill="${statusColor}"/>`,
    `  <text x="${w - 75}" y="28" text-anchor="middle" font-family="ui-sans-serif, system-ui, sans-serif" font-size="12" font-weight="600" fill="#ffffff">${escapeXml(statusText)}</text>`,
    `  <text x="32" y="88" font-family="ui-sans-serif, system-ui, sans-serif" font-size="22" font-weight="700" fill="#f8fafc">${escapeXml(titleDisplay)}</text>`,
    `  <line x1="32" y1="102" x2="${w - 32}" y2="102" stroke="#334155"/>`,
    `  ${textEls}`,
    `  ${inputPreview}`,
    `  <rect x="0" y="${h - 32}" width="${w}" height="32" fill="#1e293b"/>`,
    `  <text x="16" y="${h - 11}" font-family="ui-monospace, monospace" font-size="12" fill="#94a3b8">http-dom wireframe · ${escapeXml(linksSummary)}</text>`,
    `</svg>`,
  ].join('\n');
}

function matchesSelectorOnAttrs(
  selector: string,
  meta: { tag?: string; id?: string; name?: string; className?: string; text?: string; href?: string; type?: string; placeholder?: string },
): boolean {
  const sel = selector.trim();
  if (!sel) return false;
  if (sel.startsWith('#')) {
    return meta.id === sel.slice(1);
  }
  if (sel.startsWith('.')) {
    const cls = sel.slice(1);
    return (meta.className ?? '').split(/\s+/).includes(cls);
  }
  if (sel.toLowerCase().startsWith('text=')) {
    const needle = sel.slice(5).trim().toLowerCase();
    return (meta.text ?? '').toLowerCase().includes(needle);
  }
  const attrMatch = sel.match(/^([a-z0-9]*)?\[([a-z0-9_-]+)([*^$]?=)["']?([^"'\]]+)["']?\]$/i);
  if (attrMatch) {
    const tagPart = (attrMatch[1] ?? '').toLowerCase();
    const attrName = (attrMatch[2] ?? '').toLowerCase();
    const op = attrMatch[3] ?? '=';
    const expected = attrMatch[4] ?? '';
    if (tagPart && meta.tag && meta.tag.toLowerCase() !== tagPart) return false;
    const actual =
      attrName === 'id' ? meta.id
        : attrName === 'name' ? meta.name
          : attrName === 'href' ? meta.href
            : attrName === 'type' ? meta.type
              : attrName === 'placeholder' ? meta.placeholder
                : attrName === 'class' ? meta.className
                  : undefined;
    if (actual === undefined) return false;
    if (op === '*=') return actual.includes(expected);
    if (op === '^=') return actual.startsWith(expected);
    if (op === '$=') return actual.endsWith(expected);
    return actual === expected;
  }
  // Tag name (e.g., 'a', 'button', 'input', 'textarea')
  if (/^[a-z][a-z0-9]*$/i.test(sel) && meta.tag) {
    return meta.tag.toLowerCase() === sel.toLowerCase();
  }
  // Fallback: exact or case-insensitive substring on visible text or placeholder
  const lower = sel.toLowerCase();
  if (meta.text && meta.text.toLowerCase().includes(lower)) return true;
  if (meta.placeholder && meta.placeholder.toLowerCase().includes(lower)) return true;
  return false;
}

const MUTATING_DOM_EXPR_RE =
  /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|eval|Function|import|open|close|submit|click|focus|remove|appendChild|insertBefore|replaceChild|setAttribute|removeAttribute|write|writeln)\s*\(|\b(?:localStorage|sessionStorage|indexedDB)\s*\.\s*(?:setItem|removeItem|clear)|\bdocument\s*\.\s*cookie\s*=|\.(?:innerHTML|outerHTML|textContent|value|src|href)\s*=[^=]/i;

const MAX_SELECTOR_MATCHES = 100;
const MAX_HTML_SELECTOR_LEN = 128;

function redactBrowserValue(value: unknown, depth = 0): unknown {
  if (depth > 16) return value;
  if (typeof value === 'string') return redactSecretPatterns(value);
  if (Array.isArray(value)) return value.map(item => redactBrowserValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactBrowserValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

function assertReadOnlyDomExpression(expression: string): void {
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new Error('BROWSER_EVAL_EXPRESSION_REQUIRED: expression must be non-empty');
  }
  if (trimmed.length > 2000) {
    throw new Error('BROWSER_EVAL_EXPRESSION_TOO_LONG: expression exceeds 2000 characters');
  }
  if (MUTATING_DOM_EXPR_RE.test(trimmed)) {
    throw new Error('BROWSER_EVAL_READONLY_VIOLATION: eval_dom only permits read-only DOM queries and text extraction');
  }
}

function queryHttpDom(doc: HttpDomDocument | undefined, expression: string): unknown {
  assertReadOnlyDomExpression(expression);
  if (!doc) return null;
  const expr = expression.trim();

  if (expr === 'document.title' || expr === 'title') return doc.title;
  if (expr === 'document.URL' || expr === 'location.href' || expr === 'window.location.href' || expr === 'url') {
    return doc.url;
  }
  if (expr === 'document.body.innerText' || expr === 'document.body.textContent' || expr === 'body' || expr === 'text') {
    return doc.text;
  }
  if (expr === 'links') return doc.links.map(l => ({ text: l.text, href: l.resolvedHref }));
  if (expr === 'headings') return doc.headings;
  if (expr === 'inputs') {
    return doc.inputs.map(i => ({
      tag: i.tag,
      type: i.type,
      name: i.name,
      id: i.id,
      value: i.type === 'password' ? '[REDACTED_PASSWORD]' : i.value,
    }));
  }
  if (expr === 'forms') return doc.forms;

  // document.querySelectorAll('...').length
  const qsaLenMatch = expr.match(/^document\.querySelectorAll\(\s*(['"])(.+?)\1\s*\)\.length$/);
  if (qsaLenMatch) {
    const sel = qsaLenMatch[2]!;
    return queryHttpDomSelector(doc, sel).length;
  }

  // document.querySelector('...')?.textContent / .innerText / .value / .getAttribute('...')
  const qsMatch = expr.match(
    /^document\.querySelector\(\s*(['"])(.+?)\1\s*\)(?:\??\.(textContent|innerText|value|href)|(?:\??\.getAttribute\(\s*(['"])(.+?)\4\s*\)))?$/,
  );
  if (qsMatch) {
    const sel = qsMatch[2]!;
    const prop = qsMatch[3];
    const attrName = qsMatch[5];
    const matches = queryHttpDomSelector(doc, sel);
    const first = matches[0];
    if (!first) return null;
    if (attrName) return first.attrs[attrName.toLowerCase()] ?? null;
    if (prop === 'value') return first.value ?? null;
    if (prop === 'href') return first.attrs.href ?? null;
    return first.text;
  }

  // Direct CSS selector query (e.g. 'h1', 'a', '#main', '.hero', 'input[name="q"]')
  const matches = queryHttpDomSelector(doc, expr);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0]!.value !== undefined ? matches[0]!.value : matches[0]!.text;
  return matches.map(m => (m.value !== undefined ? m.value : m.text));
}

function queryHttpDomSelector(
  doc: HttpDomDocument,
  selector: string,
): Array<{ text: string; value?: string; attrs: Record<string, string> }> {
  const sel = selector.trim();
  const out: Array<{ text: string; value?: string; attrs: Record<string, string> }> = [];

  // Heading tag match (h1..h6)
  const headingTag = sel.match(/^h([1-6])$/i);
  if (headingTag) {
    const level = Number(headingTag[1]);
    for (const h of doc.headings) {
      if (h.level === level) out.push({ text: h.text, attrs: {} });
    }
    return out;
  }

  // Links
  for (const l of doc.links) {
    if (matchesSelectorOnAttrs(sel, { tag: 'a', id: l.id, className: l.className, text: l.text, href: l.href })) {
      out.push({ text: l.text, attrs: { href: l.resolvedHref, ...(l.id ? { id: l.id } : {}) } });
    }
  }
  if (out.length > 0 && /^a(?:\b|\[|#|\.)/i.test(sel)) return out;

  // Buttons
  for (const b of doc.buttons) {
    if (matchesSelectorOnAttrs(sel, { tag: 'button', id: b.id, name: b.name, className: b.className, text: b.text, type: b.type })) {
      out.push({ text: b.text, attrs: { type: b.type, ...(b.id ? { id: b.id } : {}) } });
    }
  }

  // Inputs (never expose password field values)
  for (const i of doc.inputs) {
    if (matchesSelectorOnAttrs(sel, { tag: i.tag, id: i.id, name: i.name, className: i.className, type: i.type, placeholder: i.placeholder })) {
      const safeVal = i.type === 'password' ? '[REDACTED_PASSWORD]' : i.value;
      out.push({ text: safeVal, value: safeVal, attrs: { type: i.type, ...(i.name ? { name: i.name } : {}), ...(i.id ? { id: i.id } : {}) } });
    }
  }

  if (out.length > 0) return out;
  if (sel.length > MAX_HTML_SELECTOR_LEN) return out;

  // Generic tag/id/class bounded search in raw HTML for elements like <p>, <div id="app">, <span class="badge">
  if (sel.startsWith('#') && /^#[a-zA-Z0-9_-]{1,120}$/.test(sel)) {
    const idVal = sel.slice(1);
    const idEsc = escapeRegexLiteral(idVal);
    const re = new RegExp(`<([a-z0-9]+)\\b[^>]{0,1024}\\bid\\s*=\\s*["']${idEsc}["'][^>]{0,1024}>([\\s\\S]{0,65536}?)<\\/\\1>`, 'gi');
    let m: RegExpExecArray | null;
    while ((m = re.exec(doc.rawHtml)) !== null && out.length < MAX_SELECTOR_MATCHES) {
      out.push({ text: stripTags(m[2] ?? ''), attrs: { id: idVal } });
    }
    return out;
  }

  if (sel.startsWith('.') && /^\.[a-zA-Z0-9_-]{1,120}$/.test(sel)) {
    const clsVal = sel.slice(1);
    const clsEsc = escapeRegexLiteral(clsVal);
    const re = new RegExp(`<([a-z0-9]+)\\b[^>]{0,1024}\\bclass\\s*=\\s*["'][^"']{0,512}\\b${clsEsc}\\b[^"']{0,512}["'][^>]{0,1024}>([\\s\\S]{0,65536}?)<\\/\\1>`, 'gi');
    let m: RegExpExecArray | null;
    while ((m = re.exec(doc.rawHtml)) !== null && out.length < MAX_SELECTOR_MATCHES) {
      out.push({ text: stripTags(m[2] ?? ''), attrs: { class: clsVal } });
    }
    return out;
  }

  if (/^[a-z][a-z0-9]{0,31}$/i.test(sel)) {
    const tagEsc = escapeRegexLiteral(sel.toLowerCase());
    const re = new RegExp(`<${tagEsc}\\b[^>]{0,1024}>([\\s\\S]{0,65536}?)<\\/${tagEsc}>`, 'gi');
    let m: RegExpExecArray | null;
    while ((m = re.exec(doc.rawHtml)) !== null && out.length < MAX_SELECTOR_MATCHES) {
      out.push({ text: stripTags(m[1] ?? ''), attrs: {} });
    }
  }

  return out;
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.slice(0, remaining));
          total += remaining;
        }
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

// ---------------------------------------------------------------------------
// 3. BrowserSessionManager
// ---------------------------------------------------------------------------

interface InternalBrowserSession {
  state: BrowserSessionState;
  doc?: HttpDomDocument;
  pwContext?: PlaywrightContextLike;
  pwPage?: PlaywrightPageLike;
}

function cloneState(s: BrowserSessionState): BrowserSessionState {
  return {
    ...s,
    viewport: { ...s.viewport },
    consoleLogs: s.consoleLogs.map(l => ({ ...l })),
    networkLogs: s.networkLogs.map(l => ({ ...l })),
  };
}

function normalizeSessionId(sessionId?: string): string {
  const clean = typeof sessionId === 'string' ? sessionId.trim() : '';
  return clean || DEFAULT_SESSION_ID;
}

async function defaultPlaywrightLoader(): Promise<PlaywrightModuleLike | null> {
  for (const pkgName of ['playwright', 'playwright-core']) {
    try {
      const mod = (await import(pkgName)) as unknown as PlaywrightModuleLike;
      if (mod?.chromium && typeof mod.chromium.launch === 'function') {
        return mod;
      }
    } catch {
      // Optional dependency not installed — try next or fall back to http-dom
    }
  }
  return null;
}

export class BrowserSessionManager extends EventEmitter {
  private readonly policy: BrowserPolicyConfig;
  private readonly preferredDriver: 'auto' | BrowserDriverKind;
  private readonly defaultViewport: BrowserViewport;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly dnsLookup?: BrowserDnsLookup;
  private readonly playwrightLoader: () => Promise<PlaywrightModuleLike | null>;

  private readonly sessions = new Map<string, InternalBrowserSession>();
  private resolvedDriver: BrowserDriverKind | null = null;
  private pwBrowser: PlaywrightBrowserLike | null = null;
  private driverInitPromise: Promise<BrowserDriverKind> | null = null;

  constructor(options: BrowserSessionManagerOptions = {}) {
    super();
    this.policy = { ...(options.policy ?? {}) };
    this.preferredDriver = options.preferredDriver ?? 'auto';
    this.defaultViewport = options.defaultViewport ? { ...options.defaultViewport } : { ...DEFAULT_VIEWPORT };
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.dnsLookup = options.dnsLookup;
    this.playwrightLoader = options.playwrightLoader ?? defaultPlaywrightLoader;
  }

  /** Add a loopback port to the browser policy's blockedPorts list (e.g. Studio's own HTTP server port). */
  addBlockedPort(port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    const existing = this.policy.blockedPorts ?? [];
    if (!existing.includes(port)) {
      this.policy.blockedPorts = [...existing, port];
    }
  }

  override on(eventName: 'update', listener: (event: BrowserSessionUpdateEvent) => void): this;
  override on(eventName: string | symbol, listener: (...args: unknown[]) => void): this;
  override on(eventName: string | symbol, listener: (...args: any[]) => void): this {
    return super.on(eventName, listener);
  }

  override off(eventName: 'update', listener: (event: BrowserSessionUpdateEvent) => void): this;
  override off(eventName: string | symbol, listener: (...args: unknown[]) => void): this;
  override off(eventName: string | symbol, listener: (...args: any[]) => void): this {
    return super.off(eventName, listener);
  }

  override once(eventName: 'update', listener: (event: BrowserSessionUpdateEvent) => void): this;
  override once(eventName: string | symbol, listener: (...args: unknown[]) => void): this;
  override once(eventName: string | symbol, listener: (...args: any[]) => void): this {
    return super.once(eventName, listener);
  }

  private emitUpdate(type: BrowserSessionUpdateKind, session: InternalBrowserSession): void {
    const timestamp = new Date().toISOString();
    session.state.updatedAt = timestamp;
    const payload: BrowserSessionUpdateEvent = {
      type,
      sessionId: session.state.id,
      state: cloneState(session.state),
      timestamp,
    };
    this.emit('update', payload);
  }

  private pushConsoleLog(session: InternalBrowserSession, entry: Omit<BrowserConsoleLog, 'timestamp'> & { timestamp?: string }): void {
    const log: BrowserConsoleLog = {
      level: entry.level,
      text: redactSecretPatterns(entry.text),
      timestamp: entry.timestamp ?? new Date().toISOString(),
      ...(entry.source ? { source: entry.source } : {}),
    };
    session.state.consoleLogs.push(log);
    if (session.state.consoleLogs.length > MAX_LOG_ENTRIES) {
      session.state.consoleLogs.splice(0, session.state.consoleLogs.length - MAX_LOG_ENTRIES);
    }
  }

  private pushNetworkLog(session: InternalBrowserSession, entry: Omit<BrowserNetworkLog, 'timestamp'> & { timestamp?: string }): void {
    const log: BrowserNetworkLog = {
      method: entry.method,
      url: entry.url,
      ...(entry.status !== undefined ? { status: entry.status } : {}),
      ...(entry.contentType ? { contentType: entry.contentType } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
      ...(entry.ok !== undefined ? { ok: entry.ok } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      timestamp: entry.timestamp ?? new Date().toISOString(),
    };
    session.state.networkLogs.push(log);
    if (session.state.networkLogs.length > MAX_LOG_ENTRIES) {
      session.state.networkLogs.splice(0, session.state.networkLogs.length - MAX_LOG_ENTRIES);
    }
  }

  private async resolveDriver(): Promise<BrowserDriverKind> {
    if (this.resolvedDriver) return this.resolvedDriver;
    if (this.driverInitPromise) return this.driverInitPromise;

    this.driverInitPromise = (async () => {
      if (this.preferredDriver === 'http-dom') {
        this.resolvedDriver = 'http-dom';
        return 'http-dom';
      }
      try {
        const mod = await this.playwrightLoader();
        if (mod) {
          this.pwBrowser = await mod.chromium.launch({ headless: true, env: scrubEnv(process.env) });
          this.resolvedDriver = 'playwright';
          return 'playwright';
        }
      } catch {
        // Playwright unavailable or Chromium binary missing — fall back cleanly to http-dom
      }
      this.resolvedDriver = 'http-dom';
      return 'http-dom';
    })();

    try {
      return await this.driverInitPromise;
    } finally {
      this.driverInitPromise = null;
    }
  }

  private async ensureSession(rawSessionId?: string): Promise<InternalBrowserSession> {
    const id = normalizeSessionId(rawSessionId);
    const existing = this.sessions.get(id);
    if (existing && existing.state.status !== 'closed') {
      return existing;
    }

    const driver = await this.resolveDriver();
    const now = new Date().toISOString();
    const state: BrowserSessionState = {
      id,
      url: '',
      title: '',
      status: 'idle',
      consoleLogs: existing ? existing.state.consoleLogs : [],
      networkLogs: existing ? existing.state.networkLogs : [],
      viewport: { ...this.defaultViewport },
      driver,
      scrollY: 0,
      createdAt: existing?.state.createdAt ?? now,
      updatedAt: now,
    };

    const session: InternalBrowserSession = { state };

    if (driver === 'playwright' && this.pwBrowser) {
      const pwContext = await this.pwBrowser.newContext({
        viewport: { ...state.viewport },
        userAgent: USER_AGENT,
      });
      const pwPage = await pwContext.newPage();

      // Enforce BrowserPolicyConfig + DNS SSRF checks on all subresource/navigation requests inside Playwright
      if (typeof pwPage.route === 'function') {
        await pwPage.route('**/*', async route => {
          const reqUrl = route.request().url();
          if (reqUrl === 'about:blank') {
            await route.continue();
            return;
          }
          try {
            await validateBrowserUrlWithDns(reqUrl, this.policy, this.dnsLookup);
            await route.continue();
          } catch {
            this.pushNetworkLog(session, {
              method: 'GET',
              url: reqUrl,
              ok: false,
              error: 'BLOCKED_BY_BROWSER_POLICY',
            });
            await route.abort('blockedbyclient');
          }
        });
      }

      if (typeof pwPage.on === 'function') {
        pwPage.on('console', (msg: unknown) => {
          const m = msg as { type?: () => string; text?: () => string };
          const rawType = typeof m?.type === 'function' ? m.type() : 'log';
          const level: BrowserConsoleLevel =
            rawType === 'error' || rawType === 'warn' || rawType === 'warning' || rawType === 'info' || rawType === 'debug'
              ? (rawType === 'warning' ? 'warn' : rawType)
              : 'log';
          const text = typeof m?.text === 'function' ? m.text() : String(msg);
          this.pushConsoleLog(session, { level, text, source: 'playwright' });
          this.emitUpdate('console', session);
        });

        pwPage.on('pageerror', (err: unknown) => {
          const text = err instanceof Error ? err.message : String(err);
          this.pushConsoleLog(session, { level: 'error', text, source: 'pageerror' });
          this.emitUpdate('console', session);
        });

        pwPage.on('response', (res: unknown) => {
          const r = res as {
            url?: () => string;
            status?: () => number;
            ok?: () => boolean;
            request?: () => { method?: () => string };
            headers?: () => Record<string, string>;
          };
          const url = typeof r?.url === 'function' ? r.url() : '';
          const status = typeof r?.status === 'function' ? r.status() : undefined;
          const ok = typeof r?.ok === 'function' ? r.ok() : undefined;
          const method = typeof r?.request === 'function' ? (r.request()?.method?.() ?? 'GET') : 'GET';
          const headers = typeof r?.headers === 'function' ? r.headers() : {};
          this.pushNetworkLog(session, {
            method,
            url,
            status,
            ok,
            contentType: headers['content-type'],
          });
          this.emitUpdate('network', session);
        });

        pwPage.on('requestfailed', (req: unknown) => {
          const r = req as { url?: () => string; method?: () => string; failure?: () => { errorText?: string } | null };
          this.pushNetworkLog(session, {
            method: typeof r?.method === 'function' ? r.method() : 'GET',
            url: typeof r?.url === 'function' ? r.url() : '',
            ok: false,
            error: typeof r?.failure === 'function' ? (r.failure()?.errorText ?? 'request_failed') : 'request_failed',
          });
          this.emitUpdate('network', session);
        });
      }

      session.pwContext = pwContext;
      session.pwPage = pwPage;
    }

    this.sessions.set(id, session);
    return session;
  }

  private async fetchHttpDom(
    session: InternalBrowserSession,
    rawUrl: string,
    requestOptions: { method?: 'GET' | 'POST'; body?: string; contentType?: string } = {},
  ): Promise<HttpDomDocument> {
    let currentUrl = await validateBrowserUrlWithDns(rawUrl, this.policy, this.dnsLookup);
    let method: 'GET' | 'POST' = requestOptions.method ?? 'GET';
    let body = requestOptions.body;
    let reqContentType = requestOptions.contentType;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const started = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      let res: Response;
      try {
        const headers: Record<string, string> = {
          'User-Agent': USER_AGENT,
          'Accept': 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
        };
        if (reqContentType) headers['Content-Type'] = reqContentType;

        res = await this.fetchImpl(currentUrl.toString(), {
          method,
          redirect: 'manual',
          signal: controller.signal,
          headers,
          ...(method === 'POST' && body !== undefined ? { body } : {}),
        });
      } catch (err) {
        const durationMs = Date.now() - started;
        const message = controller.signal.aborted
          ? `BROWSER_FETCH_TIMEOUT: exceeded ${this.timeoutMs}ms`
          : `BROWSER_FETCH_FAILED: ${err instanceof Error ? err.message : String(err)}`;
        this.pushNetworkLog(session, {
          method,
          url: currentUrl.toString(),
          ok: false,
          durationMs,
          error: message,
        });
        this.pushConsoleLog(session, { level: 'error', text: message, source: 'http-dom' });
        throw new Error(message);
      } finally {
        clearTimeout(timer);
      }

      const durationMs = Date.now() - started;
      const contentType = res.headers.get('content-type') ?? '';
      this.pushNetworkLog(session, {
        method,
        url: currentUrl.toString(),
        status: res.status,
        ok: res.ok,
        contentType: contentType || undefined,
        durationMs,
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (location) {
          if (hop === MAX_REDIRECTS) {
            throw new Error(`BROWSER_TOO_MANY_REDIRECTS: exceeded ${MAX_REDIRECTS} redirects`);
          }
          const nextRaw = new URL(location, currentUrl).toString();
          currentUrl = await validateBrowserUrlWithDns(nextRaw, this.policy, this.dnsLookup);
          // 301/302/303 convert POST -> GET
          if (res.status === 301 || res.status === 302 || res.status === 303) {
            method = 'GET';
            body = undefined;
            reqContentType = undefined;
          }
          continue;
        }
      }

      const rawText = await readBoundedResponseText(res, MAX_RESPONSE_BYTES);
      if (res.status >= 400) {
        this.pushConsoleLog(session, {
          level: 'error',
          text: `HTTP ${res.status} on ${currentUrl.toString()}`,
          source: 'http-dom',
        });
      } else {
        this.pushConsoleLog(session, {
          level: 'info',
          text: `Navigated to ${currentUrl.toString()} (HTTP ${res.status})`,
          source: 'http-dom',
        });
      }

      return parseHttpDomDocument(currentUrl.toString(), res.status, contentType, rawText);
    }

    throw new Error('BROWSER_TOO_MANY_REDIRECTS');
  }

  private refreshHttpDomScreenshot(session: InternalBrowserSession): { base64: string; mimeType: 'image/svg+xml' } {
    const svg = renderWireframeSvg(session.doc, session.state.viewport, session.state.scrollY);
    const base64 = Buffer.from(svg, 'utf8').toString('base64');
    session.state.lastScreenshotBase64 = base64;
    session.state.lastScreenshotMimeType = 'image/svg+xml';
    return { base64, mimeType: 'image/svg+xml' };
  }

  async navigate(sessionId: string = DEFAULT_SESSION_ID, url: string): Promise<BrowserNavigateResult> {
    const validated = await validateBrowserUrlWithDns(url, this.policy, this.dnsLookup);
    const session = await this.ensureSession(sessionId);

    if (session.state.driver === 'playwright' && session.pwPage) {
      const res = await session.pwPage.goto(validated.toString(), {
        waitUntil: 'domcontentloaded',
        timeout: this.timeoutMs,
      });
      const finalUrl = session.pwPage.url() || validated.toString();
      // Re-validate post-redirect final URL with DNS SSRF check
      await validateBrowserUrlWithDns(finalUrl, this.policy, this.dnsLookup);

      const title = await session.pwPage.title().catch(() => '');
      const status = res?.status() ?? 200;
      const rawTextPreview = await session.pwPage
        .evaluate<string>(() => (document.body?.innerText ?? '').slice(0, 4000))
        .catch(() => '');
      const textPreview = redactSecretPatterns(rawTextPreview);
      const counts = await session.pwPage
        .evaluate<{ links: number; inputs: number }>(() => ({
          links: document.querySelectorAll('a[href]').length,
          inputs: document.querySelectorAll('input,textarea,select').length,
        }))
        .catch(() => ({ links: 0, inputs: 0 }));

      const buf = await session.pwPage.screenshot({ type: 'png' });
      const base64 = buf.toString('base64');

      session.state.url = finalUrl;
      session.state.title = title;
      session.state.lastStatusCode = status;
      session.state.scrollY = 0;
      session.state.lastScreenshotBase64 = base64;
      session.state.lastScreenshotMimeType = 'image/png';
      if (session.state.status !== 'human_control') {
        session.state.status = 'active';
      }

      this.emitUpdate('navigate', session);

      return {
        sessionId: session.state.id,
        url: finalUrl,
        title,
        status,
        driver: 'playwright',
        textPreview,
        linksCount: counts.links,
        inputsCount: counts.inputs,
        screenshotBase64: base64,
        screenshotMimeType: 'image/png',
      };
    }

    // http-dom fallback driver
    const doc = await this.fetchHttpDom(session, validated.toString());
    session.doc = doc;
    session.state.url = doc.url;
    session.state.title = doc.title;
    session.state.lastStatusCode = doc.status;
    session.state.scrollY = 0;
    if (session.state.status !== 'human_control') {
      session.state.status = 'active';
    }
    const shot = this.refreshHttpDomScreenshot(session);
    this.emitUpdate('navigate', session);

    return {
      sessionId: session.state.id,
      url: doc.url,
      title: doc.title,
      status: doc.status,
      driver: 'http-dom',
      textPreview: redactSecretPatterns(doc.text.slice(0, 4000)),
      linksCount: doc.links.length,
      inputsCount: doc.inputs.length,
      screenshotBase64: shot.base64,
      screenshotMimeType: shot.mimeType,
    };
  }

  async click(
    sessionId: string = DEFAULT_SESSION_ID,
    selectorOrCoords: string | BrowserClickCoords,
  ): Promise<BrowserClickResult> {
    const session = await this.ensureSession(sessionId);

    if (session.state.driver === 'playwright' && session.pwPage) {
      const prevUrl = session.state.url;
      if (typeof selectorOrCoords === 'string') {
        await session.pwPage.click(selectorOrCoords, { timeout: this.timeoutMs });
      } else {
        await session.pwPage.mouse.click(selectorOrCoords.x, selectorOrCoords.y);
      }
      const nextUrl = session.pwPage.url() || prevUrl;
      if (nextUrl && nextUrl !== 'about:blank') {
        await validateBrowserUrlWithDns(nextUrl, this.policy, this.dnsLookup);
      }
      session.state.url = nextUrl;
      session.state.title = await session.pwPage.title().catch(() => session.state.title);
      const buf = await session.pwPage.screenshot({ type: 'png' });
      session.state.lastScreenshotBase64 = buf.toString('base64');
      session.state.lastScreenshotMimeType = 'image/png';
      this.emitUpdate('click', session);

      return {
        sessionId: session.state.id,
        clicked: true,
        target: selectorOrCoords,
        navigated: nextUrl !== prevUrl,
        url: session.state.url,
        title: session.state.title,
        driver: 'playwright',
      };
    }

    // http-dom driver
    if (!session.doc) {
      throw new Error(`BROWSER_NO_PAGE: session "${session.state.id}" has no active page loaded`);
    }

    if (typeof selectorOrCoords !== 'string') {
      this.pushConsoleLog(session, {
        level: 'info',
        text: `Clicked coordinates (${selectorOrCoords.x}, ${selectorOrCoords.y})`,
        source: 'http-dom',
      });
      this.refreshHttpDomScreenshot(session);
      this.emitUpdate('click', session);
      return {
        sessionId: session.state.id,
        clicked: true,
        target: selectorOrCoords,
        navigated: false,
        url: session.state.url,
        title: session.state.title,
        driver: 'http-dom',
      };
    }

    const selector = selectorOrCoords.trim();
    if (!selector) {
      throw new Error('BROWSER_SELECTOR_REQUIRED: selector must be a non-empty string');
    }

    // Check links first
    const matchedLink = session.doc.links.find(l =>
      matchesSelectorOnAttrs(selector, {
        tag: 'a',
        id: l.id,
        className: l.className,
        text: l.text,
        href: l.href,
      }),
    );
    if (matchedLink) {
      const nav = await this.navigate(session.state.id, matchedLink.resolvedHref);
      return {
        sessionId: session.state.id,
        clicked: true,
        target: selector,
        navigated: true,
        url: nav.url,
        title: nav.title,
        driver: 'http-dom',
      };
    }

    // Check buttons (and submit enclosing form if applicable)
    const matchedButton = session.doc.buttons.find(b =>
      matchesSelectorOnAttrs(selector, {
        tag: 'button',
        id: b.id,
        name: b.name,
        className: b.className,
        text: b.text,
        type: b.type,
      }),
    );
    if (matchedButton) {
      if (matchedButton.type === 'submit' && matchedButton.formIndex !== undefined) {
        const form = session.doc.forms[matchedButton.formIndex];
        if (form) {
          const params = new URLSearchParams();
          for (const inp of session.doc.inputs) {
            if (inp.formIndex === matchedButton.formIndex && inp.name) {
              params.append(inp.name, inp.value);
            }
          }
          if (form.method === 'POST') {
            const nextDoc = await this.fetchHttpDom(session, form.resolvedAction, {
              method: 'POST',
              body: params.toString(),
              contentType: 'application/x-www-form-urlencoded',
            });
            session.doc = nextDoc;
            session.state.url = nextDoc.url;
            session.state.title = nextDoc.title;
            session.state.lastStatusCode = nextDoc.status;
            this.refreshHttpDomScreenshot(session);
            this.emitUpdate('click', session);
          } else {
            const targetUrl = new URL(form.resolvedAction);
            for (const [k, v] of params.entries()) targetUrl.searchParams.set(k, v);
            await this.navigate(session.state.id, targetUrl.toString());
          }
          return {
            sessionId: session.state.id,
            clicked: true,
            target: selector,
            navigated: true,
            url: session.state.url,
            title: session.state.title,
            driver: 'http-dom',
          };
        }
      }

      this.pushConsoleLog(session, {
        level: 'info',
        text: `Clicked button "${matchedButton.text || selector}"`,
        source: 'http-dom',
      });
      this.refreshHttpDomScreenshot(session);
      this.emitUpdate('click', session);
      return {
        sessionId: session.state.id,
        clicked: true,
        target: selector,
        navigated: false,
        url: session.state.url,
        title: session.state.title,
        driver: 'http-dom',
      };
    }

    throw new Error(`BROWSER_SELECTOR_NOT_FOUND: no clickable link or button matched "${selector}"`);
  }

  async type(sessionId: string = DEFAULT_SESSION_ID, selector: string, text: string): Promise<BrowserTypeResult> {
    const cleanSelector = selector.trim();
    if (!cleanSelector) {
      throw new Error('BROWSER_SELECTOR_REQUIRED: selector must be a non-empty string');
    }
    const session = await this.ensureSession(sessionId);

    if (session.state.driver === 'playwright' && session.pwPage) {
      await session.pwPage.fill(cleanSelector, text, { timeout: this.timeoutMs });
      const buf = await session.pwPage.screenshot({ type: 'png' });
      session.state.lastScreenshotBase64 = buf.toString('base64');
      session.state.lastScreenshotMimeType = 'image/png';
      this.emitUpdate('type', session);
      return {
        sessionId: session.state.id,
        selector: cleanSelector,
        length: text.length,
        url: session.state.url,
        driver: 'playwright',
      };
    }

    if (!session.doc) {
      throw new Error(`BROWSER_NO_PAGE: session "${session.state.id}" has no active page loaded`);
    }

    const input = session.doc.inputs.find(inp =>
      matchesSelectorOnAttrs(cleanSelector, {
        tag: inp.tag,
        id: inp.id,
        name: inp.name,
        className: inp.className,
        type: inp.type,
        placeholder: inp.placeholder,
      }),
    );
    if (!input) {
      throw new Error(`BROWSER_SELECTOR_NOT_FOUND: no input element matched "${cleanSelector}"`);
    }

    input.value = text;
    this.refreshHttpDomScreenshot(session);
    this.emitUpdate('type', session);

    return {
      sessionId: session.state.id,
      selector: cleanSelector,
      length: text.length,
      url: session.state.url,
      driver: 'http-dom',
    };
  }

  async scroll(sessionId: string = DEFAULT_SESSION_ID, deltaY: number): Promise<BrowserScrollResult> {
    if (!Number.isFinite(deltaY)) {
      throw new Error('BROWSER_INVALID_SCROLL: deltaY must be a finite number');
    }
    const session = await this.ensureSession(sessionId);

    if (session.state.driver === 'playwright' && session.pwPage) {
      await session.pwPage.mouse.wheel(0, deltaY);
      const scrollY = await session.pwPage
        .evaluate<number>(() => Math.round(window.scrollY || 0))
        .catch(() => Math.max(0, session.state.scrollY + deltaY));
      session.state.scrollY = scrollY;
      const buf = await session.pwPage.screenshot({ type: 'png' });
      session.state.lastScreenshotBase64 = buf.toString('base64');
      session.state.lastScreenshotMimeType = 'image/png';
      this.emitUpdate('scroll', session);
      return {
        sessionId: session.state.id,
        deltaY,
        scrollY,
        driver: 'playwright',
      };
    }

    session.state.scrollY = Math.max(0, Math.round(session.state.scrollY + deltaY));
    this.refreshHttpDomScreenshot(session);
    this.emitUpdate('scroll', session);
    return {
      sessionId: session.state.id,
      deltaY,
      scrollY: session.state.scrollY,
      driver: 'http-dom',
    };
  }

  async screenshot(sessionId: string = DEFAULT_SESSION_ID): Promise<BrowserScreenshotResult> {
    const session = await this.ensureSession(sessionId);

    if (session.state.driver === 'playwright' && session.pwPage) {
      const buf = await session.pwPage.screenshot({ type: 'png' });
      const base64 = buf.toString('base64');
      session.state.lastScreenshotBase64 = base64;
      session.state.lastScreenshotMimeType = 'image/png';
      this.emitUpdate('screenshot', session);
      return {
        sessionId: session.state.id,
        driver: 'playwright',
        url: session.state.url,
        title: session.state.title,
        viewport: { ...session.state.viewport },
        mimeType: 'image/png',
        base64,
        dataUrl: `data:image/png;base64,${base64}`,
      };
    }

    const shot = this.refreshHttpDomScreenshot(session);
    this.emitUpdate('screenshot', session);
    return {
      sessionId: session.state.id,
      driver: 'http-dom',
      url: session.state.url,
      title: session.state.title,
      viewport: { ...session.state.viewport },
      mimeType: shot.mimeType,
      base64: shot.base64,
      dataUrl: `data:${shot.mimeType};base64,${shot.base64}`,
    };
  }

  async evalDom(sessionId: string = DEFAULT_SESSION_ID, expression: string): Promise<BrowserEvalDomResult> {
    assertReadOnlyDomExpression(expression);
    const session = await this.ensureSession(sessionId);

    if (session.state.driver === 'playwright' && session.pwPage) {
      const trimmed = expression.trim();
      const rawValue = await session.pwPage.evaluate<unknown, string>((expr: string) => {
        if (expr === 'document.title' || expr === 'title') return document.title;
        if (expr === 'document.URL' || expr === 'location.href' || expr === 'window.location.href') return location.href;
        if (expr === 'document.body.innerText' || expr === 'body' || expr === 'text') return document.body?.innerText ?? '';
        if (expr === 'document.body.textContent') return document.body?.textContent ?? '';
        if (expr === 'links') {
          return Array.from(document.querySelectorAll('a[href]')).map(a => ({
            text: (a.textContent ?? '').trim(),
            href: (a as HTMLAnchorElement).href,
          }));
        }
        if (expr === 'headings') {
          return Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6')).map(h => ({
            level: Number(h.tagName.slice(1)),
            text: (h.textContent ?? '').trim(),
          }));
        }
        if (expr === 'inputs') {
          return Array.from(document.querySelectorAll('input,textarea,select')).map(el => {
            const inputEl = el as HTMLInputElement;
            const inputType = (inputEl.type || el.tagName).toLowerCase();
            return {
              tag: el.tagName.toLowerCase(),
              type: inputType,
              name: inputEl.name || undefined,
              id: el.id || undefined,
              value: inputType === 'password' ? '[REDACTED_PASSWORD]' : (inputEl.value ?? ''),
            };
          });
        }
        // Fallback: safe CSS selector lookup via querySelectorAll (no dynamic JS eval)
        const nodes = Array.from(document.querySelectorAll(expr));
        if (nodes.length === 0) return null;
        if (nodes.length === 1) {
          const el = nodes[0]!;
          if ('value' in el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) {
            const inputEl = el as HTMLInputElement;
            return (inputEl.type || '').toLowerCase() === 'password' ? '[REDACTED_PASSWORD]' : inputEl.value;
          }
          return (el.textContent ?? '').trim();
        }
        return nodes.map(el => {
          if (el.tagName === 'INPUT' && ((el as HTMLInputElement).type || '').toLowerCase() === 'password') {
            return '[REDACTED_PASSWORD]';
          }
          return (el.textContent ?? '').trim();
        });
      }, trimmed);

      return {
        sessionId: session.state.id,
        expression: trimmed,
        value: redactBrowserValue(rawValue),
        driver: 'playwright',
        url: session.state.url,
      };
    }

    const value = redactBrowserValue(queryHttpDom(session.doc, expression));
    return {
      sessionId: session.state.id,
      expression: expression.trim(),
      value,
      driver: 'http-dom',
      url: session.state.url,
    };
  }

  getConsoleLogs(sessionId: string = DEFAULT_SESSION_ID, limit?: number): BrowserConsoleLog[] {
    const id = normalizeSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) return [];
    const logs = session.state.consoleLogs.map(l => ({ ...l }));
    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
      return logs.slice(-Math.floor(limit));
    }
    return logs;
  }

  getNetworkLogs(sessionId: string = DEFAULT_SESSION_ID, limit?: number): BrowserNetworkLog[] {
    const id = normalizeSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) return [];
    const logs = session.state.networkLogs.map(l => ({ ...l }));
    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
      return logs.slice(-Math.floor(limit));
    }
    return logs;
  }

  /** Append a console entry to a session (useful for Studio bridge / diagnostics). */
  appendConsoleLog(sessionId: string = DEFAULT_SESSION_ID, entry: Omit<BrowserConsoleLog, 'timestamp'>): void {
    const id = normalizeSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) return;
    this.pushConsoleLog(session, entry);
    this.emitUpdate('console', session);
  }

  setHumanControl(sessionId: string = DEFAULT_SESSION_ID, active: boolean): BrowserSessionState {
    const id = normalizeSessionId(sessionId);
    let session = this.sessions.get(id);
    if (!session) {
      const now = new Date().toISOString();
      session = {
        state: {
          id,
          url: '',
          title: '',
          status: active ? 'human_control' : 'idle',
          consoleLogs: [],
          networkLogs: [],
          viewport: { ...this.defaultViewport },
          driver: this.resolvedDriver ?? (this.preferredDriver === 'playwright' ? 'playwright' : 'http-dom'),
          scrollY: 0,
          createdAt: now,
          updatedAt: now,
        },
      };
      this.sessions.set(id, session);
    } else if (session.state.status !== 'closed') {
      session.state.status = active ? 'human_control' : (session.state.url ? 'active' : 'idle');
    }
    this.emitUpdate('human_control', session);
    return cloneState(session.state);
  }

  getState(sessionId: string = DEFAULT_SESSION_ID): BrowserSessionState | undefined {
    const id = normalizeSessionId(sessionId);
    const session = this.sessions.get(id);
    return session ? cloneState(session.state) : undefined;
  }

  listSessions(): BrowserSessionState[] {
    return [...this.sessions.values()].map(s => cloneState(s.state));
  }

  async close(sessionId: string = DEFAULT_SESSION_ID): Promise<void> {
    const id = normalizeSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) return;

    if (session.pwPage) {
      await session.pwPage.close().catch(() => {});
      session.pwPage = undefined;
    }
    if (session.pwContext) {
      await session.pwContext.close().catch(() => {});
      session.pwContext = undefined;
    }

    session.state.status = 'closed';
    this.emitUpdate('close', session);
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.sessions.keys()]) {
      await this.close(id);
    }
    if (this.pwBrowser) {
      await this.pwBrowser.close().catch(() => {});
      this.pwBrowser = null;
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Grantbound Capability Registration Factory
// ---------------------------------------------------------------------------

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

function str(rec: Record<string, unknown>, key: string): string {
  const val = rec[key];
  return typeof val === 'string' ? val : '';
}

function assertNotUnderHumanControl(manager: BrowserSessionManager, sessionId: string): void {
  const state = manager.getState(sessionId);
  if (state?.status === 'human_control') {
    throw new Error(
      `BROWSER_HUMAN_CONTROL_ACTIVE: session "${state.id}" is under human control; wait until control is released before automating mutations`,
    );
  }
}

export function browserCapabilities(manager: BrowserSessionManager): Capability[] {
  return [
    defineCapability({
      id: 'browser.navigate',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'public',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      confirmation: 'none',
      idempotency: 'none',
      provenanceTags: ['untrusted_external'],
      description:
        'Navigate a named browser session to an http(s) URL (enforcing domain allow/deny policy and cloud metadata SSRF blocking) and return page title, status, text preview, and screenshot.',
      risk: 'medium',
      sideEffects: ['network_read'],
      reversibility: 'reversible',
      uiHints: { label: 'Browser Navigate', group: 'browser', previewFormat: 'markdown' },
      inputSchema: {
        type: 'object',
        required: ['url'],
        properties: {
          url: { type: 'string', description: 'Target http:// or https:// URL to open.' },
          sessionId: { type: 'string', description: 'Optional browser session name (default "default").' },
        },
      },
      handler: async (input: unknown, _context: ExecutionContext) => {
        const rec = asRecord(input);
        const url = str(rec, 'url').trim();
        if (!url) throw new Error('BROWSER_URL_REQUIRED: url is required');
        const sessionId = normalizeSessionId(str(rec, 'sessionId'));
        assertNotUnderHumanControl(manager, sessionId);
        return manager.navigate(sessionId, url);
      },
    }),

    defineCapability({
      id: 'browser.click',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'public',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      confirmation: 'none',
      idempotency: 'none',
      provenanceTags: ['untrusted_external'],
      description:
        'Click an element by CSS/text selector or (x, y) viewport coordinates in the active browser session.',
      risk: 'medium',
      sideEffects: ['network_write'],
      reversibility: 'partially_reversible',
      uiHints: { label: 'Browser Click', group: 'browser' },
      inputSchema: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector or text=... selector to click.' },
          x: { type: 'number', description: 'Viewport X coordinate (when clicking by coordinates).' },
          y: { type: 'number', description: 'Viewport Y coordinate (when clicking by coordinates).' },
          sessionId: { type: 'string', description: 'Optional browser session name (default "default").' },
        },
      },
      handler: async (input: unknown, _context: ExecutionContext) => {
        const rec = asRecord(input);
        const sessionId = normalizeSessionId(str(rec, 'sessionId'));
        assertNotUnderHumanControl(manager, sessionId);
        const selector = str(rec, 'selector').trim();
        if (selector) {
          return manager.click(sessionId, selector);
        }
        const x = rec.x;
        const y = rec.y;
        if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
          return manager.click(sessionId, { x, y });
        }
        throw new Error('BROWSER_CLICK_TARGET_REQUIRED: provide either selector or numeric x and y coordinates');
      },
    }),

    defineCapability({
      id: 'browser.type',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'public',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      confirmation: 'none',
      idempotency: 'none',
      provenanceTags: ['untrusted_external'],
      description:
        'Type text into an input or textarea matching a selector in the active browser session.',
      risk: 'medium',
      sideEffects: ['network_write'],
      reversibility: 'partially_reversible',
      uiHints: { label: 'Browser Type', group: 'browser' },
      inputSchema: {
        type: 'object',
        required: ['selector', 'text'],
        properties: {
          selector: { type: 'string', description: 'CSS selector for the input or textarea.' },
          text: { type: 'string', description: 'Text value to enter.' },
          sessionId: { type: 'string', description: 'Optional browser session name (default "default").' },
        },
      },
      handler: async (input: unknown, _context: ExecutionContext) => {
        const rec = asRecord(input);
        const sessionId = normalizeSessionId(str(rec, 'sessionId'));
        assertNotUnderHumanControl(manager, sessionId);
        const selector = str(rec, 'selector').trim();
        if (!selector) throw new Error('BROWSER_SELECTOR_REQUIRED: selector is required');
        if (typeof rec.text !== 'string') throw new Error('BROWSER_TEXT_REQUIRED: text must be a string');
        return manager.type(sessionId, selector, rec.text);
      },
    }),

    defineCapability({
      id: 'browser.screenshot',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'public',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      confirmation: 'none',
      idempotency: 'supported',
      provenanceTags: ['untrusted_external'],
      description:
        'Capture a visual screenshot (PNG via Playwright or SVG wireframe preview via http-dom) of the current browser session.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Browser Screenshot', group: 'browser' },
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Optional browser session name (default "default").' },
        },
      },
      handler: async (input: unknown, _context: ExecutionContext) => {
        const rec = asRecord(input);
        const sessionId = normalizeSessionId(str(rec, 'sessionId'));
        return manager.screenshot(sessionId);
      },
    }),

    defineCapability({
      id: 'browser.eval_dom',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'public',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      confirmation: 'none',
      idempotency: 'supported',
      provenanceTags: ['untrusted_external'],
      description:
        'Run a read-only DOM query or text extraction expression (e.g. "document.title", "h1", "links", "document.querySelector(\'#app\').textContent") against the active browser session.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Browser Eval DOM', group: 'browser' },
      inputSchema: {
        type: 'object',
        required: ['expression'],
        properties: {
          expression: { type: 'string', description: 'Read-only DOM query or CSS selector.' },
          sessionId: { type: 'string', description: 'Optional browser session name (default "default").' },
        },
      },
      handler: async (input: unknown, _context: ExecutionContext) => {
        const rec = asRecord(input);
        const sessionId = normalizeSessionId(str(rec, 'sessionId'));
        const expression = str(rec, 'expression').trim();
        if (!expression) throw new Error('BROWSER_EVAL_EXPRESSION_REQUIRED: expression is required');
        return manager.evalDom(sessionId, expression);
      },
    }),

    defineCapability({
      id: 'browser.console_logs',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'public',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      confirmation: 'none',
      idempotency: 'supported',
      provenanceTags: ['untrusted_external'],
      description:
        'Retrieve captured browser console log entries (up to 200 most recent) for a browser session.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Browser Console Logs', group: 'browser', previewFormat: 'table' },
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Optional browser session name (default "default").' },
          limit: { type: 'number', description: 'Optional maximum number of most recent entries to return.' },
        },
      },
      handler: async (input: unknown, _context: ExecutionContext) => {
        const rec = asRecord(input);
        const sessionId = normalizeSessionId(str(rec, 'sessionId'));
        const limit = typeof rec.limit === 'number' && Number.isFinite(rec.limit) ? rec.limit : undefined;
        const logs = manager.getConsoleLogs(sessionId, limit);
        return { sessionId, total: logs.length, logs };
      },
    }),

    defineCapability({
      id: 'browser.network_logs',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'public',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      confirmation: 'none',
      idempotency: 'supported',
      provenanceTags: ['untrusted_external'],
      description:
        'Retrieve captured HTTP network request/response logs (up to 200 most recent) for a browser session.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Browser Network Logs', group: 'browser', previewFormat: 'table' },
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Optional browser session name (default "default").' },
          limit: { type: 'number', description: 'Optional maximum number of most recent entries to return.' },
        },
      },
      handler: async (input: unknown, _context: ExecutionContext) => {
        const rec = asRecord(input);
        const sessionId = normalizeSessionId(str(rec, 'sessionId'));
        const limit = typeof rec.limit === 'number' && Number.isFinite(rec.limit) ? rec.limit : undefined;
        const logs = manager.getNetworkLogs(sessionId, limit);
        return { sessionId, total: logs.length, logs };
      },
    }),
  ];
}

/**
 * Register all 7 `browser.*` capabilities on a Grantbound instance (`cup`),
 * each carrying `provenanceTags: ['untrusted_external']` so Priority-50
 * external-input guardrails automatically apply downstream.
 */
export function registerBrowserCapabilities(cup: Grantbound, manager: BrowserSessionManager): Capability[] {
  const caps = browserCapabilities(manager);
  for (const cap of caps) {
    cup.register(cap);
  }
  return caps;
}

// ---------------------------------------------------------------------------
// 5. Localhost Preview Proxy Helper
// ---------------------------------------------------------------------------

/**
 * Strictly validate a localhost preview port (integer in range 1024..65535).
 * Rejects privileged ports (<1024), out-of-range numbers, floats, NaN, and non-numeric strings.
 */
export function validatePreviewPort(port: unknown): number {
  let num: number;
  if (typeof port === 'number') {
    num = port;
  } else if (typeof port === 'string' && /^\d+$/.test(port.trim())) {
    num = Number(port.trim());
  } else {
    throw new Error('BROWSER_INVALID_PREVIEW_PORT: port must be an integer between 1024 and 65535');
  }

  if (!Number.isInteger(num) || num < 1024 || num > 65535) {
    throw new Error(`BROWSER_INVALID_PREVIEW_PORT: port ${String(port)} must be an integer between 1024 and 65535`);
  }
  return num;
}

/** Build a safe loopback target URL for proxying a validated local preview port and path. */
export function buildLocalPreviewUrl(port: unknown, rawPath = '/'): URL {
  const validPort = validatePreviewPort(port);
  const cleanedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  if (cleanedPath.startsWith('//') || cleanedPath.includes('\\')) {
    throw new Error('BROWSER_INVALID_PREVIEW_PATH: preview path must be a safe relative path');
  }
  const target = new URL(`http://127.0.0.1:${validPort}${cleanedPath}`);
  if (target.hostname !== '127.0.0.1' || Number(target.port) !== validPort) {
    throw new Error('BROWSER_INVALID_PREVIEW_PATH: preview path attempted host/port override');
  }
  return target;
}

function probeSingleTcpPort(
  host: '127.0.0.1' | '::1',
  port: number,
  timeoutMs: number,
): Promise<LocalPreviewTarget | null> {
  return new Promise(resolve => {
    const started = Date.now();
    let settled = false;
    const socket = createConnection({ host, port });

    const done = (result: LocalPreviewTarget | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      done({
        port,
        host,
        url: `http://localhost:${port}`,
        latencyMs: Math.max(0, Date.now() - started),
      });
    });
    socket.once('timeout', () => done(null));
    socket.once('error', () => done(null));
  });
}

/**
 * Fast concurrent TCP probe of localhost dev server ports (defaults to common
 * ports like 3000, 3001, 4173, 5173, 5174, 8000, 8080, 8888, etc.).
 * Checks IPv4 `127.0.0.1` first and falls back to IPv6 `::1` per port.
 */
export async function probeLocalPorts(
  ports?: readonly number[],
  options: { timeoutMs?: number } = {},
): Promise<LocalPreviewTarget[]> {
  const timeoutMs = Math.max(25, Math.min(options.timeoutMs ?? 200, 5_000));
  const rawPorts = ports && ports.length > 0 ? ports : DEFAULT_PREVIEW_PORTS;

  const uniquePorts: number[] = [];
  const seen = new Set<number>();
  for (const p of rawPorts) {
    const valid = validatePreviewPort(p);
    if (!seen.has(valid)) {
      seen.add(valid);
      uniquePorts.push(valid);
    }
  }

  const probed = await Promise.all(
    uniquePorts.map(async port => {
      const v4 = await probeSingleTcpPort('127.0.0.1', port, timeoutMs);
      if (v4) return v4;
      return probeSingleTcpPort('::1', port, timeoutMs);
    }),
  );

  return probed
    .filter((item): item is LocalPreviewTarget => item !== null)
    .sort((a, b) => a.port - b.port);
}
