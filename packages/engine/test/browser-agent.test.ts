import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { defineCapability, denyByDefault, subject } from '@grantbound/core';
import {
  BROWSER_CAPABILITIES,
  BrowserSessionManager,
  buildLocalPreviewUrl,
  isCloudMetadataTarget,
  isLocalhostHostname,
  probeLocalPorts,
  registerBrowserCapabilities,
  validateBrowserUrl,
  validateBrowserUrlWithDns,
  validatePreviewPort,
  type BrowserSessionUpdateEvent,
  type PlaywrightModuleLike,
  type PlaywrightRouteLike,
} from '../src/browser-agent.js';
import { allowCapabilitiesFor, installExternalInputGuardrailForCapability } from '../src/grants.js';

let server: Server;
let baseUrl: string;
let serverPort: number;

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

before(async () => {
  server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = urlObj.pathname;

    if (path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <head><title>Local Dev App &amp; Preview</title></head>
  <body>
    <h1>Welcome to Grantbound Preview</h1>
    <p id="intro">Live localhost browser testing.</p>
    <a id="about-link" href="/about">About Page</a>
    <a href="/redirect-about">Redirect About</a>
    <a href="/redirect-metadata">Bad Redirect</a>
    <form action="/search" method="GET">
      <input id="search-input" name="q" type="text" placeholder="Search docs" />
      <button id="search-btn" type="submit">Search</button>
    </form>
    <form action="/submit" method="POST">
      <input id="note-input" name="note" type="text" />
      <button id="post-btn" type="submit">Save Note</button>
    </form>
  </body>
</html>`);
      return;
    }

    if (path === '/about') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <head><title>About Grantbound</title></head>
  <body><h1>About</h1><p class="summary">Zero-trust agent harness.</p></body>
</html>`);
      return;
    }

    if (path === '/search') {
      const q = urlObj.searchParams.get('q') ?? '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <head><title>Search Results</title></head>
  <body><h1>Results for ${q}</h1></body>
</html>`);
      return;
    }

    if (path === '/submit' && req.method === 'POST') {
      const body = await readRequestBody(req);
      const params = new URLSearchParams(body);
      const note = params.get('note') ?? '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <head><title>Saved</title></head>
  <body><p id="saved-note">Saved: ${note}</p></body>
</html>`);
      return;
    }

    if (path === '/redirect-about') {
      res.writeHead(302, { Location: '/about' });
      res.end();
      return;
    }

    if (path === '/redirect-metadata') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>Not Found</title></head><body><h1>404 Missing</h1></body></html>');
  });

  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  serverPort = addr.port;
  baseUrl = `http://127.0.0.1:${serverPort}`;
});

after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

