import { randomBytes, randomInt } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { AGENT_CODE_ALPHABET, AGENT_CODE_LENGTH, AGENT_CODE_RE } from './protocol/agent-protocol';

/** A fresh pairing code: `AGENT_CODE_LENGTH` characters of `AGENT_CODE_ALPHABET` (130 bits). */
export function generateCode(): string {
  let code = '';
  for (let i = 0; i < AGENT_CODE_LENGTH; i++)
    code += AGENT_CODE_ALPHABET[randomInt(AGENT_CODE_ALPHABET.length)];
  return code;
}

/** The code saved in `file`, or undefined when there is no file or it holds no valid code. */
function readCode(file: string): string | undefined {
  try {
    const saved = (JSON.parse(readFileSync(file, 'utf8')) as { code?: unknown } | null)?.code;
    return typeof saved === 'string' && AGENT_CODE_RE.test(saved) ? saved : undefined;
  } catch {
    return undefined;
  }
}

const text = (code: string) => `${JSON.stringify({ code }, null, 2)}\n`;

const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;

/**
 * A saved file others may read (copied, or written by another tool) is made private again. POSIX
 * only: Windows has no such modes. A file of another user stays as it is: that user reads it anyway.
 */
function keepPrivate(file: string): void {
  if (process.platform === 'win32') return;
  try {
    if (statSync(file).mode & 0o077) chmodSync(file, 0o600);
  } catch {
    // Not this user's file: the code still works.
  }
}

/**
 * Puts the first code file in place unless one exists; false when another process was first. A
 * hard link of the complete temporary file never replaces a file. File systems without hard links
 * (FAT, exFAT, some network mounts) refuse it, with an error that depends on the system (EPERM,
 * ENOTSUP, ENOSYS, ...): on any refusal but EEXIST the file is created exclusively instead, written
 * in place. A directory it cannot write fails that too.
 */
function placeFirst(temp: string, file: string, code: string): boolean {
  try {
    linkSync(temp, file);
    return true;
  } catch (err) {
    if (errno(err) === 'EEXIST') return false;
  }
  try {
    writeFileSync(file, text(code), { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if (errno(err) === 'EEXIST') return false;
    throw err;
  }
}

/** A first file another process still writes is read again: SETTLE_TRIES times, SETTLE_MS apart. */
const SETTLE_TRIES = 5;
const SETTLE_MS = 10;

/** Waits `ms` without returning to the event loop: the start reads its code synchronously. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * The code of the file another process put in place first. Without hard links its file exists
 * before its code is written: an empty or partial file is read again a few times (about 50 ms)
 * before it counts as damaged.
 */
function readFirst(file: string): string | undefined {
  for (let i = 0; ; i++) {
    const saved = readCode(file);
    if (saved || i === SETTLE_TRIES) return saved;
    sleepSync(SETTLE_MS);
  }
}

/**
 * The pairing code from `file` (`{ "code": "..." }`). The first start, a damaged file or `renew`
 * saves a new one. The file is readable by its user only (0600): the code lets a program of this
 * machine drive the editor tab.
 *
 * The file is not written in place: the code goes to a temporary file next to it, which then takes
 * its name whole, so another process never reads it half written. The first file on a file system
 * without hard links is written in place (see `placeFirst`): a process that finds it half written
 * waits for its code.
 */
export function loadOrCreateCode(file: string, opts: { renew?: boolean } = {}): string {
  if (!opts.renew) {
    const saved = readCode(file);
    if (saved) {
      keepPrivate(file);
      return saved;
    }
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const code = generateCode();
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, text(code), { flag: 'wx', mode: 0o600 });
    if (!opts.renew) {
      // Several bridge processes may start at once on the first run: the first file wins.
      if (placeFirst(temp, file, code)) return code;
      const saved = readFirst(file);
      if (saved) return saved;
    }
    // `renew`, or a file that stays damaged: replaced.
    renameSync(temp, file);
    return code;
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Another program holds the temporary file open (Windows): it stays, the code file is saved.
    }
  }
}
