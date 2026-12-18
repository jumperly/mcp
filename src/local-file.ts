import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, open, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import {
  AGENT_FILE_PIECE_MAX,
  AGENT_LOCAL_FILE_META,
  type AgentFilePiece,
  type AgentLocalFile,
  AgentLocalFileSchema,
  type AgentToolDef,
} from './protocol/agent-protocol';

/**
 * The file types this bridge reads from the disk, whatever a tool declares: firmware images. The
 * tool list comes from the editor's side, and a list that names another type gets no file of it.
 */
export const LOCAL_FILE_EXTENSIONS: readonly string[] = ['.bin', '.elf', '.uf2', '.hex'];

/** The largest file this bridge reads, whatever a tool declares. */
export const LOCAL_FILE_MAX_BYTES = 32 * 1024 * 1024;

/** Why a file was not read: the text goes to the agent as the tool's error. */
export class LocalFileError extends Error {
  override readonly name = 'LocalFileError';
}

/** What `def` declares about a file argument; null when it takes none or the declaration is unreadable. */
export function localFileOf(def: AgentToolDef | undefined): AgentLocalFile | null {
  const meta: unknown = (def as { _meta?: unknown } | undefined)?._meta;
  if (typeof meta !== 'object' || meta === null) return null;
  const parsed = AgentLocalFileSchema.safeParse(
    (meta as Record<string, unknown>)[AGENT_LOCAL_FILE_META],
  );
  return parsed.success ? parsed.data : null;
}

