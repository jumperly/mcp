import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { type AddressInfo, createServer } from 'node:net';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { type Hub, type HubTimers, startHub } from '../src/hub';
import {
  AGENT_PATH,
  AGENT_PROTOCOL_VERSION,
  AGENT_SUBPROTOCOL,
  type AgentFromHub,
  AgentFromHubSchema,
  type AgentRole,
  type AgentToolsFile,
  clientProofInput,
  hubProofInput,
} from '../src/protocol/agent-protocol';

export const TEST_CODE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23';
export const OTHER_CODE = '23456789ABCDEFGHJKLMNPQRST';
export const TEST_ORIGIN = 'http://localhost:5173';

export const TEST_TOOLS: AgentToolsFile = {
  rev: 1,
  instructions: 'Build circuits in the open editor tab.',
  tools: [
    {
      name: 'get_status',
      title: 'Status',
      description: 'The simulation status.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    },
  ],
};

/**
 * HMAC-SHA256 of `input` keyed by `code`, base64url: computed here on its own, so the tests check
 * the hub against the protocol rather than against its own proof module.
 */
export const hmac = (code: string, input: string): string =>
  createHmac('sha256', code).update(input).digest('base64url');

/**
 * Whether a `challenge` proves the hub knows `code`, checked the way a tab or a peer checks it:
 * with the port the client dialed, so a proof the hub of another port made does not pass.
 */
export const hubProofValid = (
  code: string,
  dialedPort: number,
  clientNonce: string,
  proof: string,
): boolean => proof === hmac(code, hubProofInput(dialedPort, clientNonce));

const started: Hub[] = [];
const clients: AgentClient[] = [];
const fakes: FakeHub[] = [];

/** A hub on a free port with the test code and origin; `closeAll` stops it. */
export async function startTestHub(
  opts: {
    code?: string;
    origins?: string[];
    timers?: Partial<HubTimers>;
    onOpenRequest?: () => void;
    log?: (line: string) => void;
  } = {},
): Promise<Hub> {
  const hub = await startHub({ port: 0, code: TEST_CODE, origins: [TEST_ORIGIN], ...opts });
  started.push(hub);
  return hub;
}

/** Closes every client, hub and fake hub the tests opened. */
export async function closeAll(): Promise<void> {
  for (const c of clients.splice(0)) c.ws.terminate();
  await Promise.all([
    ...started.splice(0).map((h) => h.close()),
    ...fakes.splice(0).map((f) => f.stop()),
  ]);
}

/** The upgrade was answered with an HTTP status instead of 101. */
export class UpgradeRefused extends Error {
  constructor(readonly status: number) {
    super(`upgrade refused with ${status}`);
  }
}

type Frame = AgentFromHub;
type FrameOf<T extends Frame['t']> = Extract<Frame, { t: T }>;

/** A raw protocol client over `ws`: it records every frame the hub sends and checks it. */
export class AgentClient {
  readonly msgs: Frame[] = [];
  /** Frames from the hub that its own schema rejects: the hub must never send one. */
  readonly invalid: string[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  /** Set by `handshake`: whether the hub proved the code, and its answer to `auth`. */
  hubProven = false;
  reply: FrameOf<'ready'> | FrameOf<'refused'> | undefined;
  private waiters: Array<() => void> = [];

  private constructor(
    readonly ws: WebSocket,
    /** The port this client dialed: the one it checks the hub's proof with. */
    readonly port: number,
  ) {
    clients.push(this);
    ws.on('message', (raw: Buffer, isBinary: boolean) => {
      const text = raw.toString('utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      const frame = AgentFromHubSchema.safeParse(parsed);
      if (isBinary || !frame.success) this.invalid.push(text);
      else this.msgs.push(frame.data);
      this.wake();
    });
    this.closed = new Promise((resolve) =>
      ws.on('close', (code, reason) => {
        resolve({ code, reason: reason.toString() });
        this.wake();
      }),
    );
    ws.on('error', () => {});
  }

  /** Opens `ws://127.0.0.1:<port>/agent/v1`; rejects `UpgradeRefused` on a non-101 answer. */
  static async open(
    port: number,
    opts: { origin?: string; protocols?: string[]; host?: string; path?: string } = {},
  ): Promise<AgentClient> {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}${opts.path ?? AGENT_PATH}`,
      opts.protocols ?? [AGENT_SUBPROTOCOL],
      {
        ...(opts.origin ? { origin: opts.origin } : {}),
        ...(opts.host ? { headers: { host: opts.host } } : {}),
      },
    );
    // Listen before the upgrade ends: a frame may come in the same packet as the 101.
    const c = new AgentClient(ws, port);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => {
        const status = /Unexpected server response: (\d+)/.exec(err.message)?.[1];
        reject(status ? new UpgradeRefused(Number(status)) : err);
      });
    });
    return c;
  }

  send(frame: unknown): void {
    this.ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  /** The first not yet taken frame of type `t` matching `pred` (waits for it). */
  async take<T extends Frame['t']>(
    t: T | T[],
    pred: (m: FrameOf<T>) => boolean = () => true,
    timeoutMs = 5_000,
  ): Promise<FrameOf<T>> {
    const types: string[] = Array.isArray(t) ? t : [t];
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.invalid.length) throw new Error(`invalid frames from the hub: ${this.invalid}`);
      const i = this.msgs.findIndex((m) => types.includes(m.t) && pred(m as FrameOf<T>));
      if (i >= 0) return this.msgs.splice(i, 1)[0] as FrameOf<T>;
      if (this.ws.readyState === WebSocket.CLOSED)
        throw new Error(`closed while waiting for ${types}; got ${JSON.stringify(this.msgs)}`);
      const left = deadline - Date.now();
      if (left <= 0)
        throw new Error(`no ${types} in ${timeoutMs} ms; got ${JSON.stringify(this.msgs)}`);
      await this.idle(left);
    }
  }

  /** The frames of type `t` that arrive within `ms` (taken). */
  async collect<T extends Frame['t']>(t: T, ms: number): Promise<FrameOf<T>[]> {
    await new Promise((r) => setTimeout(r, ms));
    const out: FrameOf<T>[] = [];
    for (let i = this.msgs.length - 1; i >= 0; i--)
      if (this.msgs[i]?.t === t) out.unshift(this.msgs.splice(i, 1)[0] as FrameOf<T>);
    return out;
  }

  close(): void {
    this.ws.close();
  }

  private idle(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private wake(): void {
    for (const w of this.waiters.splice(0)) w();
  }
}

/**
 * Runs the handshake as `role`: `hello`, checks the hub's proof against `code` (records it in
 * `hubProven` and goes on either way, so a wrong code reaches the hub's check), `auth`, then waits
 * for `ready` or `refused` (in `reply`).
 */
export async function handshake(
  c: AgentClient,
  opts: { role: AgentRole; code: string; takeover?: boolean; tools?: AgentToolsFile },
): Promise<AgentClient> {
  const nonce = randomBytes(16).toString('base64url');
  c.send({ t: 'hello', v: AGENT_PROTOCOL_VERSION, role: opts.role, nonce });
  const challenge = await c.take('challenge');
  c.hubProven = hubProofValid(opts.code, c.port, nonce, challenge.proof);
  c.send({
    t: 'auth',
    proof: hmac(opts.code, clientProofInput(opts.role, challenge.nonce)),
    ...(opts.takeover === undefined ? {} : { takeover: opts.takeover }),
    ...(opts.role === 'tab' ? { app: { version: 'test' } } : {}),
    ...(opts.tools ? { tools: opts.tools } : {}),
  });
  c.reply = await c.take(['ready', 'refused']);
  return c;
}

/** An editor tab: a browser Origin, role `tab`, the test tools in `auth`. */
export async function fakeTab(
  hub: Pick<Hub, 'port'>,
  opts: { code?: string; origin?: string; takeover?: boolean; tools?: AgentToolsFile } = {},
): Promise<AgentClient> {
  const c = await AgentClient.open(hub.port, { origin: opts.origin ?? TEST_ORIGIN });
  return handshake(c, {
    role: 'tab',
    code: opts.code ?? TEST_CODE,
    tools: opts.tools ?? TEST_TOOLS,
    ...(opts.takeover === undefined ? {} : { takeover: opts.takeover }),
  });
}

/** Another bridge process of this machine: no Origin, role `peer`. */
export async function fakePeer(
  hub: Pick<Hub, 'port'>,
  code: string = TEST_CODE,
): Promise<AgentClient> {
  const c = await AgentClient.open(hub.port);
  return handshake(c, { role: 'peer', code });
}

/** Resolves after `ms`. */
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A tab that knocks on `port` every 50 ms (the editor does every 3 s) until a hub lets it in. */
export async function tabOn(port: number, ms = 5_000): Promise<AgentClient> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const tab = await fakeTab({ port });
      if (tab.reply?.t === 'ready') return tab;
      tab.close();
    } catch {
      // Nobody listens yet, or the hub that did is closing.
    }
    if (Date.now() > deadline) throw new Error(`no hub let a tab in on ${port}`);
    await sleep(50);
  }
}

/** The hub's proof made right: the test code and the port the client dialed. */
export const rightProof = (port: number, nonce: string) =>
  hmac(TEST_CODE, hubProofInput(port, nonce));

/** Whether a chunk a client sent starts a close frame (opcode 8): the client is closing then. */
export const isCloseFrame = (chunk: Buffer) => ((chunk[0] ?? 0) & 0x0f) === 0x8;

export interface FakeHub {
  port: number;
  /** Every frame the clients sent, in order. */
  frames: Array<{ t: string; [k: string]: unknown }>;
  /** The hub's side of each upgraded connection. */
  sockets: WebSocket[];
  /** The TCP socket under each of `sockets`: its `data` shows the bytes a client sends. */
  raw: Duplex[];
  closed: Array<Promise<unknown>>;
  /** Stops taking connections; the ones open stay. The port is free a moment later. */
  stopListening(): void;
  stop(): Promise<void>;
}

/**
 * A WebSocket server that plays the hub's side of the handshake: it answers `hello` with a
 * challenge whose proof `sign` makes (the right one by default), and `auth` with `ready` and `tab`.
 * With `drop` it plays a hub that is closing: `upgrade` resets the connection before the 101,
 * `hello` closes it with 1001. Records every frame; `closeAll` stops it.
 */
export async function fakeHub(
  opts: {
    sign?: (port: number, clientNonce: string) => string;
    drop?: 'upgrade' | 'hello';
  } = {},
): Promise<FakeHub> {
  const sign = opts.sign ?? rightProof;
  const server = createHttpServer((_req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true, handleProtocols: () => AGENT_SUBPROTOCOL });
  const fake: FakeHub = {
    port: 0,
    frames: [],
    sockets: [],
    raw: [],
    closed: [],
    stopListening: () => {
      if (server.listening) server.close();
    },
    async stop() {
      for (const ws of fake.sockets) ws.terminate();
      for (const s of fake.raw) s.destroy();
      fake.stopListening();
      server.closeAllConnections();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
  server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
    socket.on('error', () => {});
    if (opts.drop === 'upgrade') {
      socket.destroy();
      return;
    }
    fake.raw.push(socket);
    wss.handleUpgrade(req, socket, head, (ws) => {
      fake.sockets.push(ws);
      fake.closed.push(once(ws, 'close'));
      ws.on('message', (raw: Buffer) => {
        const frame = JSON.parse(raw.toString('utf8'));
        fake.frames.push(frame);
        if (frame.t === 'hello' && opts.drop === 'hello') ws.close(1001, 'the bridge is closing');
        else if (frame.t === 'hello')
          ws.send(
            JSON.stringify({
              t: 'challenge',
              nonce: randomBytes(16).toString('base64url'),
              proof: sign(fake.port, frame.nonce),
            }),
          );
        if (frame.t === 'auth') {
          ws.send(JSON.stringify({ t: 'ready' }));
          ws.send(JSON.stringify({ t: 'tab', connected: true }));
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.port = (server.address() as AddressInfo).port;
  fakes.push(fake);
  return fake;
}

/** A port nothing listens on (taken and released). */
export async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}