test('validateBrowserUrl enforces schemes, domain globs, localhost toggle, private IPs, and cloud metadata blocking', async () => {
  // Default allows public http(s) and localhost
  assert.equal(validateBrowserUrl('https://example.com/docs').hostname, 'example.com');
  assert.equal(validateBrowserUrl('http://localhost:3000/app').hostname, 'localhost');
  assert.equal(validateBrowserUrl('http://127.0.0.1:5173/').hostname, '127.0.0.1');
  assert.equal(isLocalhostHostname('localhost'), true);
  assert.equal(isLocalhostHostname('sub.localhost'), true);
  assert.equal(isLocalhostHostname('127.0.0.1'), true);
  assert.equal(isLocalhostHostname('::1'), true);
  assert.equal(isLocalhostHostname('example.com'), false);

  // Dangerous schemes & credentials rejected
  assert.throws(() => validateBrowserUrl('file:///etc/passwd'), /BROWSER_INVALID_URL/);
  assert.throws(() => validateBrowserUrl('javascript:alert(1)'), /BROWSER_INVALID_URL/);
  assert.throws(() => validateBrowserUrl('data:text/html,<h1>x</h1>'), /BROWSER_INVALID_URL/);
  assert.throws(() => validateBrowserUrl('ftp://example.com/file'), /BROWSER_INVALID_URL/);
  assert.throws(() => validateBrowserUrl('http://user:pass@example.com/'), /BROWSER_INVALID_URL/);

  // Cloud metadata targets unconditionally blocked even with permissive flags
  const metadataUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://169.254.170.2/v2/credentials',
    'http://100.100.100.200/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.goog/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/',
  ];
  for (const mUrl of metadataUrls) {
    assert.throws(
      () => validateBrowserUrl(mUrl, { allowLocalhost: true, blockPrivateIps: false, allowedDomains: ['*'] }),
      /BROWSER_SSRF_BLOCKED/,
      `expected metadata URL to be blocked: ${mUrl}`,
    );
  }
  assert.equal(isCloudMetadataTarget('169.254.169.254'), true);
  assert.equal(isCloudMetadataTarget('metadata.google.internal'), true);

  // Private non-localhost IPs blocked by default, allowed only when blockPrivateIps: false
  assert.throws(() => validateBrowserUrl('http://10.0.0.5/admin'), /BROWSER_SSRF_BLOCKED/);
  assert.throws(() => validateBrowserUrl('http://192.168.1.20/'), /BROWSER_SSRF_BLOCKED/);
  assert.throws(() => validateBrowserUrl('http://172.16.0.9/'), /BROWSER_SSRF_BLOCKED/);
  assert.throws(() => validateBrowserUrl('http://[fc00::1]/'), /BROWSER_SSRF_BLOCKED/);
  assert.throws(() => validateBrowserUrl('http://db.internal/'), /BROWSER_SSRF_BLOCKED/);
  assert.equal(validateBrowserUrl('http://10.0.0.5/admin', { blockPrivateIps: false }).hostname, '10.0.0.5');

  // Localhost toggle
  assert.throws(() => validateBrowserUrl('http://localhost:3000', { allowLocalhost: false }), /BROWSER_SSRF_BLOCKED/);
  assert.throws(() => validateBrowserUrl('http://127.0.0.1:3000', { allowLocalhost: false }), /BROWSER_SSRF_BLOCKED/);

  // Domain allowlist & denylist globs (denylist takes precedence)
  const policy = {
    allowedDomains: ['*.example.com', 'docs.grantbound.dev'],
    deniedDomains: ['secret.example.com', '*.evil.org'],
  };
  assert.equal(validateBrowserUrl('https://app.example.com/home', policy).hostname, 'app.example.com');
  assert.equal(validateBrowserUrl('https://docs.grantbound.dev/intro', policy).hostname, 'docs.grantbound.dev');
  assert.throws(() => validateBrowserUrl('https://secret.example.com/keys', policy), /BROWSER_POLICY_DENIED/);
  assert.throws(() => validateBrowserUrl('https://other.io/', policy), /BROWSER_POLICY_DENIED/);

  // DNS rebinding guard blocks external domains resolving to private/loopback/metadata IPs
  await assert.rejects(
    () => validateBrowserUrlWithDns('https://rebind.example', {}, async () => [{ address: '169.254.169.254', family: 4 }]),
    /BROWSER_SSRF_BLOCKED/,
  );
  await assert.rejects(
    () => validateBrowserUrlWithDns('https://rebind.example', {}, async () => [{ address: '127.0.0.1', family: 4 }]),
    /BROWSER_SSRF_BLOCKED/,
  );
  const okDns = await validateBrowserUrlWithDns('https://public.example', {}, async () => [
    { address: '93.184.216.34', family: 4 },
  ]);
  assert.equal(okDns.hostname, 'public.example');
});