/** ".hex", ".bin or .elf", ".bin, .elf, .uf2 or .hex". */
function listed(items: readonly string[], last: 'or' | 'and'): string {
  const tail = items[items.length - 1] ?? '';
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} ${last} ${tail}` : tail;
}

const errorCode = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null ? (err as { code?: string }).code : undefined;

/** A network (UNC) or device path of Windows, also as a link keeps it (`\\??\\UNC\\...`). */
const NETWORK_PATH = /^(?:[\\/]{2}|[\\/]\?\?[\\/]UNC[\\/])/i;

/** The links followed on the way to one file before the bridge gives up. */
const LINKS_MAX = 32;

/**
 * Whether a link on the way to `start` leads to a network or device path of Windows (`network`),
 * or the way goes through more links than `LINKS_MAX` (`deep`). A link is looked at with `lstat`
 * and `readlink`, which do not follow it: no server is asked. A link that cannot be read (a volume
 * mounted in a folder) stays on this computer and is passed like a folder.
 */
async function linksOf(start: string): Promise<'network' | 'deep' | null> {
  let path = start;
  for (let hops = 0; hops <= LINKS_MAX; hops++) {
    const { root } = parse(path);
    const names = path.slice(root.length).split(sep).filter(Boolean);
    let at = root;
    let next: string | undefined;
    for (const [i, name] of names.entries()) {
      at = join(at, name);
      const info = await lstat(at).catch(() => null);
      // Nothing there: the read itself says so.
      if (!info) return null;
      if (!info.isSymbolicLink()) continue;
      const target = await readlink(at).catch(() => null);
      if (target === null) continue;
      if (NETWORK_PATH.test(target)) return 'network';
      next = resolve(dirname(at), target, ...names.slice(i + 1));
      break;
    }
    if (next === undefined) return null;
    if (NETWORK_PATH.test(next)) return 'network';
    path = next;
  }
  return 'deep';
}

/**
 * The bytes of the file an agent named for a tool that takes one. Read: an absolute path (a
 * leading `~` is `home`) of a regular file, of a type both the tool and this bridge take, the
 * link's target included, non-empty and no larger than the tool takes. A network or device path of
 * Windows is never opened, written out or behind a link: asking a server the agent named for a
 * file would hand that server the person's sign-in. A drive with a letter and a mounted network
 * folder are read like a local disk: the person connected those.
 */
export async function readLocalFile(
  value: unknown,
  spec: AgentLocalFile,
  home: string,
  platform: NodeJS.Platform = process.platform,
): Promise<Buffer> {
  const fail = (text: string): never => {
    throw new LocalFileError(`${spec.param}: ${text}`);
  };
  if (typeof value !== 'string' || value === '') return fail('give the absolute path of the file');
  const win = platform === 'win32';
  if (win && /^[\\/]{2}/.test(value))
    return fail(
      `"${value}" is a network or device path; the bridge reads files of a local disk or of a drive with a letter`,
    );
  const tilde = win ? /^~(?:[\\/]|$)/ : /^~(?:\/|$)/;
  const expanded = tilde.test(value) ? join(home, value.slice(2)) : value;
  if (!isAbsolute(expanded))
    return fail(
      `"${value}" is not an absolute path; the bridge does not know the working directory of the agent`,
    );
  const path = resolve(expanded);
  // A drive-relative path of Windows can still resolve onto a share (the current directory).
  if (win && /^[\\/]{2}/.test(path))
    return fail(
      `"${value}" is a network or device path; the bridge reads files of a local disk or of a drive with a letter`,
    );

  const allowed = spec.extensions.filter((e) => LOCAL_FILE_EXTENSIONS.includes(e));
  if (allowed.length === 0)
    return fail(
      `this version of the bridge reads no file type the tool takes (${listed(spec.extensions, 'and')}); it reads ${listed(LOCAL_FILE_EXTENSIONS, 'and')} files`,
    );
  const takes = (p: string) => allowed.includes(extname(p).toLowerCase());
  if (!takes(path))
    return fail(`the file must be a ${listed(allowed, 'or')} file, "${basename(path)}" is not`);

  if (win) {
    const links = await linksOf(path);
    if (links === 'network')
      return fail(
        `"${value}" is a link to a network or device path; the bridge reads files of a local disk or of a drive with a letter`,
      );
    if (links === 'deep') return fail(`"${value}" goes through too many links`);
  }

  const limit = Math.min(spec.maxBytes, LOCAL_FILE_MAX_BYTES);
  const unreadable = (err: unknown): never => {
    const code = errorCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return fail(`there is no file "${path}"`);
    if (code === 'EISDIR') return fail(`"${path}" is not a file`);
    if (code === 'EACCES' || code === 'EPERM')
      return fail(`"${path}" cannot be read: access is denied`);
    return fail(`"${path}" cannot be read (${code ?? 'error'})`);
  };

  // Looked at before it is opened for reading: opening a pipe or a device can wait forever.
  const before = await stat(path).catch(unreadable);
  if (!before.isFile()) return fail(`"${path}" is not a file`);

  let handle: FileHandle;
  try {
    // Without waiting, should the path have become a pipe since.
    handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    return unreadable(err);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return fail(`"${path}" is not a file`);
    // Before a word about the file: a link (or a short name of Windows) to a file of another type
    // gets neither its size nor its place told.
    const target = await realpath(path).catch(unreadable);
    if (!takes(target) || (win && NETWORK_PATH.test(target)))
      return fail(
        `"${path}" is a link to a file of another type; the bridge reads ${listed(LOCAL_FILE_EXTENSIONS, 'and')} files`,
      );
    if (info.size === 0) return fail(`"${path}" is empty`);
    if (info.size > limit)
      return fail(`"${path}" has ${info.size} bytes, more than the tool takes (${limit})`);
    const bytes = Buffer.allocUnsafe(info.size);
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled);
      if (bytesRead === 0) return fail(`"${path}" changed while it was read; call the tool again`);
      filled += bytesRead;
    }
    return bytes;
  } catch (err) {
    if (err instanceof LocalFileError) throw err;
    return unreadable(err);
  } finally {
    await handle.close().catch(() => {});
  }
}

/** `bytes` as the pieces of one file, in order, each small enough for one call. */
export function* filePieces(bytes: Buffer): Generator<AgentFilePiece> {
  const id = randomBytes(16).toString('hex');
  for (let offset = 0; offset < bytes.length; offset += AGENT_FILE_PIECE_MAX)
    yield {
      id,
      size: bytes.length,
      offset,
      data: bytes.subarray(offset, offset + AGENT_FILE_PIECE_MAX).toString('base64'),
    };
}
