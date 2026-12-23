import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { safeHttpUrl } from '../api';
import type { ConnectorDto, SecretMetaDto } from '../types';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  EditIcon,
  KeyIcon,
  PlugIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  ShieldIcon,
  TerminalIcon,
  TrashIcon,
} from './Icons';

interface McpOAuthConfigDto {
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scopes?: string[];
  audience?: string;
}

type ExtendedConnectorDto = ConnectorDto & {
  transport?: 'http' | 'stdio';
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  oauth?: McpOAuthConfigDto;
};

interface CatalogEntryDto {
  id: string;
  name: string;
  description: string;
  category: string;
  transport: 'http' | 'stdio';
  authType: 'none' | 'bearer' | 'oauth2' | 'env';
  requiredSecrets: string[];
  requiredVars?: string[];
  http?: {
    url: string;
    headers?: Record<string, string>;
    oauth?: Partial<McpOAuthConfigDto>;
  };
  stdio?: {
    command: string;
    args: string[];
    env?: Record<string, string>;
  };
  docsUrl?: string;
}

interface McpSnippetDto {
  command: string;
  args: string[];
  url: string;
  claudeDesktopJson: Record<string, unknown>;
  cursorJson: Record<string, unknown>;
}

interface OAuthStartResultDto {
  url: string;
  authorizationUrl?: string;
  state: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
}

interface ConnectorsPageProps {
  connectors: ConnectorDto[];
  secrets: SecretMetaDto[];
  onSaveConnector: (payload: {
    name: string;
    url: string;
    headers: Record<string, string>;
    allow: string[];
    defaultConfirmation: 'none' | 'explicit' | 'human_review';
    enabled: boolean;
    description?: string;
    isEdit?: boolean;
  }) => Promise<void>;
  onDeleteConnector: (name: string) => Promise<void>;
  onTestConnector: (name: string) => Promise<void>;
  onReloadConnectors: () => Promise<void>;
  onOpenSecretsSettings: () => void;
}

type ConnectorsTab = 'configured' | 'directory' | 'ide-bridge';