test('BrowserSessionManager http-dom driver navigates, interacts, emits updates, captures logs, and blocks SSRF redirects', async () => {
  const manager = new BrowserSessionManager({ preferredDriver: 'http-dom' });
  const events: BrowserSessionUpdateEvent[] = [];
  manager.on('update', ev => events.push(ev));

  // Navigate to local test server
  const nav = await manager.navigate('default', baseUrl);
  assert.equal(nav.driver, 'http-dom');
  assert.equal(nav.status, 200);
  assert.equal(nav.title, 'Local Dev App & Preview');
  assert.match(nav.textPreview, /Welcome to Grantbound Preview/);
  assert.equal(nav.linksCount, 3);
  assert.equal(nav.inputsCount, 2);
  assert.equal(nav.screenshotMimeType, 'image/svg+xml');
  assert.ok(nav.screenshotBase64 && Buffer.from(nav.screenshotBase64, 'base64').toString('utf8').includes('<svg'));

  // DOM read-only queries
  assert.equal((await manager.evalDom('default', 'document.title')).value, 'Local Dev App & Preview');
  assert.equal((await manager.evalDom('default', 'h1')).value, 'Welcome to Grantbound Preview');
  assert.equal((await manager.evalDom('default', 'document.querySelector("#intro").textContent')).value, 'Live localhost browser testing.');
  assert.equal((await manager.evalDom('default', 'document.querySelectorAll("a").length')).value, 3);

  // Read-only guard rejects mutating expressions
  await assert.rejects(() => manager.evalDom('default', 'fetch("http://evil.example")'), /BROWSER_EVAL_READONLY_VIOLATION/);
  await assert.rejects(() => manager.evalDom('default', 'document.cookie = "a=b"'), /BROWSER_EVAL_READONLY_VIOLATION/);

  // Type into GET search form and click submit
  const typed = await manager.type('default', '#search-input', 'zero-trust');
  assert.equal(typed.length, 'zero-trust'.length);
  const clickedSearch = await manager.click('default', '#search-btn');
  assert.equal(clickedSearch.clicked, true);
  assert.equal(clickedSearch.navigated, true);
  assert.equal(clickedSearch.title, 'Search Results');
  assert.equal((await manager.evalDom('default', 'h1')).value, 'Results for zero-trust');

  // Navigate back, test POST form submission
  await manager.navigate('default', baseUrl);
  await manager.type('default', 'input[name="note"]', 'hello-post');
  const postClick = await manager.click('default', '#post-btn');
  assert.equal(postClick.title, 'Saved');
  assert.equal((await manager.evalDom('default', '#saved-note')).value, 'Saved: hello-post');

  // Navigate back, click link, scroll, coordinate click, screenshot
  await manager.navigate('default', baseUrl);
  const linkClick = await manager.click('default', '#about-link');
  assert.equal(linkClick.title, 'About Grantbound');
  assert.equal((await manager.evalDom('default', '.summary')).value, 'Zero-trust agent harness.');

  const coordClick = await manager.click('default', { x: 120, y: 240 });
  assert.equal(coordClick.clicked, true);
  assert.deepEqual(coordClick.target, { x: 120, y: 240 });

  const scrolled = await manager.scroll('default', 300);
  assert.equal(scrolled.scrollY, 300);

  const shot = await manager.screenshot('default');
  assert.equal(shot.mimeType, 'image/svg+xml');
  assert.ok(shot.dataUrl.startsWith('data:image/svg+xml;base64,'));

  // Safe redirect succeeds
  const redirOk = await manager.navigate('default', `${baseUrl}/redirect-about`);
  assert.equal(redirOk.title, 'About Grantbound');
  assert.equal(redirOk.url, `${baseUrl}/about`);

  // Redirect to cloud metadata IP must fail closed
  await assert.rejects(() => manager.navigate('default', `${baseUrl}/redirect-metadata`), /BROWSER_SSRF_BLOCKED/);

  // 404 captures error console log & network log
  const missing = await manager.navigate('default', `${baseUrl}/missing`);
  assert.equal(missing.status, 404);
  const cLogs = manager.getConsoleLogs('default');
  assert.ok(cLogs.some(l => l.level === 'error' && l.text.includes('HTTP 404')));
  const nLogs = manager.getNetworkLogs('default');
  assert.ok(nLogs.some(l => l.status === 404 && l.url.endsWith('/missing')));

  // Log capping at 200 entries
  for (let i = 0; i < 230; i++) {
    manager.appendConsoleLog('default', { level: 'log', text: `entry-${i}` });
  }
  const capped = manager.getConsoleLogs('default');
  assert.equal(capped.length, 200);
  assert.equal(capped[capped.length - 1]?.text, 'entry-229');

  // Human take-control state transitions
  const hcOn = manager.setHumanControl('default', true);
  assert.equal(hcOn.status, 'human_control');
  const hcOff = manager.setHumanControl('default', false);
  assert.equal(hcOff.status, 'active');

  // Multi-session listing & close
  await manager.navigate('tab-2', `${baseUrl}/about`);
  assert.equal(manager.listSessions().length, 2);
  await manager.close('tab-2');
  assert.equal(manager.getState('tab-2')?.status, 'closed');

  // Verify live SSE-ready update events fired
  assert.ok(events.some(e => e.type === 'navigate'));
  assert.ok(events.some(e => e.type === 'human_control'));
  assert.ok(events.some(e => e.type === 'close'));

  await manager.closeAll();
  assert.equal(manager.getState('default')?.status, 'closed');
});

