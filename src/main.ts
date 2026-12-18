import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import packageJson from '../package.json' with { type: 'json' };
import { type BridgeConfig, readConfig } from './config';
import { createEditorLink } from './link';
import { createMcpServer } from './mcp';
import { openInBrowser, sweepPages } from './open';
import { createBrowserOpener, createTabOpener } from './opener';
import { loadOrCreateCode } from './pairing';
import { formatAgentLink } from './protocol/agent-protocol';
import { fetchToolsFile } from './tools-file';

/** The npm bundle's version: scripts/build-npm.mjs defines it from npm/package.json. */
declare const JUMPERLY_MCP_VERSION: string | undefined;

/** The npm package's version in the bundle, apps/mcp/package.json's when run from the sources. */
export const VERSION: string =
  typeof JUMPERLY_MCP_VERSION === 'string' ? JUMPERLY_MCP_VERSION : packageJson.version;

const USAGE = `Usage: jumperly-mcp [--version | --help | --new-code | --link]

The Jumperly MCP server: lets an AI agent build circuits, write code and run the simulation in
the Jumperly editor open in a browser tab. It speaks MCP over stdin and stdout; add it to the
agent's MCP servers as the command "npx -y @jumperly/mcp".

Options:
  --version   print the version and exit
  --help      print this help and exit
  --new-code  replace the pairing code and exit (editor tabs paired before must pair again)
  --link      print the pairing link and exit

Environment:
  JUMPERLY_MCP_PORT     the port on 127.0.0.1 (default 3010)
  JUMPERLY_APP_URL      the editor's address (default https://app.jumperly.dev)
  JUMPERLY_MCP_ORIGINS  page origins allowed to connect, comma separated
                        (default: the editor's and the local dev servers')
  JUMPERLY_MCP_FILE     the pairing code file (default ~/.jumperly/mcp.json)
  JUMPERLY_MCP_NO_OPEN  1: never open the browser, only report the pairing link`;

const FLAGS = ['--version', '--help', '--new-code', '--link'];

export interface MainIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The `jumperly-mcp` command; resolves with the exit code. stdout carries MCP only: the flags,
 * errors and the log go to stderr. Without a flag it serves MCP until the agent closes stdin.
 */
export async function main(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: Partial<MainIo> = {},
): Promise<number> {
  const streams: MainIo = {
    stdin: io.stdin ?? process.stdin,
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
  };
  const say = (text: string) => {
    streams.stderr.write(`${text}\n`);
  };
  const fail = (text: string) => say(`jumperly-mcp: ${text}`);

  const flag = argv[0];
  if (argv.length > 1 || (flag !== undefined && !FLAGS.includes(flag))) {
    fail(`unknown arguments: ${argv.join(' ')} (see --help)`);
    return 2;
  }
  if (flag === '--version') {
    say(`jumperly-mcp ${VERSION}`);
    return 0;
  }
  if (flag === '--help') {
    say(USAGE);
    return 0;
  }

  let config: BridgeConfig;
  let code: string;
  try {
    config = readConfig(env, homedir(), fail);
    code = loadOrCreateCode(config.codeFile, { renew: flag === '--new-code' });
  } catch (err) {
    fail(message(err));
    return 1;
  }
  const link = formatAgentLink(config.appUrl, code, config.port);
  if (flag === '--new-code') {
    say(`A new pairing code is saved in ${config.codeFile}. Editor tabs paired before must pair`);
    say(`again: open this link and allow the agent.\n${link}`);
    return 0;
  }
  if (flag === '--link') {
    say(`Open this link in the browser and allow the agent:\n${link}`);
    return 0;
  }
  return serve(config, code, link, streams);
}

/**
 * The link to the editor on the port (the hub, or a peer of the hub another agent session's bridge
 * runs), MCP on stdio; resolves 0 once the agent closes its side. A port another program holds is
 * no exit: the calls tell the agent to set `JUMPERLY_MCP_PORT`.
 */
async function serve(
  config: BridgeConfig,
  code: string,
  link: string,
  io: MainIo,
): Promise<number> {
  const log = (line: string) => {
    io.stderr.write(`jumperly-mcp: ${line}\n`);
  };
  // A bridge that was killed (a signal) leaves its launch page behind: see `openInBrowser`.
  if (process.platform !== 'win32') sweepPages(homedir());
  const onOpenRequest = config.noOpen
    ? () => {}
    : createBrowserOpener({
        url: link,
        open: (url) => openInBrowser(url, { dir: homedir(), log }),
        now: Date.now,
      });

  const editor = await createEditorLink({
    port: config.port,
    code,
    origins: config.origins,
    onOpenRequest,
    log,
  });
  const server = createMcpServer({
    link: editor,
    opener: createTabOpener({ link: editor, url: link, noOpen: config.noOpen }),
    fetchTools: () => fetchToolsFile(config.appUrl, { log }),
    home: homedir(),
    version: VERSION,
    log,
  });
  try {
    await server.connect(new StdioServerTransport(io.stdin, io.stdout));
    await server.closed;
  } finally {
    await server.close();
    await editor.close();
  }
  return 0;
}

/** Whether this module is the script Node was started with (`tsx src/main.ts`). */
function isEntry(): boolean {
  const entry = process.argv[1];
  // The npm bundle is CommonJS, without `import.meta.url`: src/bin.ts starts the command there.
  if (!entry || !import.meta.url) return false;
  try {
    return realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/** Runs the command in this process with its arguments and environment, then exits with its code. */
export function runMain(): void {
  main(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
      // Pending writes drain first; a handle left open does not keep the process alive.
      setTimeout(() => process.exit(code), 2_000).unref();
    },
    (err: unknown) => {
      process.stderr.write(
        `jumperly-mcp: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
      );
      process.exit(1);
    },
  );
}

if (isEntry()) runMain();
