import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserCommand } from '../src/open';
import {
  CONSENT_WAIT_MS,
  REOPEN_MS,
  TAB_WAIT_MS,
  createBrowserOpener,
  createTabOpener,
} from '../src/opener';
import { formatAgentLink } from '../src/protocol/agent-protocol';
import { FakeLink } from './fake-link';
import { TEST_CODE } from './helpers';

const LINK = formatAgentLink('https://app.jumperly.dev', TEST_CODE, 3110);

/** The settled value of `p`, or 'pending' (after letting microtasks run). */
async function peek<T>(p: Promise<T>): Promise<T | 'pending'> {
  return Promise.race([p, new Promise<'pending'>((r) => setImmediate(() => r('pending')))]);
}

describe('createTabOpener', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits 4 s for a tab, then 90 s for consent', () => {
    expect(TAB_WAIT_MS).toBe(4_000);
    expect(CONSENT_WAIT_MS).toBe(90_000);
  });

  it('a connected tab: connected at once, no open request', async () => {
    const link = new FakeLink();
    link.connected = true;
    const opener = createTabOpener({ link, url: LINK, noOpen: false });
    expect(await opener.ensureTab(new AbortController().signal)).toEqual({
      connected: true,
      link: LINK,
    });
    expect(link.openRequests).toBe(0);
  });

  it('a tab that comes within 4 s: connected, no open request', async () => {
    const link = new FakeLink();
    const opener = createTabOpener({ link, url: LINK, noOpen: false });
    const result = opener.ensureTab(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(await peek(result)).toBe('pending');
    link.connectTab();
    expect(await result).toEqual({ connected: true, link: LINK });
    expect(link.openRequests).toBe(0);
  });

  it('no tab in 4 s: one open request, then 90 s for consent', async () => {
    const link = new FakeLink();
    const opener = createTabOpener({ link, url: LINK, noOpen: false });
    const result = opener.ensureTab(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(link.openRequests).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(link.openRequests).toBe(1);
    await vi.advanceTimersByTimeAsync(89_999);
    expect(await peek(result)).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ connected: false, link: LINK });
    expect(link.openRequests).toBe(1);
  });

  it('consent within the 90 s: connected', async () => {
    const link = new FakeLink();
    const opener = createTabOpener({ link, url: LINK, noOpen: false });
    const result = opener.ensureTab(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(4_000 + 30_000);
    link.connectTab();
    expect(await result).toEqual({ connected: true, link: LINK });
    expect(link.openRequests).toBe(1);
  });

  it('noOpen: not connected right after the 4 s, no open request', async () => {
    const link = new FakeLink();
    const opener = createTabOpener({ link, url: LINK, noOpen: true });
    const result = opener.ensureTab(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(await peek(result)).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ connected: false, link: LINK });
    expect(link.openRequests).toBe(0);
  });

  it('an abort during the first wait ends it at once, without an open request', async () => {
    const link = new FakeLink();
    const opener = createTabOpener({ link, url: LINK, noOpen: false });
    const abort = new AbortController();
    const result = opener.ensureTab(abort.signal);
    await vi.advanceTimersByTimeAsync(1_000);
    abort.abort();
    expect(await result).toEqual({ connected: false, link: LINK });
    expect(link.openRequests).toBe(0);
  });

  it('an abort during the wait for consent ends it at once', async () => {
    const link = new FakeLink();
    const opener = createTabOpener({ link, url: LINK, noOpen: false });
    const abort = new AbortController();
    const result = opener.ensureTab(abort.signal);
    await vi.advanceTimersByTimeAsync(10_000);
    abort.abort();
    expect(await result).toEqual({ connected: false, link: LINK });
    expect(link.openRequests).toBe(1);
  });

  it('an aborted signal: not connected, nothing waited for or opened', async () => {
    const link = new FakeLink();
    const opener = createTabOpener({ link, url: LINK, noOpen: false });
    const abort = new AbortController();
    abort.abort();
    expect(await opener.ensureTab(abort.signal)).toEqual({ connected: false, link: LINK });
    expect(link.openRequests).toBe(0);
  });

  it('takes other waits', async () => {
    const link = new FakeLink();
    const opener = createTabOpener({
      link,
      url: LINK,
      noOpen: false,
      waits: { tabMs: 10, consentMs: 20 },
    });
    const result = opener.ensureTab(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(30);
    expect(await result).toEqual({ connected: false, link: LINK });
    expect(link.openRequests).toBe(1);
  });
});

describe('createBrowserOpener', () => {
  it('opens the link at most once in 2 minutes', () => {
    expect(REOPEN_MS).toBe(120_000);
    let now = 1_000_000;
    const open = vi.fn();
    const request = createBrowserOpener({ url: LINK, open, now: () => now });
    request();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenLastCalledWith(LINK);
    now += 119_999;
    request();
    expect(open).toHaveBeenCalledTimes(1);
    now += 1;
    request();
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenLastCalledWith(LINK);
    now += 60_000;
    request();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('takes another interval', () => {
    let now = 0;
    const open = vi.fn();
    const request = createBrowserOpener({ url: LINK, open, now: () => now, reopenMs: 10 });
    request();
    now = 9;
    request();
    now = 10;
    request();
    expect(open).toHaveBeenCalledTimes(2);
  });
});

describe('openInBrowser', () => {
  it('starts the system opener with the link as one argument, no shell', () => {
    const url = 'https://app.jumperly.dev/#agent=ABC&calc';
    expect(browserCommand('win32', url)).toEqual({
      command: 'rundll32',
      args: ['url.dll,FileProtocolHandler', url],
    });
    expect(browserCommand('darwin', url)).toEqual({ command: 'open', args: [url] });
    expect(browserCommand('linux', url)).toEqual({ command: 'xdg-open', args: [url] });
    expect(browserCommand('freebsd', url)).toEqual({ command: 'xdg-open', args: [url] });
  });
});
