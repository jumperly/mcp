import {
  type EditorLink,
  type Hub,
  type HubTimers,
  INTERRUPTED,
  type LinkChange,
  NoTabError,
  type ToolOutcome,
  encodeCall,
  notifyListeners,
  startHub,
  waitAmong,
} from './hub';
import { ForeignHubError, HubGoneError, type PeerLink, connectPeer } from './peer';
import type { AgentToolsFile } from './protocol/agent-protocol';

/**
 * The pause before a peer tries to take the port of a hub that went away, picked at random in this
 * range so that the peers take turns: the first one becomes the hub, the others join it.
 */
export const SWAP_RETRY = { minMs: 200, maxMs: 600 };
/** While another program holds the port, the link tries to take it again this often. */
export const FOREIGN_RETRY_MS = 5_000;
/**
 * Tries in a row in which the port was taken but its hub seemed to be going away (nobody accepted
 * the connection, or the handshake was cut short) before the link counts the port as held by
 * another program: a bridge that exits frees it within a try or two.
 */
export const GONE_TRIES = 5;

/** What a call tells the agent while the bridge cannot use its port; `also` adds a sentence. */
export function portUnavailableText(port: number, why: string, also?: string): string {
  return [
    `The Jumperly bridge cannot use port ${port} on 127.0.0.1: ${why}. Set JUMPERLY_MCP_PORT to`,
    "a free port (1024-65535) in this MCP server's environment and restart it; the pairing link",
    'then carries that port.',
    ...(also ? [also] : []),
  ].join(' ');
}

/** A bridge of another code on the port is most likely an older session after `--new-code`. */
const NEW_CODE_HINT =
  'If the pairing code was replaced with --new-code, restarting the other agent sessions also ' +
  'helps: an older bridge may hold the port with the old code.';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * A hub when the port is free, else a peer of the hub that holds it; swaps roles when that hub goes
 * away. One object for the life of the process: a call in flight when the role changes ends with
 * the interrupted error, a wait for the tab goes on across the change, the last tool list stays.
 * When a program other than a bridge of this code holds the port, calls fail with the advice to
 * set `JUMPERLY_MCP_PORT` (and `problem()` gives it) and the link tries again every `foreignMs`
 * (5 s).
 */
