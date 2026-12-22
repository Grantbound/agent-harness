import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { defineCapability, type Capability, type ExecutionContext } from '@grantbound/core';
import { capObservationSync } from './observations.js';
import type { HarnessRuntime } from './runtime.js';
import type { Workspace } from './workspace.js';

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const MAX_FETCH_TIMEOUT_MS = 30_000;
const MAX_WEB_RESPONSE_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;
const USER_AGENT = 'Grantbound-Harness/1.4 (+https://github.com/Grantbound/agent-harness)';

export interface WebToolNetworkOverrides {
  fetchImpl?: typeof fetch;
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

function str(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === 'string' ? value : '';
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Alibaba metadata
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast / reserved
  return false;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const clean = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  const family = isIP(clean);
  if (family === 4) return isPrivateOrReservedIpv4(clean);
  if (family === 6) {
    if (clean === '::' || clean === '::1') return true;
    // IPv4-mapped IPv6 ::ffff:a.b.c.d or ::ffff:xxxx:xxxx
    if (clean.startsWith('::ffff:')) {
      const rest = clean.slice('::ffff:'.length);
      if (isIP(rest) === 4) return isPrivateOrReservedIpv4(rest);
      const hexParts = rest.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0]!, 16);
        const lo = parseInt(hexParts[1]!, 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return isPrivateOrReservedIpv4(ipv4);
        }
      }
      return true;
    }
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    const firstHextet = parseInt(clean.split(':')[0] || '0', 16);
    if (!Number.isFinite(firstHextet)) return true;
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 (includes fd00::/8)
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8
    return false;
  }
  return false;
}

export function isBlockedWebHostname(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!clean) return true;
  if (
    clean === 'localhost'
    || clean.endsWith('.localhost')
    || clean.endsWith('.local')
    || clean.endsWith('.internal')
    || clean === 'metadata.google.internal'
    || clean === 'metadata.goog'
    || clean === 'metadata'
    || clean === 'instance-data'
  ) {
    return true;
  }
  if (isIP(clean) !== 0) {
    return isBlockedIpAddress(clean);
  }
  // Reject integer/octal/hex IPv4 obfuscation (e.g. 2130706433 or 0x7f000001)
  if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(clean)) {
    return true;
  }
  return false;
}