test('BrowserSessionManager upgrades seamlessly to Playwright when installed and enforces route policy', async () => {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let routeHandler: ((route: PlaywrightRouteLike) => Promise<void> | void) | undefined;
  let currentUrl = 'about:blank';
  let closedBrowser = false;

  const mockPlaywright: PlaywrightModuleLike = {
    chromium: {
      async launch() {
        return {
          async newContext() {
            return {
              async newPage() {
                return {
                  async goto(url: string) {
                    currentUrl = url;
                    // Simulate Playwright console + response events
                    for (const fn of listeners.get('console') ?? []) {
                      fn({ type: () => 'log', text: () => 'playwright boot ok' });
                    }
                    for (const fn of listeners.get('response') ?? []) {
                      fn({
                        url: () => url,
                        status: () => 200,
                        ok: () => true,
                        request: () => ({ method: () => 'GET' }),
                        headers: () => ({ 'content-type': 'text/html' }),
                      });
                    }
                    return { status: () => 200 };
                  },
                  async title() {
                    return 'Playwright Live Page';
                  },
                  url() {
                    return currentUrl;
                  },
                  async click() {},
                  async fill() {},
                  async screenshot() {
                    return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
                  },
                  async evaluate<T>() {
                    return 'PW body text' as unknown as T;
                  },
                  mouse: {
                    async click() {},
                    async wheel() {},
                  },
                  async route(_pattern: string, handler: (route: PlaywrightRouteLike) => Promise<void> | void) {
                    routeHandler = handler;
                  },
                  on(event: string, listener: (...args: unknown[]) => void) {
                    const list = listeners.get(event) ?? [];
                    list.push(listener);
                    listeners.set(event, list);
                  },
                  async close() {},
                };
              },
              async close() {},
            };
          },
          async close() {
            closedBrowser = true;
          },
        };
      },
    },
  };

  const manager = new BrowserSessionManager({
    preferredDriver: 'auto',
    playwrightLoader: async () => mockPlaywright,
  });

  const nav = await manager.navigate('pw', baseUrl);
  assert.equal(nav.driver, 'playwright');
  assert.equal(nav.title, 'Playwright Live Page');
  assert.equal(nav.screenshotMimeType, 'image/png');

  const shot = await manager.screenshot('pw');
  assert.equal(shot.mimeType, 'image/png');
  assert.ok(shot.dataUrl.startsWith('data:image/png;base64,'));

  // Console and network events from Playwright captured
  assert.ok(manager.getConsoleLogs('pw').some(l => l.text === 'playwright boot ok'));
  assert.ok(manager.getNetworkLogs('pw').some(l => l.status === 200 && l.url === `${baseUrl}/`));

  // Route interceptor blocks metadata subresource requests inside Playwright
  assert.ok(routeHandler);
  let aborted = false;
  let continued = false;
  await routeHandler({
    request: () => ({ url: () => 'http://169.254.169.254/latest/meta-data/' }),
    abort: async () => { aborted = true; },
    continue: async () => { continued = true; },
  });
  assert.equal(aborted, true);
  assert.equal(continued, false);

  await manager.closeAll();
  assert.equal(closedBrowser, true);
});

