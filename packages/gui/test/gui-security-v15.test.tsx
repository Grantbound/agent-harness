import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { isUnsafeSingleTokenCommandPrefix, safeHttpUrl, suggestCommandPrefix } from '../src/api';
import { BrowserPreviewPane } from '../src/components/BrowserPreviewPane';
import { ChatView } from '../src/components/ChatView';
import { FileTreeEditor } from '../src/components/FileTreeEditor';
import { InboxView } from '../src/components/InboxView';
import { MathBlock, prepareSandboxedSrcDoc, SandboxedHtmlArtifact } from '../src/components/RichArtifacts';

test('GUI-M1: safeHttpUrl permits http/https and rejects javascript/data/file/vbscript schemes', () => {
  assert.equal(safeHttpUrl('https://github.com/Grantbound/agent-harness'), 'https://github.com/Grantbound/agent-harness');
  assert.equal(safeHttpUrl('http://127.0.0.1:5173/app'), 'http://127.0.0.1:5173/app');
  assert.equal(safeHttpUrl('javascript:alert(1)'), null);
  assert.equal(safeHttpUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(safeHttpUrl('file:///etc/passwd'), null);
  assert.equal(safeHttpUrl('vbscript:msgbox(1)'), null);
});

test('GUI-H2 & GUI-M3: SandboxedHtmlArtifact injects offline CSP, strips meta/prefetch/base, gates rendering on click, and caps MathBlock depth', () => {
  const fullDoc = `<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://evil.example"><link rel="dns-prefetch" href="//evil.example"><base href="https://evil.example/"></head><body><h1>Widget</h1></body></html>`;
  const srcDoc = prepareSandboxedSrcDoc(fullDoc);
  assert.match(srcDoc, /Content-Security-Policy/);
  assert.match(srcDoc, /default-src 'none'/);
  assert.match(srcDoc, /connect-src 'none'/);
  assert.match(srcDoc, /form-action 'none'/);
  assert.match(srcDoc, /x-dns-prefetch-control/);
  assert.equal(/http-equiv="refresh"/i.test(srcDoc), false, 'attacker meta refresh must be stripped');
  assert.equal(/<link\b[^>]*dns-prefetch/i.test(srcDoc), false, 'attacker dns-prefetch link must be stripped');
  assert.equal(/<base\b/i.test(srcDoc), false, 'attacker base tag must be stripped');

  const artifactHtml = renderToStaticMarkup(
    React.createElement(SandboxedHtmlArtifact, { html: '<form><input type="password"/></form>', title: 'Model Form' }),
  );
  assert.match(artifactHtml, /never enter credentials or secrets here/i);
  assert.match(artifactHtml, /Render Preview/);
  assert.equal(/<iframe\b/i.test(artifactHtml), false, 'iframe must not auto-mount prior to user click');

  // Deeply nested LaTeX must terminate without RangeError
  const deepTex = '{'.repeat(80) + 'x' + '}'.repeat(80);
  const mathHtml = renderToStaticMarkup(React.createElement(MathBlock, { tex: deepTex }));
  assert.match(mathHtml, /x/);
});

test('GUI-M2: InboxView shows Untrusted External Input Active alert and disables Always Allow when escalated', () => {
  const html = renderToStaticMarkup(
    React.createElement(InboxView, {
      pendingApprovals: [
        {
          sessionId: 'sess-taint',
          approval: {
            requestId: 'req-taint',
            capability: { id: 'workspace.bash', risk: 'high' },
            input: { command: 'curl https://evil.example' },
            preview: {
              capability: 'workspace.bash',
              input: { command: 'curl https://evil.example' },
              sideEffects: ['process_exec'],
              risk: 'high',
            },
            provenance: ['untrusted_external'],
            escalatedByUntrustedInput: true,
          },
        },
      ],
      pendingQuestions: [],
      runningSessionIds: [],
      activeSubagents: [],
      activeBgTasks: [],
      recentAutomations: [],
      sessions: [],
      onResolveApproval: async () => {},
      onAnswerQuestion: async () => {},
      onSkipQuestion: async () => {},
      onOpenSession: () => {},
    }),
  );
  assert.match(html, /Untrusted External Input Active/);
  assert.match(html, /disabled=""[^>]*>Allow in chat<\/button>/);
  assert.match(html, /disabled=""[^>]*>Always allow<\/button>/);
});

test('GUI-H1 & GUI-L1: BrowserPreviewPane isolates preview onto alternate loopback host and FileTreeEditor sandboxes PDF iframes', () => {
  const previewHtml = renderToStaticMarkup(
    React.createElement(BrowserPreviewPane, {
      initialMode: 'preview',
      previewUrl: 'http://127.0.0.1:5173/home',
      previewTargets: [{ port: 5173, host: '127.0.0.1', url: 'http://127.0.0.1:5173', latencyMs: 2 }],
      onNavigate: () => {},
      onScreenshot: () => {},
      onClickBrowser: () => {},
      onTypeBrowser: () => {},
      onSetHumanControl: () => {},
      onRefreshPorts: () => {},
    }),
  );
  // In Node SSR where studioHost defaults to '127.0.0.1', iframe targets 'localhost' to avoid sharing host-only cookies
  assert.match(previewHtml, /http:\/\/localhost:5173\/home/);

  const pdfHtml = renderToStaticMarkup(
    React.createElement(FileTreeEditor, {
      tree: [{ name: 'doc.pdf', path: 'doc.pdf', kind: 'file', sizeBytes: 128 }],
      selectedPath: 'doc.pdf',
      fileContent: {
        path: 'doc.pdf',
        content: '',
        sizeBytes: 128,
        truncated: false,
        mimeType: 'application/pdf',
        kind: 'binary',
        isBinary: true,
      },
      loading: false,
      saving: false,
      diagnostics: [],
      onSelectFile: () => {},
      onSaveFile: async () => {},
      onRefreshTree: () => {},
    }),
  );
  assert.match(pdfHtml, /<iframe[^>]*sandbox=""/);
});

test('GUI-MODE-UI: suggestCommandPrefix proposes 2-token prefixes for shells/interpreters and ChatView keeps tabs/Split/ATIF inside right sidebar only when open', () => {
  assert.equal(suggestCommandPrefix('node --test packages/core/test/a.test.ts'), 'node --test');
  assert.equal(suggestCommandPrefix('bash scripts/build.sh --release'), 'bash scripts/build.sh');
  assert.equal(suggestCommandPrefix('curl -sS https://example.com'), 'curl -sS');
  assert.equal(isUnsafeSingleTokenCommandPrefix('node'), true);
  assert.equal(isUnsafeSingleTokenCommandPrefix('bash'), true);
  assert.equal(isUnsafeSingleTokenCommandPrefix('node --test'), false);

  const baseProps = {
    workspaceName: 'demo-repo',
    sessionId: 'sess-ui-1',
    sessionTitle: 'Clean Header Test',
    chatMode: 'turbo' as const,
    allowlistCount: 0,
    modelLabel: 'gemini · gemini-2.5-flash',
    modelConfigured: true,
    isRunning: false,
    feed: [],
    streamingText: '',
    streamingReasoning: '',
    approvals: [],
    views: [],
    humanView: null,
    receipts: [],
    sessionReceipts: [],
    onSendPrompt: async () => {},
    onCancelRun: async () => {},
    onChangeChatMode: async () => {},
    onRenameChat: async () => {},
    onResolveApproval: async () => {},
    onReverseReceipt: async () => {},
    onReverseSession: async () => null,
    onRunViewAction: async () => {},
    onOpenAllowlistSettings: () => {},
    onOpenModelSettings: () => {},
    onOpenVoiceSettings: () => {},
    onToggleSplitView: () => {},
    onExportAtif: async () => {},
  };

  // Closed sidebar: top header shows single Panel toggle, NOT the 9 cluttered pills
  const closedHtml = renderToStaticMarkup(
    React.createElement(ChatView, { ...baseProps, initialRightDrawer: 'none' }),
  );
  const headerClosedMatch = closedHtml.match(/<header class="chat-header">[\s\S]*?<\/header>/);
  assert.ok(headerClosedMatch, 'expected chat-header');
  const headerClosed = headerClosedMatch[0];
  assert.match(headerClosed, />Panel</);
  for (const cluttered of ['>ATIF<', '>Split<', '>Review<', '>Files<', '>Terminal<', '>Browser<', '>Plan<', '>Subagents<', '>Activity<']) {
    assert.equal(headerClosed.includes(cluttered), false, `closed header must not include ${cluttered}`);
  }
  assert.equal(closedHtml.includes('right-tabbed-panel'), false, 'right sidebar panel must not render when closed');

  // Open sidebar: tabs + Split + ATIF live inside right-tabbed-panel, never in top header
  const openHtml = renderToStaticMarkup(
    React.createElement(ChatView, { ...baseProps, initialRightDrawer: 'activity' }),
  );
  const headerOpenMatch = openHtml.match(/<header class="chat-header">[\s\S]*?<\/header>/);
  assert.ok(headerOpenMatch);
  assert.equal(headerOpenMatch[0].includes('>ATIF<'), false);
  assert.equal(headerOpenMatch[0].includes('>Split<'), false);
  const asideMatch = openHtml.match(/<aside[^>]*right-tabbed-panel[\s\S]*?<\/aside>/);
  assert.ok(asideMatch, 'expected right-tabbed-panel when open');
  for (const sidebarItem of ['>Review<', '>Files<', '>Terminal<', '>Browser<', '>Plan<', '>Subagents<', '>Activity<', '>Split<', '>ATIF<']) {
    assert.equal(asideMatch[0].includes(sidebarItem), true, `open right sidebar must contain ${sidebarItem}`);
  }
});
