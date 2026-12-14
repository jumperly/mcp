import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INTERRUPTED, NoTabError, TAB_CLOSED, startHub } from '../src/hub';
import { proofMatches } from '../src/proof';
import {
  AGENT_FRAME_MAX,
  AGENT_PATH,
  AGENT_SUBPROTOCOL,
  type AgentToolsFile,
  hubProofInput,
} from '../src/protocol/agent-protocol';
import {
  AgentClient,
  OTHER_CODE,
  TEST_CODE,
  TEST_ORIGIN,
  TEST_TOOLS,
  closeAll,
  fakePeer,
  fakeTab,
  hmac,
  hubProofValid,
  sleep,
  startTestHub,
} from './helpers';

afterEach(closeAll);

/** A signal nobody aborts. */
const never = new AbortController().signal;
const text = (t: string) => [{ type: 'text' as const, text: t }];
const nonce = () => randomBytes(16).toString('base64url');
const hello = (role: 'tab' | 'peer') => ({ t: 'hello', v: 1, role, nonce: nonce() });

describe('the upgrade', () => {
  it('an Origin outside the list gets 403', async () => {
    const hub = await startTestHub();
    for (const origin of ['https://evil.example', 'http://localhost:5174', 'null'])
      await expect(AgentClient.open(hub.port, { origin }), origin).rejects.toMatchObject({
        status: 403,
      });
  });

  it('a Host other than 127.0.0.1 or localhost with the port gets 403', async () => {
    const hub = await startTestHub();
    for (const host of [
      'evil.example',
      `evil.example:${hub.port}`,
      '127.0.0.1',
      `127.0.0.1:${hub.port === 65535 ? 1024 : hub.port + 1}`,
    ])
      await expect(
        AgentClient.open(hub.port, { origin: TEST_ORIGIN, host }),
        host,
      ).rejects.toMatchObject({ status: 403 });
    const viaLocalhost = await AgentClient.open(hub.port, {
      origin: TEST_ORIGIN,
      host: `localhost:${hub.port}`,
    });
    expect(viaLocalhost.ws.protocol).toBe(AGENT_SUBPROTOCOL);
  });

  it('an upgrade without the subprotocol gets 400', async () => {
    const hub = await startTestHub();
    for (const protocols of [[], ['jumperly-agent.2']])
      await expect(
        AgentClient.open(hub.port, { origin: TEST_ORIGIN, protocols }),
      ).rejects.toMatchObject({ status: 400 });
  });

  it('an upgrade on another path gets 404', async () => {
    const hub = await startTestHub();
    await expect(
      AgentClient.open(hub.port, { origin: TEST_ORIGIN, path: '/agent/v2' }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('the handshake', () => {
  it('a tab with the right code gets ready', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    expect(tab.hubProven).toBe(true);
    expect(tab.reply).toEqual({ t: 'ready' });
    expect(hub.tabConnected()).toBe(true);
  });

  it('the challenge proof is HMAC(code, "hub:<the hub port>:<client nonce>")', async () => {
    const hub = await startTestHub();
    const c = await AgentClient.open(hub.port, { origin: TEST_ORIGIN });
    const n = nonce();
    c.send({ t: 'hello', v: 1, role: 'tab', nonce: n });
    const challenge = await c.take('challenge');
    expect(challenge.proof).toBe(hmac(TEST_CODE, `hub:${hub.port}:${n}`));
  });

  it('a challenge the hub made for its own port does not pass for another port', async () => {
    // A program on port A forwards its victim's nonce to the real hub on port B and hands the
    // victim the answer as its own challenge; the victim checks it with A, the port it dialed.
    const real = await startTestHub();
    const dialed = real.port === 65535 ? 1024 : real.port + 1;
    const victimNonce = nonce();
    const relay = await AgentClient.open(real.port);
    relay.send({ t: 'hello', v: 1, role: 'peer', nonce: victimNonce });
    const { proof } = await relay.take('challenge');
    expect(hubProofValid(TEST_CODE, real.port, victimNonce, proof)).toBe(true);
    expect(hubProofValid(TEST_CODE, dialed, victimNonce, proof)).toBe(false);
    // The same check with the bridge's own proof module (what a peer process runs).
    expect(proofMatches(TEST_CODE, hubProofInput(real.port, victimNonce), proof)).toBe(true);
    expect(proofMatches(TEST_CODE, hubProofInput(dialed, victimNonce), proof)).toBe(false);
  });

  it('a wrong proof gets refused auth and the socket is closed', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub, { code: OTHER_CODE });
    expect(tab.hubProven).toBe(false);
    expect(tab.reply).toEqual({ t: 'refused', reason: 'auth' });
    await tab.closed;
    expect(hub.tabConnected()).toBe(false);
    expect(hub.tools()).toBeNull();
  });

  it('a client that sends no hello in time is closed', async () => {
    const hub = await startTestHub({ timers: { helloMs: 100 } });
    const c = await AgentClient.open(hub.port, { origin: TEST_ORIGIN });
    expect((await c.closed).code).toBe(1008);
  });

  it('a handshake that does not end in time is closed', async () => {
    const hub = await startTestHub({ timers: { helloMs: 100 } });
    const c = await AgentClient.open(hub.port, { origin: TEST_ORIGIN });
    c.send(hello('tab'));
    await c.take('challenge');
    expect((await c.closed).code).toBe(1008);
  });

  it('a frame with an unknown field or type, not JSON or binary closes with 1008', async () => {
    const hub = await startTestHub();
    for (const bad of [
      { ...hello('tab'), extra: 1 },
      { t: 'hello', v: 2, role: 'tab', nonce: nonce() },
      { t: 'nope' },
      'not json',
      Buffer.from(JSON.stringify(hello('tab'))),
    ]) {
      const c = await AgentClient.open(hub.port, { origin: TEST_ORIGIN });
      if (Buffer.isBuffer(bad)) c.ws.send(bad, { binary: true });
      else c.send(bad);
      expect((await c.closed).code, JSON.stringify(bad)).toBe(1008);
    }
  });

  it('a frame out of turn closes with 1008', async () => {
    const hub = await startTestHub();
    const early = await AgentClient.open(hub.port, { origin: TEST_ORIGIN });
    early.send({ t: 'auth', proof: nonce() });
    expect((await early.closed).code).toBe(1008);

    const twice = await AgentClient.open(hub.port, { origin: TEST_ORIGIN });
    twice.send(hello('tab'));
    twice.send(hello('tab'));
    expect((await twice.closed).code).toBe(1008);

    // A tab does not call, a peer does not answer.
    const tab = await fakeTab(hub);
    tab.send({ t: 'call', id: '1', tool: 'get_status', args: {} });
    expect((await tab.closed).code).toBe(1008);
    const peer = await fakePeer(hub);
    peer.send({ t: 'result', id: '1', ok: true, content: [] });
    expect((await peer.closed).code).toBe(1008);
  });

  it('a client with an Origin may only be a tab, one without only a peer', async () => {
    const hub = await startTestHub();
    const browser = await AgentClient.open(hub.port, { origin: TEST_ORIGIN });
    browser.send(hello('peer'));
    expect((await browser.closed).code).toBe(1008);
    const local = await AgentClient.open(hub.port);
    local.send(hello('tab'));
    expect((await local.closed).code).toBe(1008);
  });

  it('a second tab gets refused busy, the first stays', async () => {
    const hub = await startTestHub();
    const first = await fakeTab(hub);
    const second = await fakeTab(hub);
    expect(second.reply).toEqual({ t: 'refused', reason: 'busy' });
    await second.closed;
    const outcome = hub.call('get_status', {}, never);
    const call = await first.take('call');
    first.send({ t: 'result', id: call.id, ok: true, content: text('ok') });
    expect(await outcome).toEqual({ ok: true, content: text('ok') });
  });

  it('takeover gives the first tab bye replaced and fails its calls; the new tab serves', async () => {
    const hub = await startTestHub();
    const first = await fakeTab(hub);
    const inFlight = hub.call('add_part', { type: 'led' }, never);
    await first.take('call');
    const second = await fakeTab(hub, { takeover: true });
    expect(second.reply).toEqual({ t: 'ready' });
    expect(await first.take('bye')).toEqual({ t: 'bye', reason: 'replaced' });
    await first.closed;
    expect(await inFlight).toEqual({ ok: false, error: TAB_CLOSED });
    expect(hub.tabConnected()).toBe(true);
    const outcome = hub.call('get_status', {}, never);
    const call = await second.take('call');
    second.send({ t: 'result', id: call.id, ok: true, content: text('ok') });
    expect(await outcome).toEqual({ ok: true, content: text('ok') });
  });
});

describe('calls', () => {
  it('a call reaches the tab and its result comes back', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    const outcome = hub.call('get_status', { verbose: true }, never);
    const call = await tab.take('call');
    expect(call).toEqual({
      t: 'call',
      id: expect.any(String),
      tool: 'get_status',
      args: { verbose: true },
    });
    const image = { type: 'image' as const, mimeType: 'image/png', data: 'iVBORw==' };
    tab.send({ t: 'result', id: call.id, ok: true, content: [...text('running'), image] });
    expect(await outcome).toEqual({ ok: true, content: [...text('running'), image] });

    const failing = hub.call('get_status', {}, never);
    const second = await tab.take('call');
    expect(second.id).not.toBe(call.id);
    tab.send({ t: 'result', id: second.id, ok: false, error: 'no project is open' });
    expect(await failing).toEqual({ ok: false, error: 'no project is open' });
  });

  it('a call without a tab rejects NoTabError', async () => {
    const hub = await startTestHub();
    await expect(hub.call('get_status', {}, never)).rejects.toBeInstanceOf(NoTabError);
  });

  it('a tool name that is empty or longer than 256 characters fails without a frame', async () => {
    const hub = await startTestHub();
    expect(await hub.call('', {}, never)).toMatchObject({ ok: false });
    const tab = await fakeTab(hub);
    for (const name of ['', 'x'.repeat(257)])
      expect(await hub.call(name, {}, never), name).toEqual({
        ok: false,
        error: expect.stringMatching(/tool name/),
      });
    // Any other name goes to the tab, which answers a tool it does not know.
    const outcome = hub.call('x'.repeat(256), {}, never);
    const call = await tab.take('call');
    expect(call.tool).toBe('x'.repeat(256));
    tab.send({ t: 'result', id: call.id, ok: false, error: 'unknown tool' });
    expect(await outcome).toEqual({ ok: false, error: 'unknown tool' });
    expect(await tab.collect('call', 50)).toEqual([]);
    expect(hub.tabConnected()).toBe(true);
  });

  it('missing arguments go as {}, arguments that are not an object fail without a frame', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    for (const args of [undefined, null]) {
      const outcome = hub.call('get_status', args, never);
      const call = await tab.take('call');
      expect(call.args).toEqual({});
      tab.send({ t: 'result', id: call.id, ok: true, content: [] });
      expect(await outcome).toEqual({ ok: true, content: [] });
    }
    for (const args of [[1, 2], 'text', 42, true, new Date(0), new Map(), () => 1])
      expect(await hub.call('get_status', args, never), String(args)).toEqual({
        ok: false,
        error: expect.stringMatching(/arguments/),
      });
    expect(await tab.collect('call', 50)).toEqual([]);
    // An object without a prototype is a plain object too.
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
    const outcome = hub.call('get_status', nullProto, never);
    const call = await tab.take('call');
    expect(call.args).toEqual({ a: 1 });
    tab.send({ t: 'result', id: call.id, ok: true, content: [] });
    await outcome;
  });

  it('arguments too large for one frame fail without a frame', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    const outcome = await hub.call('write_file', { text: 'x'.repeat(AGENT_FRAME_MAX) }, never);
    expect(outcome).toEqual({ ok: false, error: expect.stringMatching(/too large/) });
    const unserializable = await hub.call('write_file', { n: 1n }, never);
    expect(unserializable).toMatchObject({ ok: false });
    expect(await tab.collect('call', 50)).toEqual([]);
    expect(hub.tabConnected()).toBe(true);
  });

  it('closing the tab fails the calls in flight; the next tab gets the next call only', async () => {
    const hub = await startTestHub();
    const first = await fakeTab(hub);
    const inFlight = hub.call('add_part', { type: 'led' }, never);
    await first.take('call');
    first.close();
    expect(await inFlight).toEqual({ ok: false, error: TAB_CLOSED });
    await vi.waitFor(() => expect(hub.tabConnected()).toBe(false));

    const second = await fakeTab(hub);
    const next = hub.call('get_status', {}, never);
    const call = await second.take('call');
    expect(call.tool).toBe('get_status');
    second.send({ t: 'result', id: call.id, ok: true, content: text('ok') });
    expect(await next).toEqual({ ok: true, content: text('ok') });
    expect(await second.collect('call', 100)).toEqual([]);
  });

  it('a call that ended without its answer says it may have been applied, not "retry"', () => {
    // The tab may have applied an edit before the link dropped: running it twice must not be
    // the agent's first move.
    expect(TAB_CLOSED).toBe(
      'the editor tab was closed before it answered; the call may already have been applied: check the circuit and files before repeating it',
    );
    expect(INTERRUPTED).toBe(
      'the connection to the editor was interrupted before it answered; the call may already have been applied: check the circuit and files before repeating it',
    );
  });

  it('an aborted signal fails the call and sends cancel to the tab', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    const ac = new AbortController();
    const outcome = hub.call('read_serial', { waitMs: 10_000 }, ac.signal);
    const call = await tab.take('call');
    ac.abort();
    expect(await tab.take('cancel')).toEqual({ t: 'cancel', id: call.id });
    expect(await outcome).toEqual({ ok: false, error: expect.stringMatching(/cancelled/) });
    // A late answer is dropped; the link stays.
    tab.send({ t: 'result', id: call.id, ok: true, content: text('late') });
    const next = hub.call('get_status', {}, never);
    const second = await tab.take('call');
    tab.send({ t: 'result', id: second.id, ok: true, content: text('ok') });
    expect(await next).toEqual({ ok: true, content: text('ok') });

    const aborted = new AbortController();
    aborted.abort();
    expect(await hub.call('get_status', {}, aborted.signal)).toMatchObject({ ok: false });
    expect(await tab.collect('call', 50)).toEqual([]);
  });

  it('a call the tab does not answer in callMs fails and is cancelled', async () => {
    const hub = await startTestHub({ timers: { callMs: 100 } });
    const tab = await fakeTab(hub);
    const outcome = hub.call('get_status', {}, never);
    const call = await tab.take('call');
    expect(await outcome).toEqual({ ok: false, error: expect.stringMatching(/did not answer/) });
    expect(await tab.take('cancel')).toEqual({ t: 'cancel', id: call.id });
  });
});

