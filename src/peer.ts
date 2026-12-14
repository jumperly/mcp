import WebSocket, { type RawData } from 'ws';
import {
  CANCELLED,
  DEFAULT_HUB_TIMERS,
  type EditorLink,
  type HubTimers,
  INTERRUPTED,
  type LinkChange,
  NO_TAB,
  NoTabError,
  type ToolOutcome,
  encodeCall,
  notifyListeners,
  waitAmong,
} from './hub';
import { proofMatches, proofOf, randomNonce } from './proof';
import {
  AGENT_FRAME_MAX,
  AGENT_PATH,
  AGENT_PROTOCOL_VERSION,
  AGENT_SUBPROTOCOL,
  type AgentFromHub,
  AgentFromHubSchema,
  type AgentToHub,
  type AgentToolsFile,
  clientProofInput,
  hubProofInput,
} from './protocol/agent-protocol';

/** The program on the port did not prove the pairing code: not a bridge of this code. */
export class ForeignHubError extends Error {
  constructor(message = 'the program on the port is not a Jumperly bridge with this pairing code') {
    super(message);
    this.name = 'ForeignHubError';
  }
}

/**
 * The program on the port ended the connection during the handshake the way a hub that is closing
 * does (close code 1001, or the connection dropped or reset): most likely a bridge that exits, so
 * the port is free again soon.
 */
export class HubGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HubGoneError';
  }
}

/** A bridge's way to the editor tab through the hub of another bridge process. */
export interface PeerLink extends EditorLink {
  /**
   * Sends `open` to the hub; false when the frame cannot go out (the link is ending, its socket
   * closing), so the caller can give the request to the next hub.
   */
  requestOpen(): boolean;
  /**
   * `fn` runs once when the link to the hub ends: the hub went away, the connection broke, or
   * `close()`. Calls in flight have their answer by then; a listener added later runs at once.
   */
  onClose(fn: () => void): void;
}

interface PendingCall {
  settle(outcome: ToolOutcome): void;
}

/**
 * Joins the hub on `127.0.0.1:<port>` as a peer: checks the hub's proof against the port it
 * dialed before proving the code itself, then relays its calls through the hub. Resolves once the
 * hub has told the tab state (it sends `tools`, when it has a list, and `tab` right after `ready`).
 * Rejects `ForeignHubError` when the hub's proof is wrong (no proof of this side is sent then);
 * any other failure rejects with its error (`code` `ECONNREFUSED` when nobody listens).
 */
