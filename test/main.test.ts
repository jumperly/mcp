import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type Server as HttpServer, createServer as createHttpServer } from 'node:http';
import { type Server, createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import packageJson from '../package.json' with { type: 'json' };
import { main } from '../src/main';
import { formatAgentLink } from '../src/protocol/agent-protocol';
import { OTHER_CODE, TEST_CODE, TEST_TOOLS, freePort } from './helpers';

let dir: string;
let codeFile: string;
const servers: Array<Server | HttpServer> = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jumperly-mcp-main-'));
  codeFile = join(dir, 'mcp.json');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
  rmSync(dir, { recursive: true, force: true });
});

/** Fake standard streams: what the process writes to stdout and stderr, as text. */
function streams() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out = { stdout: '', stderr: '' };
  stdout.setEncoding('utf8').on('data', (s: string) => {
    out.stdout += s;
  });
  stderr.setEncoding('utf8').on('data', (s: string) => {
    out.stderr += s;
  });
  return { io: { stdin, stdout, stderr }, out };
}

/** Runs `main` with fake streams and checks the real stdout stays untouched. */
async function run(argv: string[], env: NodeJS.ProcessEnv) {
  const write = vi.spyOn(process.stdout, 'write');
  const { io, out } = streams();
  const code = await main(argv, { JUMPERLY_MCP_FILE: codeFile, ...env }, io);
  expect(write).not.toHaveBeenCalled();
  return { code, ...out };
}

const savedCode = () => (JSON.parse(readFileSync(codeFile, 'utf8')) as { code: string }).code;

describe('main: the flags write to stderr only and exit with 0', () => {
  it('--version', async () => {
    const r = await run(['--version'], {});
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(r.stderr).toBe(`jumperly-mcp ${packageJson.version}\n`);
  });

  it('--help', async () => {
    const r = await run(['--help'], {});
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(r.stderr).toContain('Usage: jumperly-mcp');
    for (const s of [
      '--version',
      '--new-code',
      '--link',
      'JUMPERLY_MCP_PORT',
      'JUMPERLY_APP_URL',
      'JUMPERLY_MCP_ORIGINS',
      'JUMPERLY_MCP_FILE',
      'JUMPERLY_MCP_NO_OPEN',
    ])
      expect(r.stderr, s).toContain(s);
  });

  it('--help and --version work with a broken configuration', async () => {
    expect((await run(['--help'], { JUMPERLY_MCP_PORT: 'x' })).code).toBe(0);
    expect((await run(['--version'], { JUMPERLY_MCP_PORT: 'x' })).code).toBe(0);
  });

  it('--link prints the pairing link of the saved code', async () => {
    writeFileSync(codeFile, JSON.stringify({ code: TEST_CODE }));
    const r = await run(['--link'], { JUMPERLY_APP_URL: 'http://localhost:5173' });
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(r.stderr).toContain(`${formatAgentLink('http://localhost:5173', TEST_CODE)}\n`);
    expect(savedCode()).toBe(TEST_CODE);
  });

  it('--link creates the code on the first run and names a port that is not the default', async () => {
    const r = await run(['--link'], { JUMPERLY_MCP_PORT: '3110' });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(formatAgentLink('https://app.jumperly.dev', savedCode(), 3110));
    expect(r.stderr).toContain('@3110');
  });

  it('--new-code replaces the code and prints the new link', async () => {
    writeFileSync(codeFile, JSON.stringify({ code: OTHER_CODE }));
    const r = await run(['--new-code'], {});
    expect(r).toMatchObject({ code: 0, stdout: '' });
    const code = savedCode();
    expect(code).not.toBe(OTHER_CODE);
    expect(r.stderr).toContain(formatAgentLink('https://app.jumperly.dev', code));
  });
});

describe('main: errors', () => {
  it('an unknown argument: usage error 2', async () => {
    const r = await run(['--port', '3110'], {});
    expect(r).toMatchObject({ code: 2, stdout: '' });
    expect(r.stderr).toContain('--port');
    expect(r.stderr).toContain('--help');
  });

  it('a configuration value used other than as written: one line on stderr', async () => {
    const r = await run(['--link'], { JUMPERLY_MCP_ORIGINS: ' , ' });
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(r.stderr.match(/JUMPERLY_MCP_ORIGINS/g)).toHaveLength(1);
    expect(r.stderr).toContain('jumperly-mcp: JUMPERLY_MCP_ORIGINS lists no origin');
  });

  it('a broken configuration: the reason and 1', async () => {
    const r = await run(['--link'], { JUMPERLY_MCP_PORT: '80' });
    expect(r).toMatchObject({ code: 1, stdout: '' });
    expect(r.stderr).toContain('JUMPERLY_MCP_PORT');
  });
});