export async function validatePublicWebUrl(
  rawUrl: string,
  dnsLookup?: WebToolNetworkOverrides['dnsLookup'],
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('WEB_INVALID_URL: url must be a valid http:// or https:// URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('WEB_INVALID_URL: only http:// and https:// URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw new Error('WEB_INVALID_URL: embedded credentials in URL are not allowed');
  }
  if (isBlockedWebHostname(parsed.hostname)) {
    throw new Error(`WEB_SSRF_BLOCKED: host "${parsed.hostname}" is a local, private, or metadata address`);
  }
  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(cleanHost) === 0) {
    const resolver = dnsLookup ?? (async (host: string) => lookup(host, { all: true }));
    let records: Array<{ address: string; family: number }>;
    try {
      records = await resolver(cleanHost);
    } catch (err) {
      throw new Error(`WEB_DNS_FAILED: could not resolve "${cleanHost}": ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!records || records.length === 0) {
      throw new Error(`WEB_DNS_FAILED: no DNS records found for "${cleanHost}"`);
    }
    for (const rec of records) {
      if (isBlockedIpAddress(rec.address)) {
        throw new Error(`WEB_SSRF_BLOCKED: host "${cleanHost}" resolved to private/reserved IP ${rec.address}`);
      }
    }
  }
  return parsed;
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean; bytes: number }> {
  if (!res.body) return { text: '', truncated: false, bytes: 0 };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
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
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return {
    text: Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8'),
    truncated,
    bytes: total,
  };
}

function decodeHtmlEntities(text: string): string {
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

export function extractHtmlContent(html: string, format: 'text' | 'markdown' = 'text'): { title?: string; content: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : undefined;

  let body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|template)[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  if (format === 'markdown') {
    body = body
      .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n')
      .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n')
      .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n')
      .replace(/<h[4-6][^]*?>([\s\S]*?)<\/h[4-6]>/gi, '\n#### $1\n')
      .replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
        const cleanLabel = label.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        return cleanLabel ? `[${cleanLabel}](${href})` : href;
      })
      .replace(/<li[^>]*>/gi, '\n- ')
      .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, '\n```\n$1\n```\n')
      .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');
  } else {
    body = body.replace(/<li[^>]*>/gi, '\n- ');
  }

  body = body
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|main|header|footer|tr|h[1-6]|ul|ol|blockquote|pre|table)>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ');

  const decoded = decodeHtmlEntities(body)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { ...(title ? { title } : {}), content: decoded };
}

async function fetchPublicWithRedirects(
  rawUrl: string,
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    accept?: string;
    overrides?: WebToolNetworkOverrides;
  },
): Promise<{ response: Response; finalUrl: string }> {
  const fetchFn = options.overrides?.fetchImpl ?? fetch;
  let currentUrl = await validatePublicWebUrl(rawUrl, options.overrides?.dnsLookup);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    const onParentAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        throw new Error('WEB_FETCH_ABORTED');
      }
      options.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    let res: Response;
    try {
      res = await fetchFn(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': options.accept ?? 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8',
        },
      });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(options.signal?.aborted ? 'WEB_FETCH_ABORTED' : `WEB_FETCH_TIMEOUT: exceeded ${options.timeoutMs}ms`);
      }
      throw new Error(`WEB_FETCH_FAILED: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onParentAbort);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        return { response: res, finalUrl: currentUrl.toString() };
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error(`WEB_TOO_MANY_REDIRECTS: exceeded ${MAX_REDIRECTS} redirects`);
      }
      const nextRaw = new URL(location, currentUrl).toString();
      currentUrl = await validatePublicWebUrl(nextRaw, options.overrides?.dnsLookup);
      continue;
    }

    return { response: res, finalUrl: currentUrl.toString() };
  }

  throw new Error('WEB_TOO_MANY_REDIRECTS');
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export function parseDuckDuckGoHtmlResults(html: string, maxResults: number): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const seen = new Set<string>();

  // Match result anchors from DuckDuckGo HTML / Lite endpoints
  const linkRegex = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const matches: Array<{ index: number; end: number; href: string; title: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = linkRegex.exec(html)) !== null) {
    matches.push({
      index: m.index,
      end: linkRegex.lastIndex,
      href: decodeHtmlEntities(m[1] ?? ''),
      title: decodeHtmlEntities((m[2] ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()),
    });
  }

  for (let i = 0; i < matches.length && results.length < maxResults; i++) {
    const cur = matches[i]!;
    const nextStart = matches[i + 1]?.index ?? Math.min(html.length, cur.end + 2000);
    const slice = html.slice(cur.end, nextStart);

    // Unwrap DuckDuckGo redirect URLs (`//duckduckgo.com/l/?uddg=...`)
    let resolvedUrl = cur.href;
    try {
      const normalized = resolvedUrl.startsWith('//') ? `https:${resolvedUrl}` : resolvedUrl;
      const parsed = new URL(normalized, 'https://html.duckduckgo.com');
      const uddg = parsed.searchParams.get('uddg');
      if (uddg) resolvedUrl = uddg;
      else if (parsed.protocol === 'http:' || parsed.protocol === 'https:') resolvedUrl = parsed.toString();
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(resolvedUrl)) continue;
    if (seen.has(resolvedUrl)) continue;
    seen.add(resolvedUrl);

    const snippetMatch = slice.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i);
    const snippet = snippetMatch?.[1]
      ? decodeHtmlEntities(snippetMatch[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim())
      : '';

    if (!cur.title) continue;
    results.push({ title: cur.title, url: resolvedUrl, snippet });
  }

  return results;
}

function matchesDomainFilter(urlStr: string, domains: string[]): boolean {
  if (domains.length === 0) return true;
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return domains.some(d => {
      const clean = d.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^\*\./, '');
      return clean.length > 0 && (host === clean || host.endsWith(`.${clean}`));
    });
  } catch {
    return false;
  }
}