test('validatePreviewPort, buildLocalPreviewUrl, and probeLocalPorts detect active localhost servers safely', async () => {
  assert.equal(validatePreviewPort(1024), 1024);
  assert.equal(validatePreviewPort(3000), 3000);
  assert.equal(validatePreviewPort('5173'), 5173);
  assert.equal(validatePreviewPort(65535), 65535);

  for (const bad of [0, 80, 443, 1023, 65536, -1, 3000.5, NaN, '3000abc', '', null, undefined]) {
    assert.throws(() => validatePreviewPort(bad), /BROWSER_INVALID_PREVIEW_PORT/);
  }

  assert.equal(buildLocalPreviewUrl(serverPort, '/about').toString(), `http://127.0.0.1:${serverPort}/about`);
  assert.throws(() => buildLocalPreviewUrl(serverPort, '//evil.example/steal'), /BROWSER_INVALID_PREVIEW_PATH/);

  // Reserve a guaranteed unused ephemeral port by binding and immediately closing
  const closedPort = await new Promise<number>(resolve => {
    const tmp = createServer();
    tmp.listen(0, '127.0.0.1', () => {
      const port = (tmp.address() as AddressInfo).port;
      tmp.close(() => resolve(port));
    });
  });

  const active = await probeLocalPorts([closedPort, serverPort], { timeoutMs: 250 });
  assert.equal(active.length, 1);
  assert.equal(active[0]?.port, serverPort);
  assert.equal(active[0]?.url, `http://localhost:${serverPort}`);
  assert.equal(active[0]?.host, '127.0.0.1');
});