/** `main` serving MCP on fake streams: send JSON-RPC lines, read the replies on stdout. */
function serving(env: NodeJS.ProcessEnv) {
  const write = vi.spyOn(process.stdout, 'write');
  const { io, out } = streams();
  const exit = main([], { JUMPERLY_MCP_FILE: codeFile, JUMPERLY_MCP_NO_OPEN: '1', ...env }, io);
  const replies = async (n: number) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const lines = out.stdout.split('\n').filter(Boolean);
      if (lines.length >= n) return lines.map((l) => JSON.parse(l));
      if (Date.now() > deadline) throw new Error(`no ${n} replies: ${out.stdout}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const send = (msg: object) => io.stdin.write(`${JSON.stringify(msg)}\n`);
  const initialize = () =>
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test-agent', version: '1.0.0' },
      },
    });
  return { write, io, out, exit, replies, send, initialize };
}

describe('main: serving', () => {
  it('speaks MCP on stdin and stdout until stdin ends, then frees the port and exits 0', async () => {
    const app = createHttpServer((req, res) => {
      if (req.url === '/agent-tools.json')
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(TEST_TOOLS));
      else res.writeHead(404).end();
    });
    servers.push(app);
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    const appUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    const port = await freePort();

    const { write, io, exit, replies, send, initialize } = serving({
      JUMPERLY_MCP_PORT: String(port),
      JUMPERLY_APP_URL: appUrl,
    });

    initialize();
    const [init] = await replies(1);
    expect(init).toMatchObject({
      id: 1,
      result: {
        serverInfo: { name: 'jumperly', version: packageJson.version },
        instructions: TEST_TOOLS.instructions,
        capabilities: { tools: { listChanged: true } },
      },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const [, list] = await replies(2);
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([
      'get_status',
      'open_editor',
    ]);

    // The hub listens on the port meanwhile.
    const probe = createServer();
    await expect(
      new Promise((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(port, '127.0.0.1', () => resolve(undefined));
      }),
    ).rejects.toMatchObject({ code: 'EADDRINUSE' });

    io.stdin.end();
    expect(await exit).toBe(0);
    expect(write).not.toHaveBeenCalled();
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve()));
    });
  });

  it('a port another program holds: MCP still serves, calls and stderr name JUMPERLY_MCP_PORT', async () => {
    const squatter = createHttpServer((_req, res) => res.writeHead(404).end());
    servers.push(squatter);
    await new Promise<void>((resolve) => squatter.listen(0, '127.0.0.1', resolve));
    const { port } = squatter.address() as AddressInfo;

    const { write, io, out, exit, replies, send, initialize } = serving({
      JUMPERLY_MCP_PORT: String(port),
      JUMPERLY_APP_URL: 'http://127.0.0.1:9',
    });
    initialize();
    await replies(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_status', arguments: {} },
    });
    const [, call] = await replies(2);
    expect(call.result.isError).toBe(true);
    expect(call.result.content[0].text).toContain('JUMPERLY_MCP_PORT');
    expect(call.result.content[0].text).toContain(String(port));
    expect(out.stderr).toContain('JUMPERLY_MCP_PORT');
    expect(out.stderr).toContain(String(port));
    // No tool list at the app's address either: one line says why.
    expect(
      out.stderr.match(/the tool list http:\/\/127\.0\.0\.1:9\/agent-tools\.json could not/g),
    ).toHaveLength(1);

    // open_editor (the one tool when the list could not be loaded) gives the same advice, and
    // not the pairing link: that would lead the tab to the other program.
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'open_editor', arguments: {} },
    });
    const [, , open] = await replies(3);
    expect(open.result.isError).toBe(true);
    expect(open.result.content).toEqual([
      { type: 'text', text: expect.stringContaining('JUMPERLY_MCP_PORT') },
    ]);
    expect(open.result.content[0].text).toContain(String(port));
    expect(open.result.content[0].text).not.toContain('#agent=');

    io.stdin.end();
    expect(await exit).toBe(0);
    expect(write).not.toHaveBeenCalled();
  });
});