export function connectPeer(opts: {
  port: number;
  code: string;
  timers?: Partial<HubTimers>;
  log?: (line: string) => void;
}): Promise<PeerLink> {
  const timers: HubTimers = { ...DEFAULT_HUB_TIMERS, ...opts.timers };
  const log = (line: string) => opts.log?.(`peer: ${line}`);
  const nonce = randomNonce();
  const pending = new Map<string, PendingCall>();
  const listeners = new Set<(what: LinkChange) => void>();
  const tabWaiters = new Set<(connected: boolean) => void>();
  const closeListeners: Array<() => void> = [];
  let phase: 'hello' | 'auth' | 'ready' | 'closed' = 'hello';
  let tab = false;
  let toolsFile: AgentToolsFile | null = null;
  let seq = 0;
  let ping: ReturnType<typeof setInterval> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;

  const ws = new WebSocket(`ws://127.0.0.1:${opts.port}${AGENT_PATH}`, [AGENT_SUBPROTOCOL], {
    maxPayload: AGENT_FRAME_MAX,
  });

  function send(frame: AgentToHub): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
  }

  function changed(what: LinkChange): void {
    if (what === 'tab' && tab) for (const w of [...tabWaiters]) w(true);
    notifyListeners(listeners, what, log);
  }

  /** The link is over (once): calls in flight are interrupted, then the close listeners run. */
  function ended(): void {
    if (phase === 'closed') return;
    phase = 'closed';
    clearInterval(ping);
    clearTimeout(silence);
    for (const [id, call] of [...pending]) {
      pending.delete(id);
      call.settle({ ok: false, error: INTERRUPTED });
    }
    for (const w of [...tabWaiters]) w(false);
    if (tab) {
      tab = false;
      changed('tab');
    }
    for (const fn of closeListeners.splice(0)) fn();
  }

  /** Closes with 1008: a frame its schema rejects, or one out of turn. */
  function violate(reason: string): void {
    log(`closed the link to the hub: ${reason}`);
    ended();
    ws.close(1008, reason);
  }

  /** A text frame of the protocol, or undefined for anything else. */
  function parse(data: RawData, isBinary: boolean): AgentFromHub | undefined {
    if (isBinary) return undefined;
    try {
      const parsed = AgentFromHubSchema.safeParse(JSON.parse((data as Buffer).toString('utf8')));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  function onResult(frame: Extract<AgentFromHub, { t: 'result' }>): void {
    const call = pending.get(frame.id);
    if (!call) return; // cancelled
    pending.delete(frame.id);
    call.settle(
      frame.ok ? { ok: true, content: frame.content } : { ok: false, error: frame.error },
    );
  }

  const link: PeerLink = {
    tabConnected: () => tab,

    tools: () => toolsFile,

    call(tool, args, signal) {
      const id = `p${(++seq).toString(36)}`;
      const encoded = encodeCall(id, tool, args);
      if (!encoded.ok) return Promise.resolve({ ok: false, error: encoded.error });
      if (phase !== 'ready') return Promise.resolve({ ok: false, error: INTERRUPTED });
      if (signal.aborted) return Promise.resolve({ ok: false, error: CANCELLED });
      return new Promise<ToolOutcome>((resolve, reject) => {
        const onAbort = () => {
          if (!pending.delete(id)) return;
          send({ t: 'cancel', id });
          resolve({ ok: false, error: CANCELLED });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        pending.set(id, {
          settle(outcome) {
            signal.removeEventListener('abort', onAbort);
            // The hub had no tab: the same answer the hub's own link gives, so the caller can get
            // one (the hub.ts `EditorLink.call` contract).
            if (!outcome.ok && outcome.error === NO_TAB) reject(new NoTabError());
            else resolve(outcome);
          },
        });
        ws.send(encoded.text);
      });
    },

    waitForTab(ms, signal) {
      if (tab) return Promise.resolve(true);
      if (phase === 'closed') return Promise.resolve(false);
      return waitAmong(tabWaiters, ms, signal);
    },

    requestOpen() {
      // A hub that is closing has sent its close frame: the socket takes no frame any more.
      if (phase !== 'ready' || ws.readyState !== WebSocket.OPEN) return false;
      send({ t: 'open' });
      return true;
    },

    onChange(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },

    onClose(fn) {
      if (phase === 'closed') queueMicrotask(fn);
      else closeListeners.push(fn);
    },

    close() {
      if (closing) return closing;
      closing = new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        const grace = setTimeout(() => ws.terminate(), 1_000);
        ws.once('close', () => {
          clearTimeout(grace);
          resolve();
        });
      });
      ended();
      ws.close(1000, 'the bridge is closing');
      return closing;
    },
  };

  return new Promise<PeerLink>((resolve, reject) => {
    /** `joined` once the caller has the link, `failed` once it has the error. */
    let outcome: 'pending' | 'joined' | 'failed' = 'pending';
    const handshake = setTimeout(
      () => fail(new Error(`no bridge handshake on port ${opts.port} in ${timers.helloMs} ms`)),
      timers.helloMs,
    );

    /** The handshake failed: the socket goes, the caller gets `err`. */
    function fail(err: Error): void {
      if (outcome !== 'pending') return;
      outcome = 'failed';
      clearTimeout(handshake);
      phase = 'closed';
      ws.terminate();
      reject(err);
    }

    function joined(): void {
      outcome = 'joined';
      clearTimeout(handshake);
      resolve(link);
    }

    function onFrame(frame: AgentFromHub): void {
      if (phase === 'hello') {
        if (frame.t !== 'challenge') {
          fail(new Error(`the hub sent ${frame.t} instead of challenge`));
          return;
        }
        // Checked with the port this side dialed: a proof made for another port does not pass.
        if (!proofMatches(opts.code, hubProofInput(opts.port, nonce), frame.proof)) {
          fail(new ForeignHubError());
          return;
        }
        phase = 'auth';
        send({ t: 'auth', proof: proofOf(opts.code, clientProofInput('peer', frame.nonce)) });
        return;
      }
      if (phase === 'auth') {
        if (frame.t === 'refused') fail(new Error(`the hub refused this bridge: ${frame.reason}`));
        else if (frame.t !== 'ready') fail(new Error(`the hub sent ${frame.t} instead of ready`));
        else {
          phase = 'ready';
          ping = setInterval(() => send({ t: 'ping' }), timers.pingMs);
          silence = setTimeout(() => {
            log('dropped a silent hub');
            ended();
            ws.terminate();
          }, timers.silenceMs);
        }
        return;
      }
      switch (frame.t) {
        case 'tools':
          toolsFile = frame.tools;
          if (outcome === 'joined') changed('tools');
          return;
        case 'tab':
          tab = frame.connected;
          if (outcome === 'joined') changed('tab');
          else joined();
          return;
        case 'result':
          if (outcome !== 'joined') break;
          onResult(frame);
          return;
        case 'ping':
          send({ t: 'pong' });
          return;
        case 'pong':
          return;
      }
      if (outcome === 'joined') violate(`${frame.t} from the hub`);
      else fail(new Error(`the hub sent ${frame.t} before the tab state`));
    }

    ws.on('open', () => send({ t: 'hello', v: AGENT_PROTOCOL_VERSION, role: 'peer', nonce }));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (phase === 'closed') return;
      const frame = parse(data, isBinary);
      if (!frame) {
        if (outcome === 'joined') violate('a frame outside the protocol');
        else fail(new Error('the program on the port does not speak the bridge protocol'));
        return;
      }
      silence?.refresh();
      onFrame(frame);
    });
    // After a failed handshake the socket's own end (the abort error, the close) is expected.
    ws.on('error', (err: NodeJS.ErrnoException) => {
      if (outcome === 'joined') log(`socket error: ${err.message}`);
      // A hub that is closing drops a connection it has not upgraded yet.
      else if (err.code === 'ECONNRESET')
        fail(new HubGoneError(`the connection was reset during the handshake (${err.message})`));
      else fail(err);
    });
    ws.on('close', (code) => {
      if (outcome === 'joined') ended();
      // 1001: the hub is going away; 1006: it dropped the connection without a close frame.
      else if (code === 1001 || code === 1006)
        fail(new HubGoneError(`the hub went away during the handshake (${code})`));
      else fail(new Error(`the hub closed the connection during the handshake (${code})`));
    });
  });
}
