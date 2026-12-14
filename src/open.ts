import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

/**
 * The program that opens `target` (a link or a file) in the default browser and its arguments. No
 * shell is involved: the target reaches the program as one argument whatever characters it holds
 * (`&` included).
 */
export function browserCommand(
  platform: NodeJS.Platform,
  target: string,
): { command: string; args: string[] } {
  if (platform === 'win32')
    return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', target] };
  if (platform === 'darwin') return { command: 'open', args: [target] };
  return { command: 'xdg-open', args: [target] };
}

/**
 * How long a launch page stays on the disk: longer than the bridge waits for the consent, so a
 * browser that takes that long to start still finds it. The page is no more exposed than the code
 * file, which is kept for good with the same rights.
 */
export const PAGE_KEEP_MS = 120_000;

/** A launch page's name. Not a hidden file: a confined browser (snap) reads only visible ones. */
const PAGE_RE = /^jumperly-open-[0-9a-f]{16}\.html$/;

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * The page that takes the browser to `url`: by script (the page leaves no entry in the history),
 * by a refresh where scripts are off, by a link to click where neither works.
 */
export function launchPage(url: string): string {
  const attr = url.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] as string);
  const js = JSON.stringify(url).replace(/</g, '\\u003c');
  return [
    '<!doctype html>',
    '<meta charset="utf-8">',
    '<title>Jumperly</title>',
    `<script>location.replace(${js})</script>`,
    `<noscript><meta http-equiv="refresh" content="0;url=${attr}"></noscript>`,
    `<p><a href="${attr}">Open the Jumperly editor</a></p>`,
    '',
  ].join('\n');
}

/**
 * Removes the launch pages of `dir` older than `keepMs`: those a process left when it was killed
 * (a signal ends it without the `exit` event).
 */
export function sweepPages(dir: string, keepMs: number = PAGE_KEEP_MS): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!PAGE_RE.test(name)) continue;
    const file = join(dir, name);
    try {
      if (Date.now() - statSync(file).mtimeMs > keepMs) rmSync(file, { force: true });
    } catch {
      // Gone already, or not this user's file.
    }
  }
}

/**
 * Writes the launch page of `url` into `dir`, readable by its user only (0600), under a new random
 * name (an existing file or link of that name is never written through). `remove` deletes it; it
 * also runs by itself after `keepMs` and when the process ends.
 */
function writePage(url: string, dir: string, keepMs: number): { file: string; remove: () => void } {
  // An empty HOME gives an empty home directory: the page would land in the working directory.
  if (!isAbsolute(dir)) throw new Error(`no home directory for the launch page ("${dir}")`);
  const file = join(dir, `jumperly-open-${randomBytes(8).toString('hex')}.html`);
  writeFileSync(file, launchPage(url), { flag: 'wx', mode: 0o600 });
  const remove = () => {
    clearTimeout(timer);
    process.off('exit', remove);
    try {
      rmSync(file, { force: true });
    } catch {
      // Held open by another program: the next launch sweeps it.
    }
  };
  const timer = setTimeout(remove, keepMs);
  timer.unref();
  process.once('exit', remove);
  return { file, remove };
}

export interface OpenOptions {
  /**
   * Where the launch page is written: the home directory. A confined browser (a snap package) reads
   * only the visible files of the home, so neither a hidden directory nor the temporary one works.
   */
  dir: string;
  /** Hears of a launch that failed: one line, without the link. */
  log?: (line: string) => void;
  platform?: NodeJS.Platform;
  keepMs?: number;
}

/**
 * Opens `url` in the default browser, detached from this process.
 *
 * The link holds the pairing code, and outside Windows the command line of a process is readable by
 * every user of the machine (`ps`, `/proc/<pid>/cmdline`). So the opener is not given the link: it
 * gets a page only this user can read, which takes the browser to the link and is removed after
 * `keepMs`. On Windows an account without administrator rights cannot read the command line of
 * another account's process, and a file would open in whatever program `.html` belongs to: the link
 * goes to the opener as it is.
 *
 * A failure (no opener on the machine, a page that cannot be written) is one line in `log`, nothing
 * more: the agent's error text carries the link for the person to open by hand. The line names the
 * program or the file, not the link. A page that cannot be written never falls back to the link on
 * the command line.
 */
export function openInBrowser(url: string, opts: OpenOptions): void {
  const platform = opts.platform ?? process.platform;
  const failed = (what: string, err: unknown) =>
    opts.log?.(
      `cannot open the browser${what}: ${err instanceof Error ? err.message : String(err)}`,
    );

  let target = url;
  let remove = () => {};
  if (platform !== 'win32') {
    const keepMs = opts.keepMs ?? PAGE_KEEP_MS;
    sweepPages(opts.dir, keepMs);
    try {
      ({ file: target, remove } = writePage(url, opts.dir, keepMs));
    } catch (err) {
      failed('', err);
      return;
    }
  }

  const { command, args } = browserCommand(platform, target);
  const notStarted = (err: unknown) => {
    remove();
    failed(` with ${command}`, err);
  };
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
    });
    child.on('error', notStarted);
    child.unref();
  } catch (err) {
    // spawn throws synchronously only for bad arguments; nothing to do but go without a browser.
    notStarted(err);
  }
}
