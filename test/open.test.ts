import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));
/** The bytes the next page names are made of; null for random ones. */
const nameBytes = vi.hoisted(() => ({ fixed: null as Buffer | null }));
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  return { ...real, randomBytes: (size: number) => nameBytes.fixed ?? real.randomBytes(size) };
});

import { PAGE_KEEP_MS, browserCommand, launchPage, openInBrowser } from '../src/open';
import { CONSENT_WAIT_MS } from '../src/opener';

const CODE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23';
const LINK = `https://app.jumperly.dev/#agent=${CODE}@3110`;
const SPAWN_OPTIONS = { detached: true, stdio: 'ignore', shell: false, windowsHide: true };

/** A child process that only emits what the test tells it to. */
function fakeChild() {
  return Object.assign(new EventEmitter(), { unref: vi.fn() });
}

/** The arguments of the one launch so far, as one text. */
const launched = (): string => JSON.stringify(spawn.mock.calls[0]);
/** The file the one launch so far was given. */
const pageOf = (): string => (spawn.mock.calls[0]?.[1] as string[])[0] as string;

let dir: string;
let exitListeners: NodeJS.ExitListener[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jumperly-open-test-'));
  spawn.mockReturnValue(fakeChild());
  exitListeners = process.listeners('exit');
});

afterEach(() => {
  // A page still on the disk has its removal waiting for the process to end: run it now.
  for (const fn of process.listeners('exit')) if (!exitListeners.includes(fn)) fn(0);
  vi.useRealTimers();
  spawn.mockReset();
  nameBytes.fixed = null;
  rmSync(dir, { recursive: true, force: true });
});

