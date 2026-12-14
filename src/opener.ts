import type { EditorLink } from './hub';

/** A tab with the bridge turned on knocks every 3 s: this long covers one knock. */
export const TAB_WAIT_MS = 4_000;
/** How long the person has to allow the connection after the pairing link opened. */
export const CONSENT_WAIT_MS = 90_000;
/** The pairing link opens in the browser at most once in this long. */
export const REOPEN_MS = 120_000;

/**
 * Opens the pairing link in the browser, at most once in `reopenMs` (2 min). The hub's
 * `onOpenRequest`: it serves its own calls and its peers' `open` requests alike.
 */
export function createBrowserOpener(deps: {
  url: string;
  open: (url: string) => void;
  now: () => number;
  reopenMs?: number;
}): () => void {
  const reopenMs = deps.reopenMs ?? REOPEN_MS;
  let last: number | undefined;
  return () => {
    const now = deps.now();
    if (last !== undefined && now - last < reopenMs) return;
    last = now;
    deps.open(deps.url);
  };
}

export interface TabOpener {
  /** Gets an editor tab connected if it can; `link` is the pairing link either way. */
  ensureTab(signal: AbortSignal): Promise<{ connected: boolean; link: string }>;
}

/**
 * Waits `tabMs` (4 s) for a tab, then `link.requestOpen()` and `consentMs` (90 s) more; with
 * `noOpen` stops after the first wait. An abort ends the wait at once, not connected.
 */
export function createTabOpener(deps: {
  link: EditorLink;
  url: string;
  noOpen: boolean;
  waits?: { tabMs: number; consentMs: number };
}): TabOpener {
  const waits = deps.waits ?? { tabMs: TAB_WAIT_MS, consentMs: CONSENT_WAIT_MS };
  const state = (connected: boolean) => ({ connected, link: deps.url });
  return {
    async ensureTab(signal) {
      if (deps.link.tabConnected()) return state(true);
      if (await deps.link.waitForTab(waits.tabMs, signal)) return state(true);
      if (deps.noOpen || signal.aborted) return state(false);
      deps.link.requestOpen();
      return state(await deps.link.waitForTab(waits.consentMs, signal));
    },
  };
}
