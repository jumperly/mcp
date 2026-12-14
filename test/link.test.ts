import { createServer as createHttpServer } from 'node:http';
import { type Socket, createServer as createNetServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type EditorLink, INTERRUPTED, NoTabError } from '../src/hub';
import { GONE_TRIES, createEditorLink } from '../src/link';
import {
  type AgentClient,
  OTHER_CODE,
  TEST_CODE,
  TEST_ORIGIN,
  TEST_TOOLS,
  closeAll,
  fakeHub,
  freePort,
  isCloseFrame,
  sleep,
  startTestHub,
  tabOn,
} from './helpers';

/** A signal nobody aborts. */
const never = new AbortController().signal;
const text = (t: string) => [{ type: 'text' as const, text: t }];

const links: EditorLink[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(links.splice(0).map((l) => l.close()));
  for (const c of cleanups.splice(0).reverse()) await c();
  await closeAll();
});

type LinkOptions = Partial<Parameters<typeof createEditorLink>[0]>;

/** A bridge's link on `port` with the test code; `onOpenRequest` and `log` are recorded. */
async function linkOn(port: number, opts: LinkOptions = {}) {
  const onOpenRequest = vi.fn();
  const lines: string[] = [];
  const link = await createEditorLink({
    port,
    code: TEST_CODE,
    origins: [TEST_ORIGIN],
    onOpenRequest,
    log: (line) => lines.push(line),
    ...opts,
  });
  links.push(link);
  return { link, onOpenRequest, lines };
}

/** Answers the next call the tab gets with its `from` argument. */
async function answerNext(tab: AgentClient): Promise<void> {
  const call = await tab.take('call');
  tab.send({ t: 'result', id: call.id, ok: true, content: text(String(call.args.from)) });
}