async function localApiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    const msg =
      data && typeof data === 'object' && 'error' in data && typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `Request failed (HTTP ${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

const FALLBACK_CATALOG: CatalogEntryDto[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: 'Repositories, pull requests, issues, code search, and GitHub Actions via GitHub MCP.',
    category: 'code',
    transport: 'http',
    authType: 'oauth2',
    requiredSecrets: ['GITHUB_TOKEN'],
    http: {
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer ${secret:GITHUB_TOKEN}' },
      oauth: {
        authorizationUrl: 'https://github.com/login/oauth/authorize',
        tokenUrl: 'https://github.com/login/oauth/access_token',
        scopes: ['repo', 'read:org'],
      },
    },
  },
  {
    id: 'linear',
    name: 'Linear',
    description: 'Issues, projects, cycles, and team workflows via Linear remote MCP.',
    category: 'issues',
    transport: 'http',
    authType: 'oauth2',
    requiredSecrets: ['LINEAR_API_KEY'],
    http: {
      url: 'https://mcp.linear.app/mcp',
      headers: { Authorization: 'Bearer ${secret:LINEAR_API_KEY}' },
      oauth: {
        authorizationUrl: 'https://linear.app/oauth/authorize',
        tokenUrl: 'https://api.linear.app/oauth/token',
        scopes: ['read', 'write'],
      },
    },
  },
  {
    id: 'slack',
    name: 'Slack',
    description: 'Read channels, threads, and post workspace updates via Slack MCP server.',
    category: 'chat',
    transport: 'stdio',
    authType: 'env',
    requiredSecrets: ['SLACK_BOT_TOKEN'],
    requiredVars: ['SLACK_TEAM_ID'],
    stdio: {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-slack'],
      env: { SLACK_BOT_TOKEN: '${secret:SLACK_BOT_TOKEN}', SLACK_TEAM_ID: '${var:SLACK_TEAM_ID}' },
    },
  },
  {
    id: 'playwright',
    name: 'Playwright',
    description: 'Browser automation, DOM snapshots, screenshots, and web verification via Playwright MCP.',
    category: 'browser',
    transport: 'stdio',
    authType: 'none',
    requiredSecrets: [],
    stdio: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
  },
  {
    id: 'filesystem',
    name: 'Filesystem',
    description: 'Scoped local filesystem read/write access via the reference Filesystem MCP server.',
    category: 'files',
    transport: 'stdio',
    authType: 'none',
    requiredSecrets: [],
    stdio: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    description: 'Read-only SQL introspection and querying against a PostgreSQL database.',
    category: 'database',
    transport: 'stdio',
    authType: 'env',
    requiredSecrets: ['POSTGRES_URL'],
    stdio: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres', '${secret:POSTGRES_URL}'] },
  },
  {
    id: 'sentry',
    name: 'Sentry',
    description: 'Inspect production errors, stack traces, and releases via Sentry MCP.',
    category: 'observability',
    transport: 'http',
    authType: 'bearer',
    requiredSecrets: ['SENTRY_AUTH_TOKEN'],
    http: {
      url: 'https://mcp.sentry.dev/mcp',
      headers: { Authorization: 'Bearer ${secret:SENTRY_AUTH_TOKEN}' },
    },
  },
  {
    id: 'notion',
    name: 'Notion',
    description: 'Search pages, databases, and engineering specs in Notion.',
    category: 'docs',
    transport: 'http',
    authType: 'bearer',
    requiredSecrets: ['NOTION_TOKEN'],
    http: {
      url: 'https://mcp.notion.com/mcp',
      headers: { Authorization: 'Bearer ${secret:NOTION_TOKEN}' },
    },
  },
  {
    id: 'brave-search',
    name: 'Brave Search',
    description: 'Web and local search via Brave Search MCP server.',
    category: 'search',
    transport: 'stdio',
    authType: 'env',
    requiredSecrets: ['BRAVE_API_KEY'],
    stdio: {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-brave-search'],
      env: { BRAVE_API_KEY: '${secret:BRAVE_API_KEY}' },
    },
  },
  {
    id: 'fetch',
    name: 'Fetch',
    description: 'Fetch web pages and convert HTML to clean Markdown via the reference Fetch MCP server.',
    category: 'web',
    transport: 'stdio',
    authType: 'none',
    requiredSecrets: [],
    stdio: { command: 'uvx', args: ['mcp-server-fetch'] },
  },
];

function parseHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function parseEnvLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function parseArgsLines(raw: string): string[] {
  return raw
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean);
}

function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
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
    return Promise.resolve(ok);
  } catch {
    return Promise.resolve(false);
  }
}

export function ConnectorsPage({
  connectors,
  secrets,
  onSaveConnector,
  onDeleteConnector,
  onTestConnector,
  onReloadConnectors,
  onOpenSecretsSettings,
}: ConnectorsPageProps) {
  const [activeTab, setActiveTab] = useState<ConnectorsTab>('configured');
  const [formOpen, setFormOpen] = useState(false);
  const [editingName, setEditingName] = useState<string | null>(null);

  // Common form fields
  const [transport, setTransport] = useState<'http' | 'stdio'>('http');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [allowText, setAllowText] = useState('');
  const [defaultConfirmation, setDefaultConfirmation] = useState<'none' | 'explicit' | 'human_review'>('explicit');
  const [enabled, setEnabled] = useState(true);

  // HTTP fields
  const [url, setUrl] = useState('');
  const [headersText, setHeadersText] = useState('');

  // stdio fields
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [cwd, setCwd] = useState('');
  const [envText, setEnvText] = useState('');

  // OAuth 2.0 + PKCE optional fields
  const [oauthEnabled, setOauthEnabled] = useState(false);
  const [oauthAuthUrl, setOauthAuthUrl] = useState('');
  const [oauthTokenUrl, setOauthTokenUrl] = useState('');
  const [oauthClientId, setOauthClientId] = useState('');
  const [oauthClientSecret, setOauthClientSecret] = useState('');
  const [oauthRedirectUri, setOauthRedirectUri] = useState('');
  const [oauthScopes, setOauthScopes] = useState('');
  const [oauthAudience, setOauthAudience] = useState('');

  // OAuth flow runtime feedback per connector
  const [oauthFlowState, setOauthFlowState] = useState<Record<string, OAuthStartResultDto>>({});

  // Directory catalog & filters
  const [catalog, setCatalog] = useState<CatalogEntryDto[]>(FALLBACK_CATALOG);
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogCategory, setCatalogCategory] = useState<string>('all');

  // External IDE MCP snippet
  const [mcpSnippet, setMcpSnippet] = useState<McpSnippetDto | null>(null);
  const [snippetTab, setSnippetTab] = useState<'claude' | 'cursor' | 'acp'>('claude');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusToast, setStatusToast] = useState<string | null>(null);

  const defaultRedirectUri =
    typeof window !== 'undefined' ? `${window.location.origin}/api/connectors/oauth/callback` : 'http://127.0.0.1:3333/api/connectors/oauth/callback';

  const flash = useCallback((msg: string) => {
    setStatusToast(msg);
    window.setTimeout(() => {
      setStatusToast(prev => (prev === msg ? null : prev));
    }, 2800);
  }, []);

  const handleCopySnippet = async (id: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(prev => (prev === id ? null : prev)), 1600);
    }
  };

  // Load curated catalog & MCP server snippet on mount
  useEffect(() => {
    let cancelled = false;
    void localApiJson<{ catalog?: CatalogEntryDto[] }>('/api/connectors/catalog')
      .then(data => {
        if (!cancelled && Array.isArray(data.catalog) && data.catalog.length > 0) {
          setCatalog(data.catalog);
        }
      })
      .catch(() => {
        // Keep FALLBACK_CATALOG
      });
    void localApiJson<McpSnippetDto>('/api/mcp/snippet')
      .then(data => {
        if (!cancelled && data && typeof data.url === 'string') {
          setMcpSnippet(data);
        }
      })
      .catch(() => {
        // Ignore if server not yet exposing snippet
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const openNew = (entry?: CatalogEntryDto) => {
    setError(null);
    setEditingName(null);
    setActiveTab('configured');
    const nextTransport = entry?.transport ?? 'http';
    setTransport(nextTransport);
    setName(entry?.id ?? '');
    setDescription(entry?.description ?? '');
    setUrl(entry?.http?.url ?? '');
    setHeadersText(
      entry?.http?.headers
        ? Object.entries(entry.http.headers)
            .map(([k, v]) => `${k}: ${v}`)
            .join('\n')
        : '',
    );
    setCommand(entry?.stdio?.command ?? '');
    setArgsText(entry?.stdio?.args ? entry.stdio.args.join('\n') : '');
    setCwd('');
    setEnvText(
      entry?.stdio?.env
        ? Object.entries(entry.stdio.env)
            .map(([k, v]) => `${k}=${v}`)
            .join('\n')
        : '',
    );
    const hasOAuth = Boolean(entry?.http?.oauth);
    setOauthEnabled(hasOAuth);
    setOauthAuthUrl(entry?.http?.oauth?.authorizationUrl ?? '');
    setOauthTokenUrl(entry?.http?.oauth?.tokenUrl ?? '');
    setOauthClientId(entry?.http?.oauth?.clientId ?? '');
    setOauthClientSecret(entry?.http?.oauth?.clientSecret ?? '');
    setOauthRedirectUri(entry?.http?.oauth?.redirectUri ?? defaultRedirectUri);
    setOauthScopes((entry?.http?.oauth?.scopes ?? []).join(' '));
    setOauthAudience(entry?.http?.oauth?.audience ?? '');
    setAllowText('');
    setDefaultConfirmation(entry?.category === 'chat' ? 'human_review' : 'explicit');
    setEnabled(true);
    setFormOpen(true);
  };

  const openEdit = (rawConn: ConnectorDto) => {
    const conn = rawConn as ExtendedConnectorDto;
    setError(null);
    setActiveTab('configured');
    setEditingName(conn.name);
    setName(conn.name);
    const inferredTransport: 'http' | 'stdio' = conn.transport === 'stdio' || (!conn.url && Boolean(conn.command)) ? 'stdio' : 'http';
    setTransport(inferredTransport);
    setUrl(conn.url ?? '');
    setDescription(conn.description ?? '');
    setHeadersText(
      Object.entries(conn.headers ?? {})
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n'),
    );
    setCommand(conn.command ?? '');
    setArgsText((conn.args ?? []).join('\n'));
    setCwd(conn.cwd ?? '');
    setEnvText(
      Object.entries(conn.env ?? {})
        .map(([k, v]) => `${k}=${v}`)
        .join('\n'),
    );
    const hasOAuth = Boolean(conn.oauth && conn.oauth.authorizationUrl);
    setOauthEnabled(hasOAuth);
    setOauthAuthUrl(conn.oauth?.authorizationUrl ?? '');
    setOauthTokenUrl(conn.oauth?.tokenUrl ?? '');
    setOauthClientId(conn.oauth?.clientId ?? '');
    setOauthClientSecret(conn.oauth?.clientSecret ?? '');
    setOauthRedirectUri(conn.oauth?.redirectUri ?? defaultRedirectUri);
    setOauthScopes((conn.oauth?.scopes ?? []).join(' '));
    setOauthAudience(conn.oauth?.audience ?? '');
    setAllowText((conn.allow ?? []).join(', '));
    setDefaultConfirmation(conn.defaultConfirmation ?? 'explicit');
    setEnabled(conn.enabled);
    setFormOpen(true);
  };

  const buildOAuthPayload = (): McpOAuthConfigDto | undefined => {
    if (transport !== 'http' || !oauthEnabled) return undefined;
    if (!oauthAuthUrl.trim() || !oauthTokenUrl.trim() || !oauthClientId.trim()) {
      throw new Error('OAuth 2.0 requires Authorization URL, Token URL, and Client ID.');
    }
    const scopes = oauthScopes
      .split(/[\s,]+/)
      .map(s => s.trim())
      .filter(Boolean);
    return {
      authorizationUrl: oauthAuthUrl.trim(),
      tokenUrl: oauthTokenUrl.trim(),
      clientId: oauthClientId.trim(),
      ...(oauthClientSecret.trim() ? { clientSecret: oauthClientSecret.trim() } : {}),
      redirectUri: oauthRedirectUri.trim() || defaultRedirectUri,
      ...(scopes.length > 0 ? { scopes } : {}),
      ...(oauthAudience.trim() ? { audience: oauthAudience.trim() } : {}),
    };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy('save');
    try {
      const cleanName = name.trim();
      const allow = allowText
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      const oauth = buildOAuthPayload();

      if (transport === 'http' && !oauth) {
        await onSaveConnector({
          name: cleanName,
          url: url.trim(),
          description: description.trim() || undefined,
          headers: parseHeaders(headersText),
          allow,
          defaultConfirmation,
          enabled,
          isEdit: Boolean(editingName),
        });
      } else {
        const body: Record<string, unknown> = {
          name: cleanName,
          transport,
          description: description.trim() || undefined,
          allow,
          defaultConfirmation,
          enabled,
        };
        if (transport === 'http') {
          body.url = url.trim();
          body.headers = parseHeaders(headersText);
          if (oauth) body.oauth = oauth;
        } else {
          if (!command.trim()) {
            throw new Error('Executable command is required for stdio MCP connectors.');
          }
          body.command = command.trim();
          body.args = parseArgsLines(argsText);
          if (cwd.trim()) body.cwd = cwd.trim();
          const parsedEnv = parseEnvLines(envText);
          if (Object.keys(parsedEnv).length > 0) body.env = parsedEnv;
        }

        if (editingName) {
          await localApiJson(`/api/connectors/${encodeURIComponent(editingName)}`, {
            method: 'PUT',
            body: JSON.stringify(body),
          });
        } else {
          await localApiJson('/api/connectors', {
            method: 'POST',
            body: JSON.stringify(body),
          });
        }
        await onReloadConnectors();
      }
      setFormOpen(false);
      setEditingName(null);
      flash(`Saved connector "${cleanName}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save connector');
    } finally {
      setBusy(null);
    }
  };

  const toggleAllowedTool = async (rawConn: ConnectorDto, fullToolId: string) => {
    const conn = rawConn as ExtendedConnectorDto;
    const shortName = fullToolId.startsWith(`${conn.name}.`) ? fullToolId.slice(conn.name.length + 1) : fullToolId;
    const hasIt = conn.allow.includes(shortName) || conn.allow.includes(fullToolId);
    const nextAllow = hasIt
      ? conn.allow.filter(a => a !== shortName && a !== fullToolId)
      : [...conn.allow, shortName];
    setBusy(`toggle-${conn.name}`);
    setError(null);
    try {
      const isStdioOrOAuth = conn.transport === 'stdio' || Boolean(conn.oauth);
      if (!isStdioOrOAuth) {
        await onSaveConnector({
          name: conn.name,
          url: conn.url ?? '',
          headers: conn.headers,
          allow: nextAllow,
          defaultConfirmation: conn.defaultConfirmation,
          enabled: conn.enabled,
          description: conn.description,
          isEdit: true,
        });
      } else {
        await localApiJson(`/api/connectors/${encodeURIComponent(conn.name)}`, {
          method: 'PUT',
          body: JSON.stringify({
            transport: conn.transport ?? (conn.command ? 'stdio' : 'http'),
            url: conn.url,
            headers: conn.headers,
            command: conn.command,
            args: conn.args,
            cwd: conn.cwd,
            env: conn.env,
            oauth: conn.oauth,
            allow: nextAllow,
            defaultConfirmation: conn.defaultConfirmation,
            enabled: conn.enabled,
            description: conn.description,
          }),
        });
        await onReloadConnectors();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update connector tools');
    } finally {
      setBusy(null);
    }
  };

  const handleStartOAuth = async (conn: ExtendedConnectorDto) => {
    setError(null);
    setBusy(`oauth-${conn.name}`);
    try {
      const redirectUri = conn.oauth?.redirectUri || defaultRedirectUri;
      const res = await localApiJson<OAuthStartResultDto>(
        `/api/connectors/${encodeURIComponent(conn.name)}/oauth/start`,
        {
          method: 'POST',
          body: JSON.stringify({ redirectUri }),
        },
      );
      setOauthFlowState(prev => ({ ...prev, [conn.name]: res }));
      flash(`OAuth 2.0 + PKCE authorization link ready for "${conn.name}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to start OAuth flow for "${conn.name}"`);
    } finally {
      setBusy(null);
    }
  };

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const item of catalog) set.add(item.category);
    return ['all', ...Array.from(set).sort()];
  }, [catalog]);

  const filteredCatalog = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase();
    return catalog.filter(item => {
      if (catalogCategory !== 'all' && item.category !== catalogCategory) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q)
        || item.id.toLowerCase().includes(q)
        || item.description.toLowerCase().includes(q)
        || item.category.toLowerCase().includes(q)
      );
    });
  }, [catalog, catalogQuery, catalogCategory]);

  const claudeSnippetText = useMemo(() => {
    if (mcpSnippet?.claudeDesktopJson) {
      return JSON.stringify(mcpSnippet.claudeDesktopJson, null, 2);
    }
    return JSON.stringify(
      {
        mcpServers: {
          grantbound: {
            command: 'grantbound',
            args: ['mcp', '--workspace', '.'],
          },
        },
      },
      null,
      2,
    );
  }, [mcpSnippet]);

  const cursorSnippetText = useMemo(() => {
    if (mcpSnippet?.cursorJson) {
      return JSON.stringify(mcpSnippet.cursorJson, null, 2);
    }
    return JSON.stringify(
      {
        mcpServers: {
          grantbound: {
            url: 'http://127.0.0.1:3333/mcp',
            command: 'grantbound',
            args: ['mcp', '--workspace', '.'],
          },
        },
      },
      null,
      2,
    );
  }, [mcpSnippet]);

  const acpSnippetText = useMemo(() => {
    const workspaceArg =
      mcpSnippet?.args && mcpSnippet.args.length >= 3 && mcpSnippet.args[1] === '--workspace'
        ? mcpSnippet.args[2]
        : '.';
    return [
      '# Run Grantbound as an Agent Client Protocol (ACP) server (Zed, JetBrains, Neovim)',
      `grantbound acp --workspace ${workspaceArg}`,
      '',
      '# Example Zed / ACP agent entry (settings.json):',
      JSON.stringify(
        {
          agent_servers: {
            grantbound: {
              command: 'grantbound',
              args: ['acp', '--workspace', workspaceArg],
            },
          },
        },
        null,
        2,
      ),
    ].join('\n');
  }, [mcpSnippet]);

  const configuredNames = useMemo(() => new Set(connectors.map(c => c.name)), [connectors]);

  return (
    <div className="page-stage">
      <header className="page-header">
        <div>
          <h1>Connectors &amp; MCP</h1>
          <p>Connect Streamable HTTP &amp; stdio MCP servers under Grantbound&rsquo;s deny-by-default boundary, or expose Grantbound to external IDEs.</p>
        </div>
        <div className="page-header-actions">
          {statusToast && <span className="badge allow">{statusToast}</span>}
          <button
            type="button"
            className="btn subtle"
            disabled={busy === 'reload'}
            onClick={async () => {
              setError(null);
              setBusy('reload');
              try {
                await onReloadConnectors();
              } catch (err) {
                setError(err instanceof Error ? err.message : 'Failed to refresh connectors');
              } finally {
                setBusy(null);
              }
            }}
          >
            <RefreshIcon size={14} /> Refresh All
          </button>
          <button type="button" className="btn primary" onClick={() => openNew()}>
            <PlusIcon size={14} /> Add Connector
          </button>
        </div>
      </header>

      <div className="subtab-bar">
        <button
          type="button"
          className={`subtab ${activeTab === 'configured' ? 'active' : ''}`}
          onClick={() => setActiveTab('configured')}
        >
          Configured ({connectors.length})
        </button>
        <button
          type="button"
          className={`subtab ${activeTab === 'directory' ? 'active' : ''}`}
          onClick={() => setActiveTab('directory')}
        >
          Plugin Directory ({catalog.length})
        </button>
        <button
          type="button"
          className={`subtab ${activeTab === 'ide-bridge' ? 'active' : ''}`}
          onClick={() => setActiveTab('ide-bridge')}
        >
          Connect External IDEs (MCP / ACP)
        </button>
      </div>

      <div className="page-scroll">
        <div className="page-inner">
          {error && !formOpen && <div className="alert-error">{error}</div>}

          <div className="callout-info">
            <ShieldIcon size={16} />
            <div>
              <strong>Deny-by-default MCP isolation (HTTP + stdio)</strong>
              <p>
                Remote and subprocess MCP tools are never exposed until explicitly allowed. Inject encrypted credentials
                via <code>{'${secret:NAME}'}</code> (scoped to <code>mcp:&lt;name&gt;</code> in Secrets Vault). External
                responses automatically trigger Grantbound&rsquo;s priority-50 untrusted-input guardrail.
              </p>
            </div>
            <button type="button" className="btn subtle" onClick={onOpenSecretsSettings}>
              <KeyIcon size={13} /> Secrets Vault
            </button>
          </div>

          {/* ADD / EDIT CONNECTOR FORM */}
          {formOpen && (
            <form className="panel-card form-stack" onSubmit={e => void handleSubmit(e)}>
              <div className="panel-card-header">
                <strong>{editingName ? `Edit Connector: ${editingName}` : 'Add MCP Connector'}</strong>
                <button type="button" className="btn subtle" onClick={() => setFormOpen(false)}>
                  Cancel
                </button>
              </div>
              {error && <div className="alert-error">{error}</div>}

              <div className="field">
                <span>MCP Transport</span>
                <div className="segmented-control" style={{ alignSelf: 'flex-start' }}>
                  <button
                    type="button"
                    className={transport === 'http' ? 'active' : ''}
                    onClick={() => setTransport('http')}
                  >
                    <PlugIcon size={13} /> Streamable HTTP
                  </button>
                  <button
                    type="button"
                    className={transport === 'stdio' ? 'active' : ''}
                    onClick={() => setTransport('stdio')}
                  >
                    <TerminalIcon size={13} /> Local stdio Subprocess
                  </button>
                </div>
              </div>

              <div className="form-row-2">
                <label className="field">
                  <span>Connector name (namespace)</span>
                  <input
                    value={name}
                    onChange={e => setName(e.target.value)}
                    disabled={Boolean(editingName)}
                    placeholder="e.g. github, linear, playwright, postgres"
                    required
                  />
                </label>
                <label className="field">
                  <span>Default confirmation for its tools</span>
                  <select
                    value={defaultConfirmation}
                    onChange={e => setDefaultConfirmation(e.target.value as 'none' | 'explicit' | 'human_review')}
                  >
                    <option value="explicit">Ask for approval (explicit)</option>
                    <option value="human_review">Require human review</option>
                    <option value="none">Run automatically (no confirmation)</option>
                  </select>
                </label>
              </div>

              {transport === 'http' ? (
                <>
                  <label className="field">
                    <span>Streamable HTTP MCP Endpoint URL</span>
                    <input
                      value={url}
                      onChange={e => setUrl(e.target.value)}
                      placeholder="https://example.com/mcp"
                      required
                    />
                  </label>

                  <div className="field">
                    <span>
                      HTTP Headers <em className="muted">(one per line: Header-Name: value — supports {'${secret:NAME}'})</em>
                    </span>
                    <textarea
                      rows={3}
                      value={headersText}
                      onChange={e => setHeadersText(e.target.value)}
                      placeholder="Authorization: Bearer ${secret:GITHUB_TOKEN}"
                    />
                    {secrets.length > 0 && (
                      <div className="chip-row">
                        <span className="muted-tiny">Insert secret:</span>
                        {secrets.map(s => (
                          <button
                            key={`${s.scope}:${s.name}`}
                            type="button"
                            className="chip-btn"
                            onClick={() =>
                              setHeadersText(prev =>
                                `${prev.trim() ? `${prev.trim()}\n` : ''}Authorization: Bearer \${secret:${s.name}}`,
                              )
                            }
                          >
                            {'${'}secret:{s.name}
                            {'}'}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Optional OAuth 2.0 + PKCE */}
                  <div className="collapsible-box">
                    <button
                      type="button"
                      className="collapse-header"
                      onClick={() => setOauthEnabled(v => !v)}
                    >
                      <div className="connector-title-wrap">
                        {oauthEnabled ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
                        <strong>OAuth 2.0 + PKCE Authentication</strong>
                        <span className={`badge ${oauthEnabled ? 'allow' : ''}`}>
                          {oauthEnabled ? 'Enabled' : 'Optional'}
                        </span>
                      </div>
                      <span className="muted-tiny">PKCE verifier stays server-side</span>
                    </button>
                    {oauthEnabled && (
                      <div className="form-stack" style={{ marginTop: '10px' }}>
                        <div className="form-row-2">
                          <label className="field">
                            <span>Authorization URL</span>
                            <input
                              value={oauthAuthUrl}
                              onChange={e => setOauthAuthUrl(e.target.value)}
                              placeholder="https://provider.com/oauth/authorize"
                              required={oauthEnabled}
                            />
                          </label>
                          <label className="field">
                            <span>Token URL</span>
                            <input
                              value={oauthTokenUrl}
                              onChange={e => setOauthTokenUrl(e.target.value)}
                              placeholder="https://provider.com/oauth/token"
                              required={oauthEnabled}
                            />
                          </label>
                        </div>
                        <div className="form-row-2">
                          <label className="field">
                            <span>Client ID</span>
                            <input
                              value={oauthClientId}
                              onChange={e => setOauthClientId(e.target.value)}
                              placeholder="oauth-client-id"
                              required={oauthEnabled}
                            />
                          </label>
                          <label className="field">
                            <span>Client Secret <em className="muted">(optional — supports {'${secret:NAME}'})</em></span>
                            <input
                              value={oauthClientSecret}
                              onChange={e => setOauthClientSecret(e.target.value)}
                              placeholder="${secret:OAUTH_CLIENT_SECRET}"
                            />
                          </label>
                        </div>
                        <div className="form-row-2">
                          <label className="field">
                            <span>Redirect URI</span>
                            <input
                              value={oauthRedirectUri}
                              onChange={e => setOauthRedirectUri(e.target.value)}
                              placeholder={defaultRedirectUri}
                            />
                          </label>
                          <label className="field">
                            <span>Scopes <em className="muted">(space or comma-separated)</em></span>
                            <input
                              value={oauthScopes}
                              onChange={e => setOauthScopes(e.target.value)}
                              placeholder="read write repo"
                            />
                          </label>
                        </div>
                        <label className="field">
                          <span>Audience <em className="muted">(optional)</em></span>
                          <input
                            value={oauthAudience}
                            onChange={e => setOauthAudience(e.target.value)}
                            placeholder="https://api.example.com"
                          />
                        </label>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="form-row-2">
                    <label className="field">
                      <span>Executable Command</span>
                      <input
                        value={command}
                        onChange={e => setCommand(e.target.value)}
                        placeholder="e.g. npx, uvx, node, python3"
                        required
                      />
                    </label>
                    <label className="field">
                      <span>Working Directory <em className="muted">(optional, relative to workspace)</em></span>
                      <input
                        value={cwd}
                        onChange={e => setCwd(e.target.value)}
                        placeholder="Leave blank for workspace root"
                      />
                    </label>
                  </div>

                  <label className="field">
                    <span>
                      Arguments <em className="muted">(one argument per line — supports {'${secret:NAME}'} and {'${var:NAME}'})</em>
                    </span>
                    <textarea
                      className="mono-area"
                      rows={3}
                      value={argsText}
                      onChange={e => setArgsText(e.target.value)}
                      placeholder={'-y\n@playwright/mcp@latest'}
                    />
                  </label>

                  <div className="field">
                    <span>
                      Environment Variables <em className="muted">(one per line: KEY=value — supports {'${secret:NAME}'})</em>
                    </span>
                    <textarea
                      className="mono-area"
                      rows={3}
                      value={envText}
                      onChange={e => setEnvText(e.target.value)}
                      placeholder={'SLACK_BOT_TOKEN=${secret:SLACK_BOT_TOKEN}\nSLACK_TEAM_ID=${var:SLACK_TEAM_ID}'}
                    />
                    {secrets.length > 0 && (
                      <div className="chip-row">
                        <span className="muted-tiny">Insert secret into env:</span>
                        {secrets.map(s => (
                          <button
                            key={`${s.scope}:${s.name}`}
                            type="button"
                            className="chip-btn"
                            onClick={() =>
                              setEnvText(prev =>
                                `${prev.trim() ? `${prev.trim()}\n` : ''}${s.name}=\${secret:${s.name}}`,
                              )
                            }
                          >
                            {'${'}secret:{s.name}
                            {'}'}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}

              <label className="field">
                <span>Description <em className="muted">(optional)</em></span>
                <input
                  value={description}
                  onChange={e => setDescription(e.target.value)}
                  placeholder="What this connector gives the agent access to"
                />
              </label>

              <label className="field">
                <span>
                  Allowed tools{' '}
                  <em className="muted">(comma-separated; leave empty to discover tools first with deny-by-default)</em>
                </span>
                <input
                  value={allowText}
                  onChange={e => setAllowText(e.target.value)}
                  placeholder="list_issues, get_pull_request"
                />
              </label>

              <div className="form-footer">
                <label className="checkbox-row">
                  <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
                  <span>Enabled</span>
                </label>
                <button type="submit" className="btn primary" disabled={busy === 'save'}>
                  {busy === 'save' ? 'Connecting…' : editingName ? 'Save & Reconnect' : 'Save & Connect'}
                </button>
              </div>
            </form>
          )}

          {/* TAB 1: CONFIGURED CONNECTORS */}
          {activeTab === 'configured' && (
            <>
              <div className="section-subhead">
                <span>Configured in this workspace ({connectors.length})</span>
                <span className="muted-tiny">
                  Stored in <code>.harness/mcp.json</code>
                </span>
              </div>

              {connectors.length === 0 ? (
                <div className="empty-card">
                  No MCP connectors configured for this workspace yet.{' '}
                  <button
                    type="button"
                    className="inline-link-btn"
                    onClick={() => setActiveTab('directory')}
                  >
                    Browse the curated Plugin Directory →
                  </button>{' '}
                  or click <strong>Add Connector</strong> above.
                </div>
              ) : (
                <div className="card-grid">
                  {connectors.map(rawConn => {
                    const conn = rawConn as ExtendedConnectorDto;
                    const connTransport = conn.transport === 'stdio' || (!conn.url && Boolean(conn.command)) ? 'stdio' : 'http';
                    const oauthInfo = oauthFlowState[conn.name];
                    const endpointSummary =
                      connTransport === 'stdio'
                        ? [conn.command ?? '', ...(conn.args ?? [])].filter(Boolean).join(' ')
                        : conn.url ?? '';
                    return (
                      <div key={conn.name} className="panel-card connector-card">
                        <div className="panel-card-header">
                          <div className="connector-title-wrap">
                            <span
                              className={`status-dot ${conn.status === 'connected' ? 'ok' : conn.status === 'error' ? 'err' : 'off'}`}
                            />
                            <strong>{conn.name}</strong>
                            <span className={`badge ${connTransport === 'stdio' ? 'info' : ''}`}>{connTransport}</span>
                            <span
                              className={`badge ${conn.status === 'connected' ? 'allow' : conn.status === 'error' ? 'danger' : ''}`}
                            >
                              {conn.status}
                            </span>
                          </div>
                          <div className="row-actions">
                            {conn.oauth && (
                              <button
                                type="button"
                                className="btn secondary tiny"
                                disabled={busy === `oauth-${conn.name}`}
                                onClick={() => void handleStartOAuth(conn)}
                                title="Start OAuth 2.0 + PKCE authorization flow"
                              >
                                <KeyIcon size={12} /> {busy === `oauth-${conn.name}` ? 'Starting…' : 'Start OAuth Flow'}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn subtle"
                              disabled={busy === `test-${conn.name}`}
                              onClick={async () => {
                                setError(null);
                                setBusy(`test-${conn.name}`);
                                try {
                                  await onTestConnector(conn.name);
                                } catch (err) {
                                  setError(err instanceof Error ? err.message : `Failed to test connector "${conn.name}"`);
                                } finally {
                                  setBusy(null);
                                }
                              }}
                            >
                              <RefreshIcon size={12} /> Test
                            </button>
                            <button type="button" className="btn subtle" onClick={() => openEdit(conn)}>
                              <EditIcon size={12} /> Edit
                            </button>
                            {confirmDeleteName === conn.name ? (
                              <>
                                <button
                                  type="button"
                                  className="btn danger tiny"
                                  disabled={busy === `del-${conn.name}`}
                                  onClick={async () => {
                                    setError(null);
                                    setBusy(`del-${conn.name}`);
                                    try {
                                      await onDeleteConnector(conn.name);
                                      setConfirmDeleteName(null);
                                    } catch (err) {
                                      setError(err instanceof Error ? err.message : `Failed to delete connector "${conn.name}"`);
                                    } finally {
                                      setBusy(null);
                                    }
                                  }}
                                >
                                  {busy === `del-${conn.name}` ? 'Deleting…' : 'Confirm'}
                                </button>
                                <button
                                  type="button"
                                  className="btn subtle tiny"
                                  onClick={() => setConfirmDeleteName(null)}
                                >
                                  Cancel
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="btn danger-outline"
                                title={`Delete connector ${conn.name}`}
                                onClick={() => setConfirmDeleteName(conn.name)}
                              >
                                <TrashIcon size={12} />
                              </button>
                            )}
                          </div>
                        </div>

                        {conn.description && <p className="card-desc">{conn.description}</p>}
                        {endpointSummary && <div className="connector-url mono">{endpointSummary}</div>}
                        {connTransport === 'stdio' && conn.cwd && (
                          <div className="muted-tiny mono">cwd: {conn.cwd}</div>
                        )}

                        {conn.error && <div className="alert-error compact">{conn.error}</div>}

                        {oauthInfo && (() => {
                          const safeOAuthUrl = safeHttpUrl(oauthInfo.url);
                          return (
                            <div className="callout-info" style={{ padding: '10px 12px' }}>
                              <KeyIcon size={14} />
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <strong>OAuth 2.0 PKCE Ready ({oauthInfo.codeChallengeMethod ?? 'S256'})</strong>
                                <p className="mono" style={{ wordBreak: 'break-all', fontSize: '11px' }}>
                                  {oauthInfo.url}
                                </p>
                                <div className="row-actions" style={{ marginTop: '6px' }}>
                                  {safeOAuthUrl && (
                                    <a
                                      href={safeOAuthUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="btn primary tiny"
                                    >
                                      Open Authorization Page
                                    </a>
                                  )}
                                  <button
                                    type="button"
                                    className="btn subtle tiny"
                                    onClick={() => void handleCopySnippet(`oauth-${conn.name}`, oauthInfo.url)}
                                  >
                                    <CopyIcon size={11} /> {copiedId === `oauth-${conn.name}` ? 'Copied' : 'Copy URL'}
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        })()}

                        <div className="connector-meta-row">
                          <span className="badge">confirmation: {conn.defaultConfirmation}</span>
                          <span className="badge">
                            {conn.allow.length} allowed tool{conn.allow.length === 1 ? '' : 's'}
                          </span>
                          {conn.oauth && <span className="badge info">OAuth 2.0</span>}
                        </div>

                        {conn.tools.length > 0 && (
                          <div className="tool-chip-section">
                            <div className="muted-tiny">Discovered tools (click to allow/revoke):</div>
                            <div className="chip-row">
                              {conn.tools.map(t => {
                                const shortName = t.startsWith(`${conn.name}.`) ? t.slice(conn.name.length + 1) : t;
                                const isAllowed = conn.allow.includes(shortName) || conn.allow.includes(t);
                                return (
                                  <button
                                    key={t}
                                    type="button"
                                    className={`chip-btn ${isAllowed ? 'active' : ''}`}
                                    onClick={() => void toggleAllowedTool(conn, t)}
                                    title={isAllowed ? 'Click to revoke agent access' : 'Click to grant agent access'}
                                  >
                                    {isAllowed ? '✓ ' : '+ '}
                                    {shortName}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* TAB 2: CURATED CONNECTOR / PLUGIN DIRECTORY */}
          {activeTab === 'directory' && (
            <div className="stack-list">
              <div className="panel-card form-stack">
                <div className="panel-card-header">
                  <div>
                    <strong>Curated MCP Connector &amp; Plugin Directory</strong>
                    <div className="muted-tiny">
                      1-click prefill into Add Connector with Streamable HTTP, stdio subprocess, and OAuth 2.0 defaults.
                    </div>
                  </div>
                  <span className="badge">{filteredCatalog.length} of {catalog.length}</span>
                </div>

                <div className="filter-row">
                  <div className="sidebar-search" style={{ flex: 1 }}>
                    <SearchIcon size={13} className="sidebar-search-icon" />
                    <input
                      value={catalogQuery}
                      onChange={e => setCatalogQuery(e.target.value)}
                      placeholder="Filter directory by name, capability, or category…"
                    />
                  </div>
                </div>

                <div className="chip-row">
                  {categories.map(cat => (
                    <button
                      key={cat}
                      type="button"
                      className={`chip-btn ${catalogCategory === cat ? 'active' : ''}`}
                      onClick={() => setCatalogCategory(cat)}
                    >
                      {cat === 'all' ? 'All Categories' : cat}
                    </button>
                  ))}
                </div>
              </div>

              <div className="catalog-grid">
                {filteredCatalog.map(entry => {
                  const isInstalled = configuredNames.has(entry.id);
                  const safeDocsUrl = safeHttpUrl(entry.docsUrl);
                  return (
                    <div key={entry.id} className="panel-card catalog-card">
                      <div className="panel-card-header">
                        <div className="connector-title-wrap">
                          {entry.transport === 'stdio' ? <TerminalIcon size={15} /> : <PlugIcon size={15} />}
                          <strong>{entry.name}</strong>
                          <span className={`badge ${entry.transport === 'stdio' ? 'info' : ''}`}>{entry.transport}</span>
                          {isInstalled && <span className="badge allow">Configured</span>}
                        </div>
                        <button
                          type="button"
                          className={`btn ${isInstalled ? 'subtle' : 'primary'} tiny`}
                          onClick={() => openNew(entry)}
                        >
                          {isInstalled ? 'Reconfigure' : '1-Click Configure'}
                        </button>
                      </div>
                      <p className="card-desc">{entry.description}</p>
                      <div className="connector-meta-row">
                        <span className="badge">{entry.category}</span>
                        <span className="badge">auth: {entry.authType}</span>
                        {entry.requiredSecrets.map(sec => (
                          <span key={sec} className="badge mono">
                            secret:{sec}
                          </span>
                        ))}
                        {(entry.requiredVars ?? []).map(v => (
                          <span key={v} className="badge mono">
                            var:{v}
                          </span>
                        ))}
                      </div>
                      {safeDocsUrl && (
                        <div className="muted-tiny">
                          <a href={safeDocsUrl} target="_blank" rel="noopener noreferrer" className="md-link">
                            Documentation ↗
                          </a>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* TAB 3: CONNECT EXTERNAL IDEs TO GRANTBOUND */}
          {activeTab === 'ide-bridge' && (
            <div className="stack-list">
              <div className="panel-card form-stack">
                <div className="panel-card-header">
                  <div>
                    <strong>Connect External IDEs to Grantbound (<code>POST /mcp</code>)</strong>
                    <div className="muted-tiny">
                      Expose this workspace&rsquo;s Grantbound-governed tools, receipts, and policies to Claude Desktop, Cursor, Windsurf, or any ACP-compatible editor.
                    </div>
                  </div>
                  <span className="badge allow">Live endpoint</span>
                </div>

                <div className="pairing-url-row">
                  <span className="muted-tiny">Streamable HTTP MCP URL:</span>
                  <code className="mono">{mcpSnippet?.url ?? 'http://127.0.0.1:3333/mcp'}</code>
                  <button
                    type="button"
                    className="btn subtle tiny"
                    onClick={() => void handleCopySnippet('mcp-url', mcpSnippet?.url ?? 'http://127.0.0.1:3333/mcp')}
                  >
                    {copiedId === 'mcp-url' ? <CheckIcon size={12} /> : <CopyIcon size={12} />}{' '}
                    {copiedId === 'mcp-url' ? 'Copied' : 'Copy URL'}
                  </button>
                </div>

                <div className="segmented-control" style={{ alignSelf: 'flex-start' }}>
                  <button
                    type="button"
                    className={snippetTab === 'claude' ? 'active' : ''}
                    onClick={() => setSnippetTab('claude')}
                  >
                    Claude Desktop (JSON)
                  </button>
                  <button
                    type="button"
                    className={snippetTab === 'cursor' ? 'active' : ''}
                    onClick={() => setSnippetTab('cursor')}
                  >
                    Cursor / Windsurf (JSON)
                  </button>
                  <button
                    type="button"
                    className={snippetTab === 'acp' ? 'active' : ''}
                    onClick={() => setSnippetTab('acp')}
                  >
                    Agent Client Protocol (grantbound acp)
                  </button>
                </div>

                {snippetTab === 'claude' && (
                  <div className="ide-snippet-box">
                    <div className="code-block-header">
                      <span>claude_desktop_config.json</span>
                      <button
                        type="button"
                        className="icon-text-btn"
                        onClick={() => void handleCopySnippet('claude-json', claudeSnippetText)}
                      >
                        <CopyIcon size={12} /> {copiedId === 'claude-json' ? 'Copied' : 'Copy JSON'}
                      </button>
                    </div>
                    <pre className="code">
                      <code>{claudeSnippetText}</code>
                    </pre>
                  </div>
                )}

                {snippetTab === 'cursor' && (
                  <div className="ide-snippet-box">
                    <div className="code-block-header">
                      <span>.cursor/mcp.json · Windsurf mcp_config.json</span>
                      <button
                        type="button"
                        className="icon-text-btn"
                        onClick={() => void handleCopySnippet('cursor-json', cursorSnippetText)}
                      >
                        <CopyIcon size={12} /> {copiedId === 'cursor-json' ? 'Copied' : 'Copy JSON'}
                      </button>
                    </div>
                    <pre className="code">
                      <code>{cursorSnippetText}</code>
                    </pre>
                  </div>
                )}

                {snippetTab === 'acp' && (
                  <div className="ide-snippet-box">
                    <div className="code-block-header">
                      <span>grantbound acp (Zed / JetBrains / ACP clients)</span>
                      <button
                        type="button"
                        className="icon-text-btn"
                        onClick={() => void handleCopySnippet('acp-snippet', acpSnippetText)}
                      >
                        <CopyIcon size={12} /> {copiedId === 'acp-snippet' ? 'Copied' : 'Copy Snippet'}
                      </button>
                    </div>
                    <pre className="code">
                      <code>{acpSnippetText}</code>
                    </pre>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
