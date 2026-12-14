import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { type AddressInfo, type Socket, createServer as createNetServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { CANCELLED, INTERRUPTED, NoTabError, TAB_CLOSED } from '../src/hub';
import { ForeignHubError, HubGoneError, type PeerLink, connectPeer } from '../src/peer';
import { hubProofInput } from '../src/protocol/agent-protocol';
import {
  OTHER_CODE,
  TEST_CODE,
  TEST_TOOLS,
  closeAll,
  fakeHub,
  fakeTab,
  freePort,
  hmac,
  isCloseFrame,
  sleep,
  startTestHub,
} from './helpers';

/** A signal nobody aborts. */
const never = new AbortController().signal;
const text = (t: string) => [{ type: 'text' as const, text: t }];

const peers: PeerLink[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(peers.splice(0).map((p) => p.close()));
  for (const c of cleanups.splice(0).reverse()) await c();
  await closeAll();
});

/** A peer with the test code on `port`, closed after the test. */
async function peerOn(port: number, timers?: Parameters<typeof connectPeer>[0]['timers']) {
  const peer = await connectPeer({ port, code: TEST_CODE, ...(timers ? { timers } : {}) });
  peers.push(peer);
  return peer;
}

describe('connectPeer: the handshake', () => {
  it('a peer with the right code gets the tools and the tab state, and their changes', async () => {
    const hub = await startTestHub();
    const early = await peerOn(hub.port);
    expect(early.tabConnected()).toBe(false);
    expect(early.tools()).toBeNull();
    const changes: string[] = [];
    early.onChange((what) => changes.push(what));

    const tab = await fakeTab(hub);
    await vi.waitFor(() => expect(early.tabConnected()).toBe(true));
    expect(early.tools()).toEqual(TEST_TOOLS);
    expect(changes).toEqual(['tools', 'tab']);

    // One that joins later knows both as soon as it resolves.
    const late = await peerOn(hub.port);
    expect(late.tabConnected()).toBe(true);
    expect(late.tools()).toEqual(TEST_TOOLS);

    tab.close();
    await vi.waitFor(() => expect(late.tabConnected()).toBe(false));
    expect(late.tools()).toEqual(TEST_TOOLS);
  });

  it('a hub that signs with another code: ForeignHubError, and the peer sends no proof', async () => {
    const fake = await fakeHub({
      sign: (port, nonce) => hmac(OTHER_CODE, hubProofInput(port, nonce)),
    });
    await expect(connectPeer({ port: fake.port, code: TEST_CODE })).rejects.toBeInstanceOf(
      ForeignHubError,
    );
    await Promise.all(fake.closed);
    expect(fake.frames.map((f) => f.t)).toEqual(['hello']);
    expect(fake.frames[0]).toMatchObject({ v: 1, role: 'peer' });
  });

  it('a proof the hub made for another port: ForeignHubError (checked with the dialed port)', async () => {
    const fake = await fakeHub({
      sign: (port, nonce) => hmac(TEST_CODE, hubProofInput(port + 1, nonce)),
    });
    await expect(connectPeer({ port: fake.port, code: TEST_CODE })).rejects.toBeInstanceOf(
      ForeignHubError,
    );
    expect(fake.frames.map((f) => f.t)).toEqual(['hello']);
  });

  it('a real hub of another code: ForeignHubError before its own check', async () => {
    const lines: string[] = [];
    const hub = await startTestHub({ code: OTHER_CODE, log: (l) => lines.push(l) });
    await expect(connectPeer({ port: hub.port, code: TEST_CODE })).rejects.toBeInstanceOf(
      ForeignHubError,
    );
    await sleep(50);
    expect(lines.filter((l) => l.includes('refused'))).toEqual([]);
  });

  it('a hub that closes with 1001 during the handshake: HubGoneError (a bridge that exits)', async () => {
    const fake = await fakeHub({ drop: 'hello' });
    await expect(connectPeer({ port: fake.port, code: TEST_CODE })).rejects.toBeInstanceOf(
      HubGoneError,
    );
  });

  it('a connection reset before the upgrade: HubGoneError', async () => {
    const fake = await fakeHub({ drop: 'upgrade' });
    await expect(connectPeer({ port: fake.port, code: TEST_CODE })).rejects.toBeInstanceOf(
      HubGoneError,
    );
  });

  it('nobody on the port: rejects with ECONNREFUSED', async () => {
    const port = await freePort();
    await expect(connectPeer({ port, code: TEST_CODE })).rejects.toMatchObject({
      code: 'ECONNREFUSED',
    });
  });

  it('a program that is not a WebSocket hub: rejects, not ForeignHubError', async () => {
    const http = createHttpServer((_req, res) => res.writeHead(404).end());
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => http.close(() => resolve())));
    const err = await connectPeer({
      port: (http.address() as AddressInfo).port,
      code: TEST_CODE,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ForeignHubError);

    // A plain TCP server that never answers: given up after helloMs.
    const sockets = new Set<Socket>();
    const tcp = createNetServer((s) => sockets.add(s));
    await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => tcp.close(() => resolve()));
    });
    const started = Date.now();
    const silent = await connectPeer({
      port: (tcp.address() as AddressInfo).port,
      code: TEST_CODE,
      timers: { helloMs: 200 },
    }).catch((e: unknown) => e);
    expect(silent).toBeInstanceOf(Error);
    expect(silent).not.toBeInstanceOf(ForeignHubError);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('connectPeer: calls', () => {
  it('a call reaches the tab under a hub id and its result comes back', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    const peer = await peerOn(hub.port);
    const outcome = peer.call('get_status', { verbose: true }, never);
    const call = await tab.take('call');
    expect(call).toEqual({
      t: 'call',
      id: expect.stringMatching(/^h/),
      tool: 'get_status',
      args: { verbose: true },
    });
    const image = { type: 'image' as const, mimeType: 'image/png', data: 'iVBORw==' };
    tab.send({ t: 'result', id: call.id, ok: true, content: [...text('running'), image] });
    expect(await outcome).toEqual({ ok: true, content: [...text('running'), image] });

    const failing = peer.call('update_part', { id: 'led9' }, never);
    const second = await tab.take('call');
    tab.send({ t: 'result', id: second.id, ok: false, error: 'unknown part "led9"' });
    expect(await failing).toEqual({ ok: false, error: 'unknown part "led9"' });
  });

  it('the hub and two peers send 20 calls each, interleaved: each gets its own answers', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    const one = await peerOn(hub.port);
    const two = await peerOn(hub.port);
    const outcomes: Array<Promise<unknown>> = [];
    const expected: unknown[] = [];
    for (let n = 0; n < 20; n++)
      for (const [from, link] of [
        ['hub', hub],
        ['one', one],
        ['two', two],
      ] as const) {
        outcomes.push(link.call('echo', { from, n }, never));
        expected.push({ ok: true, content: text(`${from} ${n}`) });
      }
    const calls = [];
    for (let i = 0; i < 60; i++) calls.push(await tab.take('call'));
    expect(new Set(calls.map((c) => c.id)).size).toBe(60);
    // Answered out of order: every seventh, round the list.
    for (let i = 0; i < 60; i++) {
      const c = calls[(i * 7) % 60];
      if (!c) throw new Error('missing call');
      tab.send({ t: 'result', id: c.id, ok: true, content: text(`${c.args.from} ${c.args.n}`) });
    }
    expect(await Promise.all(outcomes)).toEqual(expected);
  });

  it('without a tab a call rejects NoTabError; arguments it cannot send fail at once', async () => {
    const hub = await startTestHub();
    const peer = await peerOn(hub.port);
    await expect(peer.call('get_status', {}, never)).rejects.toBeInstanceOf(NoTabError);
    expect(await peer.call('', {}, never)).toEqual({
      ok: false,
      error: expect.stringMatching(/tool name/),
    });
    expect(await peer.call('get_status', [1, 2], never)).toEqual({
      ok: false,
      error: 'the tool arguments must be an object',
    });
  });

  it('the tab closing mid-call: the hub text comes back as an error', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    const peer = await peerOn(hub.port);
    const outcome = peer.call('read_serial', {}, never);
    await tab.take('call');
    tab.close();
    expect(await outcome).toEqual({ ok: false, error: TAB_CLOSED });
  });

  it('an aborted signal: cancelled at once, and the tab gets cancel', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    const peer = await peerOn(hub.port);
    const abort = new AbortController();
    const outcome = peer.call('read_serial', {}, abort.signal);
    const call = await tab.take('call');
    abort.abort();
    expect(await outcome).toEqual({ ok: false, error: CANCELLED });
    expect(await tab.take('cancel')).toEqual({ t: 'cancel', id: call.id });
    const aborted = new AbortController();
    aborted.abort();
    expect(await peer.call('get_status', {}, aborted.signal)).toEqual({
      ok: false,
      error: CANCELLED,
    });
  });

  it('requestOpen asks the onOpenRequest of the hub', async () => {
    const onOpenRequest = vi.fn();
    const hub = await startTestHub({ onOpenRequest });
    const peer = await peerOn(hub.port);
    expect(peer.requestOpen()).toBe(true);
    await vi.waitFor(() => expect(onOpenRequest).toHaveBeenCalledTimes(1));
  });

  it('requestOpen says false once the hub closes the socket, before the link ends', async () => {
    const fake = await fakeHub();
    const peer = await peerOn(fake.port);
    const closed = vi.fn();
    peer.onClose(closed);
    const socket = fake.sockets[0] as WebSocket;
    // The peer answers the hub's close frame with its own: from then on its socket is closing.
    const inWindow = new Promise<{ sent: boolean; ended: boolean }>((resolve) => {
      fake.raw[0]?.on('data', (chunk: Buffer) => {
        if (isCloseFrame(chunk))
          resolve({ sent: peer.requestOpen(), ended: closed.mock.calls.length > 0 });
      });
    });
    socket.close(1001, 'the bridge is closing');
    expect(await inWindow).toEqual({ sent: false, ended: false });
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    expect(peer.requestOpen()).toBe(false);
    expect(fake.frames.map((f) => f.t)).not.toContain('open');
  });

  it('waitForTab: true when the tab comes, false after the wait or an abort', async () => {
    const hub = await startTestHub();
    const peer = await peerOn(hub.port);
    expect(await peer.waitForTab(30, never)).toBe(false);
    const abort = new AbortController();
    const aborted = peer.waitForTab(5_000, abort.signal);
    abort.abort();
    expect(await aborted).toBe(false);
    const waiting = peer.waitForTab(5_000, never);
    await fakeTab(hub);
    expect(await waiting).toBe(true);
    expect(await peer.waitForTab(5_000, never)).toBe(true);
  });
});

