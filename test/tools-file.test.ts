import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TOOLS_FILE_TIMEOUT_MS, fetchToolsFile } from '../src/tools-file';
import { TEST_TOOLS } from './helpers';

const servers: Server[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

/** A web app on a free port: `routes` maps a path to its status and body; other paths get 404. */
async function serve(routes: Record<string, { status?: number; body: string }>): Promise<string> {
  const server = createServer((req, res) => {
    const route = routes[req.url ?? ''];
    if (!route) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(route.status ?? 200, { 'content-type': 'application/json' }).end(route.body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('fetchToolsFile', () => {
  it('reads and checks <appUrl>/agent-tools.json', async () => {
    const appUrl = await serve({ '/agent-tools.json': { body: JSON.stringify(TEST_TOOLS) } });
    const log = vi.fn();
    expect(await fetchToolsFile(appUrl, { log })).toEqual(TEST_TOOLS);
    expect(log).not.toHaveBeenCalled();
  });

  it('keeps the path of an app served under one', async () => {
    const appUrl = await serve({ '/app/agent-tools.json': { body: JSON.stringify(TEST_TOOLS) } });
    expect(await fetchToolsFile(`${appUrl}/app`)).toEqual(TEST_TOOLS);
    expect(await fetchToolsFile(`${appUrl}/app/`)).toEqual(TEST_TOOLS);
  });

  it('keeps the fields of a tool definition it does not know', async () => {
    const file = {
      ...TEST_TOOLS,
      tools: [{ ...TEST_TOOLS.tools[0], outputSchema: { type: 'object' } }],
    };
    const appUrl = await serve({ '/agent-tools.json': { body: JSON.stringify(file) } });
    expect((await fetchToolsFile(appUrl))?.tools[0]).toMatchObject({
      outputSchema: { type: 'object' },
    });
  });

  it('gives null for a 404, an error status, a body that is not JSON or not a tools file', async () => {
    const appUrl = await serve({
      '/broken/agent-tools.json': { status: 500, body: JSON.stringify(TEST_TOOLS) },
      '/html/agent-tools.json': { body: '<!doctype html><title>Jumperly</title>' },
      '/shape/agent-tools.json': { body: JSON.stringify({ rev: 1, tools: [] }) },
      '/tool/agent-tools.json': {
        body: JSON.stringify({ ...TEST_TOOLS, tools: [{ name: 'no schema' }] }),
      },
    });
    expect(await fetchToolsFile(appUrl)).toBeNull();
    for (const path of ['/broken', '/html', '/shape', '/tool'])
      expect(await fetchToolsFile(`${appUrl}${path}`), path).toBeNull();
  });

  it('gives null when nothing listens at the address', async () => {
    const appUrl = await serve({});
    const server = servers.pop() as Server;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await fetchToolsFile(appUrl)).toBeNull();
  });

  it('logs one line with the address and the reason of a failure', async () => {
    const appUrl = await serve({
      '/html/agent-tools.json': { body: '<!doctype html><title>Jumperly</title>' },
      '/shape/agent-tools.json': { body: JSON.stringify({ rev: 1, tools: [] }) },
    });
    const reasons: Record<string, RegExp> = {
      '': /HTTP 404/,
      '/html': /not JSON/,
      '/shape': /not a tools file.*instructions/,
    };
    for (const [path, reason] of Object.entries(reasons)) {
      const log = vi.fn();
      expect(await fetchToolsFile(`${appUrl}${path}`, { log }), path).toBeNull();
      expect(log, path).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]?.[0], path).toContain(`${appUrl}${path}/agent-tools.json`);
      expect(log.mock.calls[0]?.[0], path).toMatch(reason);
    }

    // A connection refused names the address it tried.
    const gone = await serve({});
    const server = servers.pop() as Server;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const log = vi.fn();
    expect(await fetchToolsFile(gone, { log })).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain(`ECONNREFUSED ${new URL(gone).host}`);
  });

  it('logs a time-out once, not the aborted request after it', async () => {
    const server = createServer(() => {
      // Never answers.
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const appUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const log = vi.fn();
    expect(await fetchToolsFile(appUrl, { timeoutMs: 200, log })).toBeNull();
    await new Promise((r) => setTimeout(r, 100));
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toMatch(/no answer within 200 ms/);
  });

  it('gives null when the app does not answer within the time limit', async () => {
    const server = createServer(() => {
      // Never answers.
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const appUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const started = Date.now();
    expect(await fetchToolsFile(appUrl, { timeoutMs: 200 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('waits 5 s by default and aborts the request then', async () => {
    expect(TOOLS_FILE_TIMEOUT_MS).toBe(5_000);
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    });
    let result: unknown = 'pending';
    void fetchToolsFile('https://app.example', { fetch: fetch as typeof globalThis.fetch }).then(
      (r) => {
        result = r;
      },
    );
    expect(fetch).toHaveBeenCalledWith('https://app.example/agent-tools.json', expect.anything());
    await vi.advanceTimersByTimeAsync(4_999);
    expect(result).toBe('pending');
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBeNull();
    expect(signal?.aborted).toBe(true);
  });
});