describe('browserCommand', () => {
  it('names the system opener and gives it the target as one argument', () => {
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

describe('launchPage', () => {
  it('takes the browser to the link: by script, by refresh without scripts, by a link to click', () => {
    const page = launchPage(LINK);
    expect(page).toContain(`location.replace(${JSON.stringify(LINK)})`);
    expect(page).toContain(`<meta http-equiv="refresh" content="0;url=${LINK}">`);
    expect(page).toContain(`<a href="${LINK}">`);
  });

  it('a link with markup characters stays text, in the script and in the attributes', () => {
    const page = launchPage('https://example.test/a"b<c>&d\'e</script>/#agent=X');
    expect(page).not.toContain('</script>/');
    expect(page).not.toContain('a"b');
    expect(page).toContain('a&quot;b&lt;c&gt;&amp;d&#39;e');
    expect(page).toContain('a\\"b\\u003cc>&d\'e\\u003c/script>');
  });
});

describe('openInBrowser on Windows', () => {
  it('gives the link to the opener: other accounts cannot read a command line there', () => {
    openInBrowser(LINK, { dir, platform: 'win32' });
    expect(spawn).toHaveBeenCalledWith(
      'rundll32',
      ['url.dll,FileProtocolHandler', LINK],
      SPAWN_OPTIONS,
    );
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe.each(['linux', 'darwin', 'freebsd'] as const)('openInBrowser on %s', (platform) => {
  it('keeps the pairing code out of the command line: the opener gets a private page', () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    openInBrowser(LINK, { dir, platform });

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]?.[0]).toBe(platform === 'darwin' ? 'open' : 'xdg-open');
    expect(spawn.mock.calls[0]?.[2]).toEqual(SPAWN_OPTIONS);
    expect(child.unref).toHaveBeenCalled();
    expect(launched()).not.toContain(CODE);
    expect(launched()).not.toContain('agent=');

    const page = pageOf();
    expect(spawn.mock.calls[0]?.[1]).toEqual([page]);
    expect(dirname(page)).toBe(dir);
    // Not a hidden file: a confined browser (snap) reads only the visible files of the home.
    expect(page.slice(dir.length + 1)).toMatch(/^jumperly-open-[0-9a-f]{16}\.html$/);
    expect(readFileSync(page, 'utf8')).toBe(launchPage(LINK));
  });

  it('every launch has a page of its own name', () => {
    openInBrowser(LINK, { dir, platform });
    openInBrowser(LINK, { dir, platform });
    const [first, second] = spawn.mock.calls.map((call) => (call[1] as string[])[0]);
    expect(first).not.toBe(second);
  });

  it('removes the page after PAGE_KEEP_MS, once the browser has read it', () => {
    vi.useFakeTimers();
    openInBrowser(LINK, { dir, platform });
    const page = pageOf();
    vi.advanceTimersByTime(PAGE_KEEP_MS - 1);
    expect(existsSync(page)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(existsSync(page)).toBe(false);
  });

  it('removes the page when the process ends first, and leaves no exit listener behind', () => {
    vi.useFakeTimers();
    const before = process.listeners('exit');
    openInBrowser(LINK, { dir, platform });
    const page = pageOf();
    const added = process.listeners('exit').filter((fn) => !before.includes(fn));
    expect(added).toHaveLength(1);
    (added[0] as () => void)();
    expect(existsSync(page)).toBe(false);
    expect(process.listeners('exit')).toEqual(before);
    // The timer that follows finds nothing to remove.
    expect(() => vi.advanceTimersByTime(PAGE_KEEP_MS)).not.toThrow();
  });

  it('the timer leaves no exit listener behind either', () => {
    vi.useFakeTimers();
    const before = process.listeners('exit');
    openInBrowser(LINK, { dir, platform });
    vi.advanceTimersByTime(PAGE_KEEP_MS);
    expect(process.listeners('exit')).toEqual(before);
  });

  it('a launch that fails removes the page at once and writes one line without the code', () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    const lines: string[] = [];
    openInBrowser(LINK, { dir, platform, log: (line) => lines.push(line) });
    const page = pageOf();
    expect(() =>
      child.emit('error', Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' })),
    ).not.toThrow();
    expect(existsSync(page)).toBe(false);
    expect(lines).toEqual([expect.stringContaining('spawn xdg-open ENOENT')]);
    expect(lines[0]).toMatch(/browser/);
    expect(lines[0]).not.toContain(CODE);
  });

  it('a spawn that throws is logged and leaves no page', () => {
    spawn.mockImplementation(() => {
      throw new TypeError('bad arguments');
    });
    const lines: string[] = [];
    expect(() =>
      openInBrowser(LINK, { dir, platform, log: (line) => lines.push(line) }),
    ).not.toThrow();
    expect(lines).toEqual([expect.stringContaining('bad arguments')]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('a page that cannot be written means no launch: the link never falls back to the command line', () => {
    const lines: string[] = [];
    const missing = join(dir, 'no-such-directory');
    expect(() =>
      openInBrowser(LINK, { dir: missing, platform, log: (line) => lines.push(line) }),
    ).not.toThrow();
    expect(spawn).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/browser/);
    expect(lines[0]).not.toContain(CODE);
  });

  it('a name that is taken is never written through: no launch, the file stays as it was', () => {
    nameBytes.fixed = Buffer.from('0123456789abcdef', 'hex');
    const taken = join(dir, 'jumperly-open-0123456789abcdef.html');
    writeFileSync(taken, 'theirs');
    const lines: string[] = [];
    openInBrowser(LINK, { dir, platform, log: (line) => lines.push(line) });
    expect(spawn).not.toHaveBeenCalled();
    expect(readFileSync(taken, 'utf8')).toBe('theirs');
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(CODE);
  });

  it('a directory that is not absolute (an empty HOME) means no launch and no page elsewhere', () => {
    const here = () =>
      readdirSync(process.cwd()).filter((name) => name.startsWith('jumperly-open-'));
    const before = here();
    const lines: string[] = [];
    openInBrowser(LINK, { dir: '', platform, log: (line) => lines.push(line) });
    expect(spawn).not.toHaveBeenCalled();
    expect(here()).toEqual(before);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/browser/);
    expect(lines[0]).not.toContain(CODE);
  });

  it('without a log a failed launch is silent', () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    openInBrowser(LINK, { dir, platform });
    expect(() => child.emit('error', new Error('spawn open ENOENT'))).not.toThrow();
    expect(() => openInBrowser(LINK, { dir: join(dir, 'missing'), platform })).not.toThrow();
  });

  it('sweeps the pages a killed process left, and only those', () => {
    const old = new Date(Date.now() - PAGE_KEEP_MS - 1_000);
    const stale = join(dir, 'jumperly-open-0123456789abcdef.html');
    const fresh = join(dir, 'jumperly-open-fedcba9876543210.html');
    const other = join(dir, 'jumperly-open-notes.html');
    for (const file of [stale, fresh, other]) writeFileSync(file, 'x');
    utimesSync(stale, old, old);
    utimesSync(other, old, old);

    openInBrowser(LINK, { dir, platform });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(pageOf())).toBe(true);
  });
});

describe('the launch page file', () => {
  it('stays for as long as the bridge waits for the consent: a slow browser still finds it', () => {
    expect(PAGE_KEEP_MS).toBeGreaterThanOrEqual(CONSENT_WAIT_MS);
  });

  it.skipIf(process.platform === 'win32')(
    'is readable by its user only (0600), whatever the umask',
    () => {
      const umask = process.umask(0);
      try {
        openInBrowser(LINK, { dir, platform: 'linux' });
        expect(statSync(pageOf()).mode & 0o777).toBe(0o600);
      } finally {
        process.umask(umask);
      }
    },
  );
});