describe('the tab state', () => {
  it('tools() is the list of the tab; it stays after the tab leaves', async () => {
    const hub = await startTestHub();
    expect(hub.tools()).toBeNull();
    const tab = await fakeTab(hub);
    expect(hub.tools()).toEqual(TEST_TOOLS);
    tab.close();
    await vi.waitFor(() => expect(hub.tabConnected()).toBe(false));
    expect(hub.tools()).toEqual(TEST_TOOLS);
  });

  it('onChange reports the tab coming and going and a new list', async () => {
    const hub = await startTestHub();
    const events: string[] = [];
    const off = hub.onChange((what) => events.push(`${what}:${hub.tabConnected()}`));
    const tab = await fakeTab(hub);
    expect(events).toEqual(['tools:true', 'tab:true']);
    tab.close();
    await vi.waitFor(() => expect(events).toEqual(['tools:true', 'tab:true', 'tab:false']));

    // The same list again: no tools event. Another list, with a field this bridge does not know,
    // replaces it as is.
    await fakeTab(hub).then((t) => t.close());
    await vi.waitFor(() => expect(events.slice(3)).toEqual(['tab:true', 'tab:false']));
    const next: AgentToolsFile = {
      ...TEST_TOOLS,
      rev: 2,
      tools: [{ ...(TEST_TOOLS.tools[0] as AgentToolsFile['tools'][0]), outputSchema: {} }],
    };
    await fakeTab(hub, { tools: next });
    expect(events.slice(5)).toEqual(['tools:true', 'tab:true']);
    expect(hub.tools()).toEqual(next);

    off();
    await hub.close();
    expect(events).toHaveLength(7);
  });

  it('waitForTab resolves true when a tab connects, false after the wait or an abort', async () => {
    const hub = await startTestHub();
    expect(await hub.waitForTab(30, never)).toBe(false);
    const ac = new AbortController();
    const aborted = hub.waitForTab(5_000, ac.signal);
    ac.abort();
    expect(await aborted).toBe(false);
    const waiting = hub.waitForTab(5_000, never);
    await fakeTab(hub);
    expect(await waiting).toBe(true);
    expect(await hub.waitForTab(0, never)).toBe(true);
  });

  it('the hub pings a ready client and answers its ping', async () => {
    const hub = await startTestHub({ timers: { pingMs: 50 } });
    const tab = await fakeTab(hub);
    expect(await tab.take('ping')).toEqual({ t: 'ping' });
    tab.send({ t: 'ping' });
    expect(await tab.take('pong')).toEqual({ t: 'pong' });
  });

  it('a client silent for longer than silenceMs is dropped, one that answers stays', async () => {
    const hub = await startTestHub({ timers: { pingMs: 30, silenceMs: 200 } });
    const peer = await fakePeer(hub);
    const answer = setInterval(() => peer.send({ t: 'pong' }), 50);
    try {
      const tab = await fakeTab(hub);
      await tab.closed;
      expect(hub.tabConnected()).toBe(false);
      await sleep(100);
      expect(peer.ws.readyState).toBe(peer.ws.OPEN);
    } finally {
      clearInterval(answer);
    }
  });
});

