import { type IncomingMessage, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import WebSocket, { type RawData, WebSocketServer } from 'ws';
import { proofMatches, proofOf, randomNonce } from './proof';
import {
  AGENT_FRAME_MAX,
  AGENT_PATH,
  AGENT_SUBPROTOCOL,
  type AgentContent,
  type AgentFromHub,
  type AgentRole,
  type AgentToHub,
  AgentToHubSchema,
  type AgentToolsFile,
  clientProofInput,
  hubProofInput,
} from './protocol/agent-protocol';

export type ToolOutcome = { ok: true; content: AgentContent[] } | { ok: false; error: string };

/**
 * What a failed call tells the agent. A call that ended without its answer (`TAB_CLOSED`,
 * `INTERRUPTED`) may have been applied before the link dropped: the texts say to look before
 * repeating it, so an edit does not run twice.
 */
export const NO_TAB = 'no editor tab is connected';
export const TAB_CLOSED =
  'the editor tab was closed before it answered; the call may already have been applied: check the circuit and files before repeating it';
export const CANCELLED = 'the call was cancelled';
export const INTERRUPTED =
  'the connection to the editor was interrupted before it answered; the call may already have been applied: check the circuit and files before repeating it';

/** `call` without a connected tab. */
export class NoTabError extends Error {
  constructor(message = NO_TAB) {
    super(message);
    this.name = 'NoTabError';
  }
}

/** The bridge's way to the editor tab: as the hub itself, or (task 13) as a peer of the hub. */
export interface EditorLink {
  tabConnected(): boolean;
  /** The list of the connected tab; the last one seen after it leaves; null before any tab. */
  tools(): AgentToolsFile | null;
  /** Rejects `NoTabError` without a tab; every other failure is `{ ok: false, error }`. */
  call(tool: string, args: unknown, signal: AbortSignal): Promise<ToolOutcome>;
  /** True as soon as a tab is connected, false after `ms` or on abort. */
  waitForTab(ms: number, signal: AbortSignal): Promise<boolean>;
  /** Asks whoever owns the browser policy to open the pairing link. */
  requestOpen(): void;
  onChange(fn: (what: LinkChange) => void): () => void;
  close(): Promise<void>;
  /**
   * Why no tab can reach this bridge whatever the person does (another program holds its port):
   * the advice for the agent, else null. A hub or a peer alone has none.
   */
  problem?(): string | null;
}

export type LinkChange = 'tab' | 'tools';

/** Tells every `onChange` listener what changed; one that throws is logged, the rest still run. */
export function notifyListeners(
  listeners: Set<(what: LinkChange) => void>,
  what: LinkChange,
  log: (line: string) => void,
): void {
  for (const fn of [...listeners]) {
    try {
      fn(what);
    } catch (err) {
      log(`onChange listener failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * The wait of `EditorLink.waitForTab` when no tab is there: joins `waiters` (the link calls them
 * with true when a tab comes, false when it ends) and resolves false after `ms` or on abort.
 */
export function waitAmong(
  waiters: Set<(connected: boolean) => void>,
  ms: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const done = (connected: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      waiters.delete(done);
      resolve(connected);
    };
    const onAbort = () => done(false);
    const timer = setTimeout(() => done(false), ms);
    signal.addEventListener('abort', onAbort, { once: true });
    waiters.add(done);
  });
}

export interface Hub extends EditorLink {
  readonly port: number;
}

export interface HubTimers {
  /** From the upgrade to the end of the handshake (`hello` and `auth`). */
  helloMs: number;
  /** A `ping` to every client this often. */
  pingMs: number;
  /** A client silent this long is dropped. */
  silenceMs: number;
  /** A call the tab does not answer in this long fails (and is cancelled at the tab). */
  callMs: number;
}

export const DEFAULT_HUB_TIMERS: HubTimers = {
  helloMs: 5_000,
  pingMs: 20_000,
  silenceMs: 45_000,
  callMs: 120_000,
};

/** The most characters of a tool name a call frame carries. */
const TOOL_NAME_MAX = 256;

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/**
 * The text of a `call` frame, or why the call cannot go: a frame the tab rejects would close its
 * link and fail every call in flight. Missing arguments (`undefined`, `null`) go as `{}`.
 */
export function encodeCall(
  id: string,
  tool: string,
  args: unknown,
): { ok: true; text: string } | { ok: false; error: string } {
  if (typeof tool !== 'string' || tool.length < 1 || tool.length > TOOL_NAME_MAX)
    return { ok: false, error: `the tool name must be 1 to ${TOOL_NAME_MAX} characters long` };
  const record = args ?? {};
  if (!isPlainObject(record)) return { ok: false, error: 'the tool arguments must be an object' };
  let json: string | undefined;
  try {
    json = JSON.stringify(record);
  } catch (err) {
    return { ok: false, error: `the tool arguments are not JSON: ${(err as Error).message}` };
  }
  // A `toJSON` may turn the object into something else.
  if (!json?.startsWith('{')) return { ok: false, error: 'the tool arguments must be an object' };
  const text = `{"t":"call","id":${JSON.stringify(id)},"tool":${JSON.stringify(tool)},"args":${json}}`;
  if (Buffer.byteLength(text) > AGENT_FRAME_MAX)
    return { ok: false, error: 'the tool arguments are too large (one frame is at most 4 MiB)' };
  return { ok: true, text };
}

interface Conn {
  ws: WebSocket;
  /** Set by the upgrade: a browser (an `Origin`) may only be a tab, any other client a peer. */
  role: AgentRole;
  state: 'hello' | 'auth' | 'ready' | 'gone';
  hubNonce: string;
  handshake?: ReturnType<typeof setTimeout>;
  ping?: ReturnType<typeof setInterval>;
  silence?: ReturnType<typeof setTimeout>;
  /** A peer's calls in flight: its id to the hub's. */
  calls: Map<string, string>;
}

interface Pending {
  /** The tab the call went to: only its result settles it. */
  tab: Conn;
  timer: ReturnType<typeof setTimeout>;
  answer(outcome: ToolOutcome): void;
  release(): void;
}

const REASONS: Record<number, string> = {
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
};

/**
 * The loopback hub: `GET /agent/v1` on 127.0.0.1, one editor tab and any number of peers (other
 * bridge processes, whose calls it relays to the tab under ids of its own). Rejects with the
 * listen error (code `EADDRINUSE` when the port is taken).
 */
export async function startHub(opts: {
  port: number;
  code: string;
  origins: string[];
  onOpenRequest?: () => void;
  timers?: Partial<HubTimers>;
  log?: (line: string) => void;
}): Promise<Hub> {
  const timers: HubTimers = { ...DEFAULT_HUB_TIMERS, ...opts.timers };
  const log = (line: string) => opts.log?.(`hub: ${line}`);
  const conns = new Set<Conn>();
  const peers = new Set<Conn>();
  const pending = new Map<string, Pending>();
  const listeners = new Set<(what: LinkChange) => void>();
  const tabWaiters = new Set<(connected: boolean) => void>();
  let tab: Conn | null = null;
  let toolsFile: AgentToolsFile | null = null;
  let seq = 0;
  let closing: Promise<void> | undefined;
  const nextId = () => `h${(++seq).toString(36)}`;

  const server = createServer((_req, res) => {
    res.writeHead(404, { 'content-length': 0, connection: 'close' });
    res.end();
  });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: AGENT_FRAME_MAX,
    clientTracking: false,
    handleProtocols: (protocols) => (protocols.has(AGENT_SUBPROTOCOL) ? AGENT_SUBPROTOCOL : false),
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', (err) => log(`server error: ${err.message}`));
  const port = (server.address() as AddressInfo).port;

  // --- Upgrade -----------------------------------------------------------------------------------

  /** 0 when the upgrade may go on, else the HTTP status to refuse it with. */
  function check(req: IncomingMessage): number {
    // Only the loopback names: a page of another site may resolve its own name to 127.0.0.1.
    const host = req.headers.host?.toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return 403;
    if (req.url?.split('?')[0] !== AGENT_PATH) return 404;
    const origin = req.headers.origin;
    if (origin !== undefined && !opts.origins.includes(origin)) return 403;
    const protocols = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((s) => s.trim());
    if (!protocols.includes(AGENT_SUBPROTOCOL)) return 400;
    return 0;
  }

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => {});
    if (closing) {
      socket.destroy();
      return;
    }
    const status = check(req);
    if (status) {
      socket.once('finish', () => socket.destroy());
      socket.end(
        `HTTP/1.1 ${status} ${REASONS[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      return;
    }
    const role: AgentRole = req.headers.origin === undefined ? 'peer' : 'tab';
    wss.handleUpgrade(req, socket, head, (ws) => accept(ws, role));
  });

  function accept(ws: WebSocket, role: AgentRole): void {
    if (closing) {
      ws.terminate();
      return;
    }
    const conn: Conn = { ws, role, state: 'hello', hubNonce: randomNonce(), calls: new Map() };
    conns.add(conn);
    conn.handshake = setTimeout(() => violate(conn, 'no handshake in time'), timers.helloMs);
    ws.on('message', (data: RawData, isBinary: boolean) => onFrame(conn, data, isBinary));
    ws.on('close', () => {
      detach(conn);
      conns.delete(conn);
    });
    ws.on('error', (err) => log(`${conn.role} socket error: ${err.message}`));
  }

  // --- Frames ------------------------------------------------------------------------------------

  function sendText(conn: Conn, text: string): void {
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(text);
  }

  function send(conn: Conn, frame: AgentFromHub): void {
    sendText(conn, JSON.stringify(frame));
  }

  /** Closes with 1008: a frame its schema rejects, or one out of turn. */
  function violate(conn: Conn, reason: string): void {
    if (conn.state === 'gone') return;
    log(`closed a ${conn.role}: ${reason}`);
    detach(conn);
    conn.ws.close(1008, reason);
  }

  /** A text frame of the protocol, or undefined for anything else. */
  function parse(data: RawData, isBinary: boolean): AgentToHub | undefined {
    if (isBinary) return undefined;
    try {
      const parsed = AgentToHubSchema.safeParse(JSON.parse((data as Buffer).toString('utf8')));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  function onFrame(conn: Conn, data: RawData, isBinary: boolean): void {
    if (conn.state === 'gone') return;
    const frame = parse(data, isBinary);
    if (!frame) {
      violate(conn, 'a frame outside the protocol');
      return;
    }
    conn.silence?.refresh();
    const problem = handle(conn, frame);
    if (problem) violate(conn, problem);
  }

  /** Acts on a frame; a string says why the frame breaks the protocol here. */
  function handle(conn: Conn, frame: AgentToHub): string | undefined {
    if (conn.state === 'hello') {
      if (frame.t !== 'hello') return `${frame.t} before hello`;
      if (frame.role !== conn.role) return `role ${frame.role} not allowed`;
      conn.state = 'auth';
      // Signed with the port this hub listens on (the bound one when started on port 0): a client
      // checks the proof with the port it dialed, so it cannot be relayed to a client of another
      // port.
      send(conn, {
        t: 'challenge',
        nonce: conn.hubNonce,
        proof: proofOf(opts.code, hubProofInput(port, frame.nonce)),
      });
      return undefined;
    }
    if (conn.state === 'auth') {
      if (frame.t !== 'auth') return `${frame.t} instead of auth`;
      onAuth(conn, frame);
      return undefined;
    }
    switch (frame.t) {
      case 'ping':
        send(conn, { t: 'pong' });
        return undefined;
      case 'pong':
        return undefined;
      case 'result':
        if (conn !== tab) break;
        onResult(conn, frame);
        return undefined;
      case 'call':
        if (conn.role !== 'peer') break;
        return onPeerCall(conn, frame);
      case 'cancel': {
        if (conn.role !== 'peer') break;
        const id = conn.calls.get(frame.id);
        if (id) finish(id, null, true);
        return undefined;
      }
      case 'open':
        if (conn.role !== 'peer') break;
        opts.onOpenRequest?.();
        return undefined;
    }
    return `${frame.t} from a ${conn.role}`;
  }

  function refuse(conn: Conn, reason: 'auth' | 'busy'): void {
    send(conn, { t: 'refused', reason });
    detach(conn);
    conn.ws.close(1000, reason);
  }

  function onAuth(conn: Conn, frame: Extract<AgentToHub, { t: 'auth' }>): void {
    clearTimeout(conn.handshake);
    if (!proofMatches(opts.code, clientProofInput(conn.role, conn.hubNonce), frame.proof)) {
      log(`refused a ${conn.role}: wrong pairing code`);
      refuse(conn, 'auth');
      return;
    }
    if (conn.role === 'peer') {
      ready(conn);
      peers.add(conn);
      if (toolsFile) send(conn, { t: 'tools', tools: toolsFile });
      send(conn, { t: 'tab', connected: tab !== null });
      return;
    }
    if (tab && !frame.takeover) {
      refuse(conn, 'busy');
      return;
    }
    const old = tab;
    tab = conn;
    if (old) {
      send(old, { t: 'bye', reason: 'replaced' });
      detach(old);
      old.ws.close(1000, 'replaced');
    }
    ready(conn);
    const toolsChanged =
      frame.tools !== undefined && JSON.stringify(frame.tools) !== JSON.stringify(toolsFile);
    if (frame.tools) toolsFile = frame.tools;
    if (toolsChanged) changed('tools');
    changed('tab');
  }

  function ready(conn: Conn): void {
    conn.state = 'ready';
    send(conn, { t: 'ready' });
    conn.ping = setInterval(() => send(conn, { t: 'ping' }), timers.pingMs);
    conn.silence = setTimeout(() => {
      log(`dropped a silent ${conn.role}`);
      detach(conn);
      conn.ws.terminate();
    }, timers.silenceMs);
  }

  // --- Calls -------------------------------------------------------------------------------------

  /** Settles a call: answers it unless `outcome` is null, cancels it at the tab if `cancel`. */
  function finish(id: string, outcome: ToolOutcome | null, cancel: boolean): void {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    p.release();
    if (cancel && p.tab.state === 'ready') send(p.tab, { t: 'cancel', id });
    if (outcome) p.answer(outcome);
  }

  /** Sends a call frame to the tab and waits for its result, at most `callMs`. */
  function relay(id: string, text: string, answer: Pending['answer'], release: () => void): void {
    const to = tab as Conn;
    const timer = setTimeout(
      () =>
        finish(
          id,
          { ok: false, error: `the editor tab did not answer in ${timers.callMs / 1000} s` },
          true,
        ),
      timers.callMs,
    );
    pending.set(id, { tab: to, timer, answer, release });
    sendText(to, text);
  }

  function onResult(conn: Conn, frame: Extract<AgentToHub, { t: 'result' }>): void {
    if (pending.get(frame.id)?.tab !== conn) return; // cancelled, timed out or not ours
    finish(
      frame.id,
      frame.ok ? { ok: true, content: frame.content } : { ok: false, error: frame.error },
      false,
    );
  }

  function answerPeer(peer: Conn, id: string, outcome: ToolOutcome): void {
    let text = JSON.stringify({ t: 'result', id, ...outcome } satisfies AgentFromHub);
    // The peer's id may be longer than the hub's.
    if (Buffer.byteLength(text) > AGENT_FRAME_MAX)
      text = JSON.stringify({
        t: 'result',
        id,
        ok: false,
        error: 'the result is too large for one frame',
      } satisfies AgentFromHub);
    sendText(peer, text);
  }

  /** Relays a peer's call to the tab under an id of the hub; a string breaks the protocol. */
  function onPeerCall(peer: Conn, frame: Extract<AgentToHub, { t: 'call' }>): string | undefined {
    if (peer.calls.has(frame.id)) return 'a call id already in flight';
    const id = nextId();
    const encoded = encodeCall(id, frame.tool, frame.args);
    if (!tab || !encoded.ok) {
      answerPeer(peer, frame.id, encoded.ok ? { ok: false, error: NO_TAB } : encoded);
      return undefined;
    }
    peer.calls.set(frame.id, id);
    relay(
      id,
      encoded.text,
      (outcome) => answerPeer(peer, frame.id, outcome),
      () => peer.calls.delete(frame.id),
    );
    return undefined;
  }

  // --- Connections -------------------------------------------------------------------------------

  /** Takes a client out of service (once): its timers, its calls, the tab slot. */
  function detach(conn: Conn): void {
    if (conn.state === 'gone') return;
    conn.state = 'gone';
    clearTimeout(conn.handshake);
    clearInterval(conn.ping);
    clearTimeout(conn.silence);
    peers.delete(conn);
    // A peer that leaves: the tab stops its calls.
    for (const id of [...conn.calls.values()]) finish(id, null, true);
    for (const [id, p] of pending)
      if (p.tab === conn) finish(id, { ok: false, error: TAB_CLOSED }, false);
    if (tab === conn) {
      tab = null;
      changed('tab');
    }
  }

  function changed(what: LinkChange): void {
    for (const peer of peers)
      send(
        peer,
        what === 'tab'
          ? { t: 'tab', connected: tab !== null }
          : { t: 'tools', tools: toolsFile as AgentToolsFile },
      );
    if (what === 'tab' && tab) for (const w of [...tabWaiters]) w(true);
    notifyListeners(listeners, what, log);
  }

  // --- The link ----------------------------------------------------------------------------------

  return {
    get port() {
      return port;
    },

    tabConnected: () => tab !== null,

    tools: () => toolsFile,

    call(tool, args, signal) {
      const id = nextId();
      const encoded = encodeCall(id, tool, args);
      if (!encoded.ok) return Promise.resolve({ ok: false, error: encoded.error });
      if (!tab) return Promise.reject(new NoTabError());
      if (signal.aborted) return Promise.resolve({ ok: false, error: CANCELLED });
      return new Promise<ToolOutcome>((resolve) => {
        const onAbort = () => finish(id, { ok: false, error: CANCELLED }, true);
        signal.addEventListener('abort', onAbort, { once: true });
        relay(id, encoded.text, resolve, () => signal.removeEventListener('abort', onAbort));
      });
    },

    waitForTab(ms, signal) {
      if (tab) return Promise.resolve(true);
      if (closing) return Promise.resolve(false);
      return waitAmong(tabWaiters, ms, signal);
    },

    requestOpen() {
      opts.onOpenRequest?.();
    },

    onChange(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },

    close() {
      if (closing) return closing;
      closing = new Promise<void>((resolve) => {
        // A client that does not answer the close frame in a second is cut off, and so is a
        // connection that never upgraded (silent, or headers half sent).
        const grace = setTimeout(() => {
          for (const conn of conns) conn.ws.terminate();
          server.closeAllConnections();
        }, 1_000);
        server.close(() => {
          clearTimeout(grace);
          resolve();
        });
      });
      for (const id of [...pending.keys()]) finish(id, { ok: false, error: INTERRUPTED }, false);
      for (const w of [...tabWaiters]) w(false);
      for (const conn of conns) {
        detach(conn);
        conn.ws.close(1001, 'the bridge is closing');
      }
      server.closeIdleConnections();
      return closing;
    },
  };
}
