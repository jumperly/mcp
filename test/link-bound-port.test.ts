import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorLink } from '../src/hub';
import { GONE_TRIES, createEditorLink } from '../src/link';
import { TEST_CODE, TEST_ORIGIN, closeAll, freePort } from './helpers';

/**
 * A port some socket has bound without listening: Node cannot build one, so `startHub` plays it
 * (listen fails with EADDRINUSE) while the peer's dial finds nobody (a real ECONNREFUSED).
 */
const port = vi.hoisted(() => ({ bound: true, listens: 0 }));

vi.mock('../src/hub', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/hub')>();
  return {
    ...real,
    startHub: (opts: Parameters<typeof real.startHub>[0]) => {
      port.listens += 1;
      if (!port.bound) return real.startHub(opts);
      const err = new Error(`listen EADDRINUSE: address already in use 127.0.0.1:${opts.port}`);
      return Promise.reject(Object.assign(err, { code: 'EADDRINUSE' }));
    },
  };
});

const never = new AbortController().signal;
const links: EditorLink[] = [];

afterEach(async () => {
  await Promise.all(links.splice(0).map((l) => l.close()));
  await closeAll();
  port.bound = true;
  port.listens = 0;
});

describe('createEditorLink: a port bound but not listening', () => {
  it(`gives the advice after ${GONE_TRIES} refusals in a row instead of retrying forever`, async () => {
    const number = await freePort();
    const lines: string[] = [];
    const link = await createEditorLink({
      port: number,
      code: TEST_CODE,
      origins: [TEST_ORIGIN],
      onOpenRequest: () => {},
      log: (line) => lines.push(line),
      retry: { minMs: 10, maxMs: 10, foreignMs: 60_000 },
    });
    links.push(link);
    // The first refusal may be a hub that just went away: no advice yet.
    expect(link.problem?.()).toBeNull();
    await vi.waitFor(() => expect(link.problem?.()).toContain('JUMPERLY_MCP_PORT'));
    expect(port.listens).toBe(GONE_TRIES);
    expect(link.problem?.()).toContain(String(number));
    expect(await link.call('get_status', {}, never)).toEqual({
      ok: false,
      error: link.problem?.(),
    });
    expect(await link.waitForTab(5_000, never)).toBe(false);
    expect(lines.filter((l) => l.includes('JUMPERLY_MCP_PORT'))).toHaveLength(1);
  });
});