describe('createEditorLink: the roles', () => {
  it('the first link on a port is the hub, the second its peer', async () => {
    const port = await freePort();
    const a = await linkOn(port);
    const b = await linkOn(port);

    b.link.requestOpen();
    await vi.waitFor(() => expect(a.onOpenRequest).toHaveBeenCalledTimes(1));
    expect(b.onOpenRequest).not.toHaveBeenCalled();
    await expect(b.link.call('get_status', {}, never)).rejects.toBeInstanceOf(NoTabError);

    const tab = await tabOn(port);
    await vi.waitFor(() => expect(b.link.tabConnected()).toBe(true));
    expect(a.link.tabConnected()).toBe(true);
    expect(b.link.tools()).toEqual(TEST_TOOLS);

    const fromB = b.link.call('get_status', { from: 'b' }, never);
    await answerNext(tab);
    expect(await fromB).toEqual({ ok: true, content: text('b') });
    const fromA = a.link.call('get_status', { from: 'a' }, never);
    await answerNext(tab);
    expect(await fromA).toEqual({ ok: true, content: text('a') });
  });

  it('when the hub closes, the peer takes the port and a tab that connects again serves it', async () => {
    const port = await freePort();
    const a = await linkOn(port);
    const b = await linkOn(port);
    const first = await tabOn(port);
    await vi.waitFor(() => expect(b.link.tabConnected()).toBe(true));
    const changes: string[] = [];
    b.link.onChange((what) => changes.push(what));

    await a.link.close();
    await first.closed;
    await vi.waitFor(() => expect(b.link.tabConnected()).toBe(false));
    // The list stays through the swap: the agent's tools do not flicker.
    expect(b.link.tools()).toEqual(TEST_TOOLS);

    const second = await tabOn(port);
    await vi.waitFor(() => expect(b.link.tabConnected()).toBe(true));
    expect(changes).toEqual(['tab', 'tab']);
    const outcome = b.link.call('get_status', { from: 'b' }, never);
    await answerNext(second);
    expect(await outcome).toEqual({ ok: true, content: text('b') });

    // It is the hub now: its own opener serves it.
    b.link.requestOpen();
    expect(b.onOpenRequest).toHaveBeenCalledTimes(1);
    expect(a.onOpenRequest).not.toHaveBeenCalled();
  });

  it('a call in flight when the hub goes away gets the interrupted error, not a hang', async () => {
    const port = await freePort();
    const a = await linkOn(port);
    const b = await linkOn(port);
    const tab = await tabOn(port);
    await vi.waitFor(() => expect(b.link.tabConnected()).toBe(true));
    const fromB = b.link.call('read_serial', { waitMs: 60_000 }, never);
    const fromA = a.link.call('read_serial', { waitMs: 60_000 }, never);
    await tab.take('call');
    await tab.take('call');
    await a.link.close();
    expect(await fromB).toEqual({ ok: false, error: INTERRUPTED });
    expect(await fromA).toEqual({ ok: false, error: INTERRUPTED });
  });

  it('a wait for the tab begun under the old hub ends when the tab reaches the new one', async () => {
    const port = await freePort();
    const a = await linkOn(port);
    const b = await linkOn(port);
    const waiting = b.link.waitForTab(5_000, never);
    await a.link.close();
    await tabOn(port);
    expect(await waiting).toBe(true);
  });

  it('an open request between roles goes to the next role', async () => {
    const port = await freePort();
    const a = await linkOn(port);
    const b = await linkOn(port);
    await tabOn(port);
    await vi.waitFor(() => expect(b.link.tabConnected()).toBe(true));
    // The peer reports the tab gone as its hub goes; right after that it has no role.
    let between: Promise<unknown> | undefined;
    const asked = new Promise<number>((resolve) => {
      b.link.onChange(() => {
        if (!b.link.tabConnected())
          queueMicrotask(() => {
            between = b.link.call('get_status', {}, never).then(
              () => 'served',
              (err: unknown) => err,
            );
            b.link.requestOpen();
            resolve(b.onOpenRequest.mock.calls.length);
          });
      });
    });
    await a.link.close();
    expect(await asked).toBe(0);
    // Without a role a call waits for the tab like one the hub has no tab for.
    expect(await between).toBeInstanceOf(NoTabError);
    await vi.waitFor(() => expect(b.onOpenRequest).toHaveBeenCalledTimes(1));
    expect(a.onOpenRequest).not.toHaveBeenCalled();
  });

  it('an open request the peer could not send while its hub closed goes to the next role', async () => {
    const fake = await fakeHub();
    const b = await linkOn(fake.port, { retry: { minMs: 50, maxMs: 50 } });
    expect(fake.frames.map((f) => f.t)).toContain('auth');
    fake.stopListening();
    // Asked while the peer's socket is closing: the frame cannot go out any more.
    const asked = new Promise<void>((resolve) => {
      fake.raw[0]?.on('data', (chunk: Buffer) => {
        if (!isCloseFrame(chunk)) return;
        b.link.requestOpen();
        resolve();
      });
    });
    fake.sockets[0]?.close(1001, 'the bridge is closing');
    await asked;
    // The peer took the port as the hub: its own opener got the request.
    await vi.waitFor(() => expect(b.onOpenRequest).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(fake.frames.map((f) => f.t)).not.toContain('open');
  });

  it('three links: when the hub closes, one peer takes the port and the other joins it', async () => {
    const port = await freePort();
    const a = await linkOn(port);
    const b = await linkOn(port);
    const c = await linkOn(port);
    await a.link.close();
    const tab = await tabOn(port);
    await vi.waitFor(() => {
      expect(b.link.tabConnected()).toBe(true);
      expect(c.link.tabConnected()).toBe(true);
    });
    for (const [from, link] of [
      ['b', b.link],
      ['c', c.link],
    ] as const) {
      const outcome = link.call('get_status', { from }, never);
      await answerNext(tab);
      expect(await outcome).toEqual({ ok: true, content: text(from) });
    }
    // Both open requests reach the one hub.
    b.link.requestOpen();
    c.link.requestOpen();
    await vi.waitFor(() =>
      expect(b.onOpenRequest.mock.calls.length + c.onOpenRequest.mock.calls.length).toBe(2),
    );
    expect([b.onOpenRequest.mock.calls.length, c.onOpenRequest.mock.calls.length]).toContain(0);
  });
});

describe('createEditorLink: a port another program holds', () => {
  it('a plain TCP server: calls name JUMPERLY_MCP_PORT; the link takes the port once it is free', async () => {
    const port = await freePort();
    const sockets = new Set<Socket>();
    const squatter = createNetServer((s) => sockets.add(s));
    await new Promise<void>((resolve) => squatter.listen(port, '127.0.0.1', resolve));
    const free = async () => {
      for (const s of sockets) s.destroy();
      if (squatter.listening) await new Promise<void>((resolve) => squatter.close(() => resolve()));
    };
    cleanups.push(free);

    const { link, onOpenRequest, lines } = await linkOn(port, {
      timers: { helloMs: 200 },
      retry: { minMs: 200, maxMs: 600, foreignMs: 150 },
    });
    const outcome = await link.call('get_status', {}, never);
    expect(outcome).toEqual({ ok: false, error: expect.stringContaining('JUMPERLY_MCP_PORT') });
    expect(outcome.ok === false && outcome.error).toContain(String(port));
    // The same advice for open_editor, which asks the link why no tab can come.
    expect(link.problem?.()).toBe(outcome.ok === false && outcome.error);
    expect(link.tabConnected()).toBe(false);
    expect(await link.waitForTab(5_000, never)).toBe(false);
    link.requestOpen();
    expect(onOpenRequest).not.toHaveBeenCalled();
    // Tried again every foreignMs, logged once.
    await sleep(700);
    expect(lines.filter((l) => l.includes('JUMPERLY_MCP_PORT'))).toHaveLength(1);

    await free();
    const tab = await tabOn(port);
    await vi.waitFor(() => expect(link.tabConnected()).toBe(true));
    expect(link.problem?.()).toBeNull();
    const served = link.call('get_status', { from: 'link' }, never);
    await answerNext(tab);
    expect(await served).toEqual({ ok: true, content: text('link') });
  });

  it('an HTTP server or a bridge of another code: the same advice', async () => {
    const http = createHttpServer((_req, res) => res.writeHead(404).end());
    const httpPort = await freePort();
    await new Promise<void>((resolve) => http.listen(httpPort, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => http.close(() => resolve())));
    const other = await startTestHub({ code: OTHER_CODE });

    const advice: string[] = [];
    for (const port of [httpPort, other.port]) {
      const { link } = await linkOn(port);
      const outcome = await link.call('get_status', {}, never);
      expect(outcome).toEqual({ ok: false, error: expect.stringContaining('JUMPERLY_MCP_PORT') });
      advice.push(outcome.ok ? '' : outcome.error);
    }
    // A bridge of another code is most likely an older session after --new-code.
    expect(advice[0]).not.toContain('--new-code');
    expect(advice[1]).toMatch(/--new-code.*restart/);
  });

  it('a hub that closes during the handshake is not another program: the link takes the port soon', async () => {
    const fake = await fakeHub({ drop: 'hello' });
    const { link } = await linkOn(fake.port, {
      retry: { minMs: 100, maxMs: 100, foreignMs: 60_000 },
    });
    expect(fake.frames.map((f) => f.t)).toEqual(['hello']);
    expect(link.problem?.()).toBeNull();
    await expect(link.call('get_status', {}, never)).rejects.toBeInstanceOf(NoTabError);
    fake.stopListening();
    await tabOn(fake.port);
    await vi.waitFor(() => expect(link.tabConnected()).toBe(true));
  });

  it(`a program that cuts every handshake short: the advice after ${GONE_TRIES} tries in a row`, async () => {
    const fake = await fakeHub({ drop: 'hello' });
    const { link, lines } = await linkOn(fake.port, {
      retry: { minMs: 10, maxMs: 10, foreignMs: 60_000 },
    });
    await vi.waitFor(() => expect(link.problem?.()).toContain('JUMPERLY_MCP_PORT'));
    expect(fake.frames.filter((f) => f.t === 'hello')).toHaveLength(GONE_TRIES);
    expect(await link.call('get_status', {}, never)).toEqual({
      ok: false,
      error: link.problem?.(),
    });
    expect(lines.filter((l) => l.includes('JUMPERLY_MCP_PORT'))).toHaveLength(1);
  });

  it('arguments it cannot send fail with their own error first', async () => {
    const port = await freePort();
    const squatter = createHttpServer((_req, res) => res.writeHead(404).end());
    await new Promise<void>((resolve) => squatter.listen(port, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => squatter.close(() => resolve())));
    const { link } = await linkOn(port);
    expect(await link.call('get_status', [1], never)).toEqual({
      ok: false,
      error: 'the tool arguments must be an object',
    });
  });
});

describe('createEditorLink: close', () => {
  it('close() frees the port and fails later calls', async () => {
    const port = await freePort();
    const { link } = await linkOn(port);
    await link.close();
    const again = await linkOn(port);
    const tab = await tabOn(port);
    await vi.waitFor(() => expect(again.link.tabConnected()).toBe(true));
    expect(link.tabConnected()).toBe(false);
    expect(await link.call('get_status', {}, never)).toEqual({ ok: false, error: INTERRUPTED });
    tab.close();
  });
});
