import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

import { browserCommand, openInBrowser } from '../src/open';

const LINK = 'https://app.jumperly.dev/#agent=ABCDEFGHJKLMNPQRSTUVWXYZ23@3110';

/** A child process that only emits what the test tells it to. */
function fakeChild() {
  return Object.assign(new EventEmitter(), { unref: vi.fn() });
}

afterEach(() => {
  spawn.mockReset();
});

describe('openInBrowser', () => {
  it('runs the platform opener detached, without a shell, the link as one argument', () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    openInBrowser(LINK);
    const { command, args } = browserCommand(process.platform, LINK);
    expect(spawn).toHaveBeenCalledWith(command, args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
    });
    expect(child.unref).toHaveBeenCalled();
  });

  it('a launch that fails writes one line to the log and does not throw', () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    const lines: string[] = [];
    openInBrowser(LINK, (line) => lines.push(line));
    expect(() =>
      child.emit('error', Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' })),
    ).not.toThrow();
    expect(lines).toEqual([expect.stringContaining('spawn xdg-open ENOENT')]);
    expect(lines[0]).toMatch(/browser/);
    // The pairing code stays out of the log.
    expect(lines[0]).not.toContain('ABCDEFGHJKLMNPQRSTUVWXYZ23');
  });

  it('without a log a failed launch is silent; a spawn that throws is logged too', () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    openInBrowser(LINK);
    expect(() => child.emit('error', new Error('spawn open ENOENT'))).not.toThrow();

    spawn.mockImplementation(() => {
      throw new TypeError('bad arguments');
    });
    const lines: string[] = [];
    expect(() => openInBrowser(LINK, (line) => lines.push(line))).not.toThrow();
    expect(lines).toEqual([expect.stringContaining('bad arguments')]);
  });
});