export async function createEditorLink(opts: {
  port: number;
  code: string;
  origins: string[];
  onOpenRequest: () => void;
  retry?: { minMs: number; maxMs: number; foreignMs?: number };
  timers?: Partial<HubTimers>;
  log?: (line: string) => void;
}): Promise<EditorLink> {
  const retry = { ...SWAP_RETRY, foreignMs: FOREIGN_RETRY_MS, ...opts.retry };
  const log = (line: string) => opts.log?.(line);
  const listeners = new Set<(what: LinkChange) => void>();
  const tabWaiters = new Set<(connected: boolean) => void>();
  /** The role in service: the hub, a peer, or none between roles. */
  let current: Hub | PeerLink | null = null;
  let unsubscribe = () => {};
  /** Set while the port is held by a program that is not a bridge of this code: what calls get. */
  let unavailable: string | null = null;
  /** The tries in a row the port's hub seemed to be going away (see `GONE_TRIES`). */
  let gone = 0;
  let lastTools: AgentToolsFile | null = null;
  let tabShown = false;
  /** A `requestOpen` that came between roles: the next role gets it. */
  let openPending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempting: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  /** Brings the tab state and the list up to the role in service; tells what changed. */
  function sync(): void {
    const tools = current?.tools() ?? null;
    if (tools && JSON.stringify(tools) !== JSON.stringify(lastTools)) {
      lastTools = tools;
      notifyListeners(listeners, 'tools', log);
    }
    const tab = current?.tabConnected() ?? false;
    if (tab !== tabShown) {
      tabShown = tab;
      notifyListeners(listeners, 'tab', log);
    }
    if (tab) for (const w of [...tabWaiters]) w(true);
  }

  function adopt(role: Hub | PeerLink): void {
    current = role;
    unavailable = null;
    gone = 0;
    unsubscribe = role.onChange(sync);
    sync();
    if (openPending) {
      openPending = false;
      role.requestOpen();
    }
  }

  function schedule(ms: number): void {
    if (closing) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      attempting = attempt().finally(() => {
        attempting = undefined;
      });
    }, ms);
  }

  const swapPause = () => retry.minMs + Math.random() * (retry.maxMs - retry.minMs);

  function blocked(why: string, also?: string): void {
    const text = portUnavailableText(opts.port, why, also);
    if (text !== unavailable) log(text);
    unavailable = text;
    openPending = false;
    for (const w of [...tabWaiters]) w(false);
    schedule(retry.foreignMs);
  }

  /** The port's hub seems to be going away: try again after the swap pause, unless it lasts. */
  function hubGone(why: string): void {
    gone += 1;
    if (gone < GONE_TRIES) schedule(swapPause());
    else blocked(why);
  }

  /** Takes the port, or joins the hub that holds it; on failure plans the next try. */
  async function attempt(): Promise<void> {
    if (closing) return;
    let hub: Hub | undefined;
    try {
      hub = await startHub({
        port: opts.port,
        code: opts.code,
        origins: opts.origins,
        onOpenRequest: opts.onOpenRequest,
        ...(opts.timers ? { timers: opts.timers } : {}),
        log,
      });
    } catch (err) {
      if (closing) return;
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
        gone = 0;
        blocked(`it cannot be listened on (${message(err)})`);
        return;
      }
    }
    if (hub) {
      if (closing) await hub.close();
      else adopt(hub);
      return;
    }
    let peer: PeerLink;
    try {
      peer = await connectPeer({
        port: opts.port,
        code: opts.code,
        ...(opts.timers ? { timers: opts.timers } : {}),
        log,
      });
    } catch (err) {
      if (closing) return;
      // The hub went away between the two steps (or a socket holds the port without listening).
      if ((err as NodeJS.ErrnoException).code === 'ECONNREFUSED')
        hubGone('it is taken, but no program accepts connections on it');
      // A hub that is closing ended the handshake.
      else if (err instanceof HubGoneError)
        hubGone(`the program on it ends every connection (${message(err)})`);
      else {
        gone = 0;
        if (err instanceof ForeignHubError)
          blocked(
            'another program holds it (not a Jumperly bridge with this pairing code)',
            NEW_CODE_HINT,
          );
        else blocked(`another program holds it (${message(err)})`);
      }
      return;
    }
    if (closing) {
      await peer.close();
      return;
    }
    adopt(peer);
    peer.onClose(() => {
      if (current !== peer) return;
      unsubscribe();
      current = null;
      sync();
      schedule(swapPause());
    });
  }

  const link: EditorLink = {
    tabConnected: () => current?.tabConnected() ?? false,

    tools: () => current?.tools() ?? lastTools,

    call(tool, args, signal): Promise<ToolOutcome> {
      if (current) return current.call(tool, args, signal);
      // Between roles a call fails as the hub would fail it: bad arguments say so, no tab is
      // `NoTabError` (the caller waits for the tab, which comes back to the next hub).
      const encoded = encodeCall('-', tool, args);
      if (!encoded.ok) return Promise.resolve({ ok: false, error: encoded.error });
      if (unavailable) return Promise.resolve({ ok: false, error: unavailable });
      if (closing) return Promise.resolve({ ok: false, error: INTERRUPTED });
      return Promise.reject(new NoTabError());
    },

    waitForTab(ms, signal) {
      if (link.tabConnected()) return Promise.resolve(true);
      // No tab can come while another program holds the port.
      if (closing || unavailable) return Promise.resolve(false);
      return waitAmong(tabWaiters, ms, signal);
    },

    requestOpen() {
      // A peer whose hub is closing cannot send it (false): the next role does.
      if (current && current.requestOpen() !== false) return;
      // The pairing link would lead the tab to the program that holds the port.
      if (!unavailable && !closing) openPending = true;
    },

    problem: () => unavailable,

    onChange(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },

    close() {
      if (closing) return closing;
      closing = (async () => {
        clearTimeout(timer);
        for (const w of [...tabWaiters]) w(false);
        // An attempt under way closes what it gets.
        await attempting;
        const role = current;
        unsubscribe();
        current = null;
        await role?.close();
      })();
      return closing;
    },
  };

  attempting = attempt().finally(() => {
    attempting = undefined;
  });
  await attempting;
  return link;
}