describe('peers', () => {
  it('a peer gets ready, then the tab state and the tools', async () => {
    const hub = await startTestHub();
    const peer = await fakePeer(hub);
    expect(peer.hubProven).toBe(true);
    expect(peer.reply).toEqual({ t: 'ready' });
    expect(await peer.take('tab')).toEqual({ t: 'tab', connected: false });
    expect(await peer.collect('tools', 50)).toEqual([]);

    const tab = await fakeTab(hub);
    expect(await peer.take('tools')).toEqual({ t: 'tools', tools: TEST_TOOLS });
    expect(await peer.take('tab')).toEqual({ t: 'tab', connected: true });
    tab.close();
    expect(await peer.take('tab')).toEqual({ t: 'tab', connected: false });

    const late = await fakePeer(hub);
    expect(await late.take('tools')).toEqual({ t: 'tools', tools: TEST_TOOLS });
    expect(await late.take('tab')).toEqual({ t: 'tab', connected: false });
  });

  it('a peer with a wrong code gets refused auth', async () => {
    const hub = await startTestHub();
    const peer = await fakePeer(hub, OTHER_CODE);
    expect(peer.hubProven).toBe(false);
    expect(peer.reply).toEqual({ t: 'refused', reason: 'auth' });
    await peer.closed;
  });

  it('a peer call reaches the tab under a hub id; the result returns under the peer id', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    const peer = await fakePeer(hub);
    const other = await fakePeer(hub);
    peer.send({ t: 'call', id: '1', tool: 'get_status', args: { from: 'peer' } });
    other.send({ t: 'call', id: '1', tool: 'get_status', args: { from: 'other' } });
    const own = hub.call('get_status', { from: 'hub' }, never);
    const calls = [await tab.take('call'), await tab.take('call'), await tab.take('call')];
    expect(new Set(calls.map((c) => c.id)).size).toBe(3);
    for (const c of calls.reverse())
      tab.send({ t: 'result', id: c.id, ok: true, content: text(String(c.args.from)) });
    expect(await peer.take('result')).toEqual({
      t: 'result',
      id: '1',
      ok: true,
      content: text('peer'),
    });
    expect(await other.take('result')).toEqual({
      t: 'result',
      id: '1',
      ok: true,
      content: text('other'),
    });
    expect(await own).toEqual({ ok: true, content: text('hub') });
  });

  it('a peer cancel reaches the tab under the hub id', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    const peer = await fakePeer(hub);
    peer.send({ t: 'call', id: 'p7', tool: 'read_serial', args: {} });
    const call = await tab.take('call');
    peer.send({ t: 'cancel', id: 'p7' });
    expect(await tab.take('cancel')).toEqual({ t: 'cancel', id: call.id });
    tab.send({ t: 'result', id: call.id, ok: true, content: text('late') });
    expect(await peer.collect('result', 50)).toEqual([]);
  });

  it('a peer call fails without a tab and when the tab closes', async () => {
    const hub = await startTestHub();
    const peer = await fakePeer(hub);
    peer.send({ t: 'call', id: 'a', tool: 'get_status', args: {} });
    expect(await peer.take('result')).toEqual({
      t: 'result',
      id: 'a',
      ok: false,
      error: expect.stringMatching(/no editor tab/),
    });
    const tab = await fakeTab(hub);
    peer.send({ t: 'call', id: 'b', tool: 'get_status', args: {} });
    await tab.take('call');
    tab.close();
    expect(await peer.take('result')).toEqual({
      t: 'result',
      id: 'b',
      ok: false,
      error: TAB_CLOSED,
    });
  });

  it('a peer that leaves cancels its calls in flight', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub);
    const peer = await fakePeer(hub);
    peer.send({ t: 'call', id: 'a', tool: 'read_serial', args: {} });
    const call = await tab.take('call');
    peer.close();
    expect(await tab.take('cancel')).toEqual({ t: 'cancel', id: call.id });
  });

  it('a peer open and requestOpen ask onOpenRequest', async () => {
    const onOpenRequest = vi.fn();
    const hub = await startTestHub({ onOpenRequest });
    hub.requestOpen();
    expect(onOpenRequest).toHaveBeenCalledTimes(1);
    const peer = await fakePeer(hub);
    peer.send({ t: 'open' });
    await vi.waitFor(() => expect(onOpenRequest).toHaveBeenCalledTimes(2));
  });
});