test('registerBrowserCapabilities registers all 7 capabilities with untrusted_external provenance, human_control guard, and Priority-50 escalation', async () => {
  const manager = new BrowserSessionManager({ preferredDriver: 'http-dom' });
  const cup = denyByDefault({ maxCustomPolicyPriority: 49 });
  const coder = subject('agent:coder', { role: 'coder' }, true);

  const registered = registerBrowserCapabilities(cup, manager);
  assert.equal(registered.length, BROWSER_CAPABILITIES.length);
  assert.equal(registered.length, 7);

  // Verify exact risk levels and untrusted_external provenance tags
  const expectedRisks: Record<string, string> = {
    'browser.navigate': 'medium',
    'browser.click': 'medium',
    'browser.type': 'medium',
    'browser.screenshot': 'low',
    'browser.eval_dom': 'low',
    'browser.console_logs': 'low',
    'browser.network_logs': 'low',
  };
  for (const capId of BROWSER_CAPABILITIES) {
    const res = cup.getResource(capId);
    assert.ok(res, `capability ${capId} should be registered`);
    assert.deepEqual(res.provenanceTags, ['untrusted_external']);
    assert.equal((res as { risk?: string }).risk, expectedRisks[capId]);
  }

  // Deny-by-default before granting allow policy
  const denied = await cup.executeWithResult({
    subject: coder,
    capability: 'browser.navigate',
    input: { url: baseUrl },
    purpose: 'preview',
    context: { purpose: 'preview', channel: 'studio', sessionId: 'sess-1' },
  });
  assert.equal(denied.receipt.status, 'denied');

  // Register a Priority-50 external-input guarded capability to verify provenance escalation
  cup.register(defineCapability({
    id: 'workspace.bash',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'none',
    description: 'Test shell capability',
    risk: 'high',
    sideEffects: ['process_exec'],
    reversibility: 'irreversible',
    inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
    handler: async () => ({ ok: true }),
  }));
  allowCapabilitiesFor(cup, coder.id, [...BROWSER_CAPABILITIES, 'workspace.bash']);
  installExternalInputGuardrailForCapability(cup, 'workspace.bash');

  const ctx = { purpose: 'preview', channel: 'studio', sessionId: 'sess-1' };

  // Execute all 7 capabilities via Grantbound
  const navRes = await cup.executeWithResult({
    subject: coder,
    capability: 'browser.navigate',
    input: { sessionId: 's1', url: baseUrl },
    purpose: 'preview',
    context: ctx,
  });
  assert.equal(navRes.receipt.status, 'succeeded');
  assert.equal((navRes.result as { title: string }).title, 'Local Dev App & Preview');

  const typeRes = await cup.executeWithResult({
    subject: coder,
    capability: 'browser.type',
    input: { sessionId: 's1', selector: '#search-input', text: 'grantbound' },
    purpose: 'preview',
    context: ctx,
  });
  assert.equal(typeRes.receipt.status, 'succeeded');

  const clickRes = await cup.executeWithResult({
    subject: coder,
    capability: 'browser.click',
    input: { sessionId: 's1', selector: '#search-btn' },
    purpose: 'preview',
    context: ctx,
  });
  assert.equal(clickRes.receipt.status, 'succeeded');

  const evalRes = await cup.executeWithResult({
    subject: coder,
    capability: 'browser.eval_dom',
    input: { sessionId: 's1', expression: 'h1' },
    purpose: 'preview',
    context: ctx,
  });
  assert.equal(evalRes.receipt.status, 'succeeded');
  assert.equal((evalRes.result as { value: string }).value, 'Results for grantbound');

  const shotRes = await cup.executeWithResult({
    subject: coder,
    capability: 'browser.screenshot',
    input: { sessionId: 's1' },
    purpose: 'preview',
    context: ctx,
  });
  assert.equal(shotRes.receipt.status, 'succeeded');
  assert.ok((shotRes.result as { base64: string }).base64.length > 0);

  const consoleRes = await cup.executeWithResult({
    subject: coder,
    capability: 'browser.console_logs',
    input: { sessionId: 's1' },
    purpose: 'preview',
    context: ctx,
  });
  assert.equal(consoleRes.receipt.status, 'succeeded');
  assert.ok((consoleRes.result as { total: number }).total >= 1);

  const netRes = await cup.executeWithResult({
    subject: coder,
    capability: 'browser.network_logs',
    input: { sessionId: 's1' },
    purpose: 'preview',
    context: ctx,
  });
  assert.equal(netRes.receipt.status, 'succeeded');
  assert.ok((netRes.result as { total: number }).total >= 2);

  // Under human_control, mutating agent capabilities fail closed while read-only capabilities keep working
  manager.setHumanControl('s1', true);
  const blockedClick = await cup.executeWithResult({
    subject: coder,
    capability: 'browser.click',
    input: { sessionId: 's1', x: 10, y: 10 },
    purpose: 'preview',
    context: ctx,
  });
  assert.equal(blockedClick.receipt.status, 'failed');
  assert.match((blockedClick.result as { error?: string })?.error ?? '', /BROWSER_HUMAN_CONTROL_ACTIVE/);

  const readDuringHc = await cup.executeWithResult({
    subject: coder,
    capability: 'browser.screenshot',
    input: { sessionId: 's1' },
    purpose: 'preview',
    context: ctx,
  });
  assert.equal(readDuringHc.receipt.status, 'succeeded');

  // Verify Priority-50 external-input escalation fires when untrusted_external provenance is present
  const bashDecision = await cup.authorize({
    subject: coder,
    operation: 'execute',
    resource: { id: 'workspace.bash' },
    purpose: 'preview',
    context: { ...ctx, provenance: ['untrusted_external'] },
  });
  assert.ok(
    bashDecision.obligations.some(o => o.type === 'human_review'),
    'Priority-50 guardrail must attach human_review obligation when untrusted_external provenance is present',
  );
  const escalatedBash = await cup.executeWithResult({
    subject: coder,
    capability: 'workspace.bash',
    input: { command: 'echo hi' },
    purpose: 'preview',
    context: { ...ctx, provenance: ['untrusted_external'] },
  });
  assert.equal(escalatedBash.receipt.status, 'denied');
  assert.ok(escalatedBash.receipt.decision.obligations.some(o => o.type === 'human_review'));

  await manager.closeAll();
});