describe('connectPeer: the end of the link', () => {
  it('the hub closing: calls in flight get the interrupted error, then onClose', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    const peer = await peerOn(hub.port);
    const closed = vi.fn();
    peer.onClose(closed);
    const outcome = peer.call('read_serial', {}, never);
    await tab.take('call');
    await hub.close();
    expect(await outcome).toEqual({ ok: false, error: INTERRUPTED });
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    expect(peer.tabConnected()).toBe(false);
    expect(await peer.call('get_status', {}, never)).toEqual({ ok: false, error: INTERRUPTED });
  });

  it('a connection that breaks: calls in flight get the interrupted error, not a hang', async () => {
    const fake = await fakeHub();
    const peer = await peerOn(fake.port);
    expect(peer.tabConnected()).toBe(true);
    const closed = vi.fn();
    peer.onClose(closed);
    const outcome = peer.call('read_serial', { waitMs: 60_000 }, never);
    await vi.waitFor(() => expect(fake.frames.map((f) => f.t)).toContain('call'));
    fake.sockets[0]?.terminate();
    expect(await outcome).toEqual({ ok: false, error: INTERRUPTED });
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    // A listener added after the end still runs, once.
    const late = vi.fn();
    peer.onClose(late);
    await vi.waitFor(() => expect(late).toHaveBeenCalledTimes(1));
  });

  it('pings the hub; a hub silent for longer than silenceMs is dropped', async () => {
    const fake = await fakeHub();
    const peer = await peerOn(fake.port, { pingMs: 40, silenceMs: 200 });
    const closed = vi.fn();
    peer.onClose(closed);
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    expect(fake.frames.filter((f) => f.t === 'ping').length).toBeGreaterThan(0);
  });

  it('answers the hub ping, so a hub that drops silent clients keeps it', async () => {
    const hub = await startTestHub({ timers: { pingMs: 40, silenceMs: 150 } });
    const peer = await peerOn(hub.port, { pingMs: 10_000, silenceMs: 10_000 });
    const closed = vi.fn();
    peer.onClose(closed);
    await sleep(500);
    expect(closed).not.toHaveBeenCalled();
  });

  it('a frame outside the protocol closes the link with 1008', async () => {
    const fake = await fakeHub();
    const peer = await peerOn(fake.port);
    const closed = vi.fn();
    peer.onClose(closed);
    const socket = fake.sockets[0] as WebSocket;
    const ended = once(socket, 'close');
    socket.send(JSON.stringify({ t: 'tab', connected: true, extra: 1 }));
    const [code] = await ended;
    expect(code).toBe(1008);
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
  });

  it('close(): calls in flight get the interrupted error, the hub cancels them at the tab', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    const peer = await peerOn(hub.port);
    const outcome = peer.call('read_serial', {}, never);
    const call = await tab.take('call');
    await peer.close();
    expect(await outcome).toEqual({ ok: false, error: INTERRUPTED });
    expect(await tab.take('cancel')).toEqual({ t: 'cancel', id: call.id });
  });
});