describe('the port', () => {
  it('a second startHub on the same port rejects with EADDRINUSE', async () => {
    const hub = await startTestHub();
    await expect(
      startHub({ port: hub.port, code: TEST_CODE, origins: [TEST_ORIGIN] }),
    ).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  it('close() fails the calls in flight, closes the clients and frees the port', async () => {
    const hub = await startHub({ port: 0, code: TEST_CODE, origins: [TEST_ORIGIN] });
    const tab = await fakeTab(hub);
    const outcome = hub.call('get_status', {}, never);
    await tab.take('call');
    await hub.close();
    expect(await outcome).toEqual({ ok: false, error: INTERRUPTED });
    await tab.closed;
    expect(hub.tabConnected()).toBe(false);
    await expect(hub.call('get_status', {}, never)).rejects.toBeInstanceOf(NoTabError);
    const again = await startHub({ port: hub.port, code: TEST_CODE, origins: [TEST_ORIGIN] });
    const waiting = again.waitForTab(5_000, never);
    await again.close();
    expect(await waiting).toBe(false);
    await hub.close();
  });

  it('close() ends connections that never upgrade: a silent one and half-sent headers', async () => {
    const hub = await startHub({ port: 0, code: TEST_CODE, origins: [TEST_ORIGIN] });
    const silent = connect(hub.port, '127.0.0.1');
    const half = connect(hub.port, '127.0.0.1');
    try {
      for (const s of [silent, half]) s.on('error', () => {});
      const ended = Promise.all([once(silent, 'close'), once(half, 'close')]);
      await Promise.all([once(silent, 'connect'), once(half, 'connect')]);
      half.write(`GET ${AGENT_PATH} HTTP/1.1\r\nHost: 127.0.0.1:${hub.port}\r\n`);
      await sleep(50);
      // The grace for clients that do not answer the close is 1 s.
      const outcome = await Promise.race([
        hub.close().then(() => 'closed'),
        sleep(3_000).then(() => 'still pending'),
      ]);
      expect(outcome).toBe('closed');
      await ended;
    } finally {
      silent.destroy();
      half.destroy();
      await hub.close();
    }
  });
});