export function webCapabilities(
  workspace: Workspace,
  runtime?: HarnessRuntime,
  overrides?: WebToolNetworkOverrides,
): Capability[] {
  const resolveOverrides = () => overrides ?? runtime?.webOverrides;

  return [
    defineCapability({
      id: 'web.fetch',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'public',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      confirmation: 'none',
      idempotency: 'none',
      provenanceTags: ['untrusted_external'],
      description:
        'Fetch a public http(s) web page or API endpoint (read-only GET, no workspace secrets, SSRF-blocked against localhost/private IPs/metadata) and return extracted text, markdown, or raw response. Lower-risk alternative to workspace.bash curl for research and documentation lookup.',
      risk: 'low',
      sideEffects: ['network_read'],
      reversibility: 'reversible',
      uiHints: { label: 'Fetch Web Page', group: 'web', previewFormat: 'markdown' },
      inputSchema: {
        type: 'object',
        required: ['url'],
        properties: {
          url: { type: 'string', description: 'Public http:// or https:// URL to fetch.' },
          format: {
            type: 'string',
            enum: ['text', 'markdown', 'raw'],
            description: 'Output format for HTML pages (default "text"; use "markdown" to keep links/headings or "raw" for unprocessed body).',
          },
          timeoutMs: {
            type: 'number',
            description: `Optional request timeout in milliseconds (default ${DEFAULT_FETCH_TIMEOUT_MS}, max ${MAX_FETCH_TIMEOUT_MS}).`,
          },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const rec = asRecord(input);
        const rawUrl = str(rec, 'url').trim();
        if (!rawUrl) throw new Error('WEB_URL_REQUIRED');
        const formatRaw = str(rec, 'format').trim().toLowerCase();
        const format: 'text' | 'markdown' | 'raw' =
          formatRaw === 'markdown' || formatRaw === 'raw' ? formatRaw : 'text';
        const timeoutRaw = rec.timeoutMs;
        const timeoutMs = typeof timeoutRaw === 'number' && Number.isFinite(timeoutRaw)
          ? Math.max(1_000, Math.min(Math.floor(timeoutRaw), MAX_FETCH_TIMEOUT_MS))
          : DEFAULT_FETCH_TIMEOUT_MS;

        const { response, finalUrl } = await fetchPublicWithRedirects(rawUrl, {
          timeoutMs,
          signal: context.signal,
          overrides: resolveOverrides(),
        });
        const contentType = response.headers.get('content-type') ?? '';
        const { text: rawBody, truncated, bytes } = await readBoundedResponseText(response, MAX_WEB_RESPONSE_BYTES);

        let title: string | undefined;
        let rendered = rawBody;
        if (format !== 'raw' && (/text\/html|application\/xhtml\+xml/i.test(contentType) || /^\s*<(?:!doctype|html)/i.test(rawBody))) {
          const extracted = extractHtmlContent(rawBody, format);
          title = extracted.title;
          rendered = extracted.content;
        }
        const redacted = runtime?.secrets ? runtime.secrets.redactText(rendered) : rendered;
        const content = await capObservationSync(redacted, workspace, `web-fetch-${context.requestId}`);
        return {
          url: finalUrl,
          status: response.status,
          ok: response.ok,
          contentType,
          ...(title ? { title } : {}),
          bytes,
          truncated,
          content,
        };
      },
    }),

    defineCapability({
      id: 'web.search',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'public',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      confirmation: 'none',
      idempotency: 'none',
      provenanceTags: ['untrusted_external'],
      description:
        'Search the public web for documentation, references, or troubleshooting information and return structured titles, URLs, and snippets. Read-only, lower-risk alternative to workspace.bash.',
      risk: 'low',
      sideEffects: ['network_read'],
      reversibility: 'reversible',
      uiHints: { label: 'Search Web', group: 'web', previewFormat: 'table' },
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Search query string.' },
          maxResults: { type: 'number', description: 'Maximum results to return (default 5, max 10).' },
          domains: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of domains to restrict search results to (e.g. ["nodejs.org", "developer.mozilla.org"]).',
          },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const rec = asRecord(input);
        const query = str(rec, 'query').trim();
        if (!query) throw new Error('WEB_SEARCH_QUERY_REQUIRED');
        const maxRaw = rec.maxResults;
        const maxResults = typeof maxRaw === 'number' && Number.isFinite(maxRaw)
          ? Math.max(1, Math.min(Math.floor(maxRaw), 10))
          : 5;
        const domains = Array.isArray(rec.domains)
          ? rec.domains.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map(d => d.trim())
          : [];

        const domainPrefix = domains.length === 1 ? `site:${domains[0]} ` : '';
        const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(`${domainPrefix}${query}`)}`;

        const { response } = await fetchPublicWithRedirects(searchUrl, {
          timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
          signal: context.signal,
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          overrides: resolveOverrides(),
        });
        if (!response.ok) {
          throw new Error(`WEB_SEARCH_HTTP_ERROR: search provider returned HTTP ${response.status}`);
        }
        const { text: html } = await readBoundedResponseText(response, MAX_WEB_RESPONSE_BYTES);
        const parsed = parseDuckDuckGoHtmlResults(html, Math.max(maxResults * 2, 10))
          .filter(r => matchesDomainFilter(r.url, domains))
          .slice(0, maxResults);

        return {
          query,
          ...(domains.length > 0 ? { domains } : {}),
          total: parsed.length,
          results: parsed,
        };
      },
    }),
  ];
}
