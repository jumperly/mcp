import { join, sep } from 'node:path';
import { AGENT_DEFAULT_PORT } from './protocol/agent-protocol';

export interface BridgeConfig {
  /** The hub's port on 127.0.0.1. */
  port: number;
  /** The editor's address, without a trailing slash: the pairing link and the tools file. */
  appUrl: string;
  /** The `Origin` values a tab may connect from. */
  origins: string[];
  /** The file that keeps the pairing code. */
  codeFile: string;
  /** Do not open the browser: only hand out the pairing link. */
  noOpen: boolean;
}

export const DEFAULT_APP_URL = 'https://app.jumperly.dev';

/** The dev servers of the web app: `vite` (:5173, :5174 when :5173 is taken) and its preview. */
const DEV_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
];

/** Ports a pairing link can carry (`parseAgentHash`): no privileged ones. */
const PORT_MIN = 1024;
const PORT_MAX = 65535;

/**
 * The configuration from the environment (`JUMPERLY_*`); an empty variable counts as unset.
 * `home` is the user's home directory, where the code file lives by default. `warn` hears of a
 * value that is used other than as written.
 */
export function readConfig(
  env: NodeJS.ProcessEnv,
  home: string,
  warn: (line: string) => void = () => {},
): BridgeConfig {
  const value = (name: string): string | undefined => env[name]?.trim() || undefined;

  const portText = value('JUMPERLY_MCP_PORT');
  let port = AGENT_DEFAULT_PORT;
  if (portText !== undefined) {
    port = /^[0-9]+$/.test(portText) ? Number(portText) : Number.NaN;
    if (!(port >= PORT_MIN && port <= PORT_MAX))
      throw new Error(
        `JUMPERLY_MCP_PORT must be a port ${PORT_MIN}..${PORT_MAX}, got "${portText}"`,
      );
  }

  const app = pageUrl('JUMPERLY_APP_URL', value('JUMPERLY_APP_URL') ?? DEFAULT_APP_URL);
  const appUrl = app.href.replace(/\/+$/, '');

  const listed = (value('JUMPERLY_MCP_ORIGINS') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => pageUrl('JUMPERLY_MCP_ORIGINS', s).origin);
  // Separators only would refuse every tab, and the bridge would wait for one in silence.
  if (!listed.length && value('JUMPERLY_MCP_ORIGINS') !== undefined)
    warn('JUMPERLY_MCP_ORIGINS lists no origin: the default origins apply');
  const origins = listed.length ? listed : [...new Set([app.origin, ...DEV_ORIGINS])];

  const noOpenText = value('JUMPERLY_MCP_NO_OPEN');
  let noOpen = false;
  if (noOpenText !== undefined) {
    if (/^(1|true|yes|on)$/i.test(noOpenText)) noOpen = true;
    else if (!/^(0|false|no|off)$/i.test(noOpenText))
      throw new Error(`JUMPERLY_MCP_NO_OPEN must be 1 or 0, got "${noOpenText}"`);
  }

  return {
    port,
    appUrl,
    origins,
    codeFile: withHome(value('JUMPERLY_MCP_FILE'), home) ?? join(home, '.jumperly', 'mcp.json'),
    noOpen,
  };
}

/**
 * A leading `~` (`~/...`, or `~\...` on Windows) stands for the home directory: a shell expands
 * it, the JSON configuration of an MCP client does not. `~user` stays as written.
 */
function withHome(path: string | undefined, home: string): string | undefined {
  if (path === undefined) return undefined;
  const fromHome = path === '~' || path.startsWith('~/') || path.startsWith(`~${sep}`);
  return fromHome ? join(home, path.slice(1)) : path;
}

/** An http(s) address without credentials, query or fragment (the pairing link adds its own). */
function pageUrl(name: string, text: string): URL {
  let url: URL | undefined;
  try {
    url = new URL(text);
  } catch {
    url = undefined;
  }
  if (
    !url ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    text.includes('#') ||
    text.includes('?')
  )
    throw new Error(
      `${name} must be an http(s) address without a query or fragment, got "${text}"`,
    );
  return url;
}
