import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LOCAL_FILE_EXTENSIONS,
  LOCAL_FILE_MAX_BYTES,
  LocalFileError,
  filePieces,
  localFileOf,
  readLocalFile,
} from '../src/local-file';
import {
  AGENT_FILE_PIECE_MAX,
  AGENT_LOCAL_FILE_META,
  AgentFilePieceSchema,
  type AgentLocalFile,
  type AgentToolDef,
} from '../src/protocol/agent-protocol';

const SPEC: AgentLocalFile = {
  param: 'path',
  extensions: ['.bin', '.elf', '.uf2', '.hex'],
  maxBytes: 1024,
};

let dir: string;
let home: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jumperly-mcp-file-'));
  home = join(dir, 'home');
  mkdirSync(home);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Writes `name` with `content` into the test directory and gives its path. */
function file(name: string, content: string | Uint8Array = 'firmware'): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

/** Whether this account may make a link: Windows asks for a privilege or Developer Mode. */
const canLink = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'jumperly-mcp-link-'));
  try {
    symlinkSync(join(probe, 'target'), join(probe, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

/** The text `readLocalFile` refuses `path` with. */
async function refusal(
  path: unknown,
  spec: AgentLocalFile = SPEC,
  platform?: NodeJS.Platform,
): Promise<string> {
  try {
    await readLocalFile(path, spec, home, platform);
  } catch (err) {
    if (err instanceof LocalFileError) return err.message;
    throw err;
  }
  throw new Error('the file was read');
}

describe('localFileOf', () => {
  const def = (meta?: unknown): AgentToolDef =>
    ({
      name: 'load_firmware',
      title: 'Load a firmware file',
      description: 'Loads a file.',
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: false },
      ...(meta !== undefined && { _meta: meta }),
    }) as AgentToolDef;

  it('reads the declaration of a tool that takes a local file', () => {
    expect(localFileOf(def({ [AGENT_LOCAL_FILE_META]: SPEC }))).toEqual(SPEC);
  });

  it('is null for a tool without one, for no tool and for a declaration it cannot read', () => {
    expect(localFileOf(def())).toBeNull();
    expect(localFileOf(undefined)).toBeNull();
    expect(localFileOf(def({ other: true }))).toBeNull();
    expect(localFileOf(def('yes'))).toBeNull();
    expect(localFileOf(def({ [AGENT_LOCAL_FILE_META]: { param: 'path' } }))).toBeNull();
    expect(
      localFileOf(def({ [AGENT_LOCAL_FILE_META]: { ...SPEC, extensions: ['bin'] } })),
    ).toBeNull();
  });
});

describe('readLocalFile', () => {
  it('reads a file with an extension the tool takes, whatever its case', async () => {
    expect((await readLocalFile(file('blink.bin', 'abc'), SPEC, home)).toString()).toBe('abc');
    expect((await readLocalFile(file('Blink.HEX', ':00'), SPEC, home)).toString()).toBe(':00');
  });

  it('takes a leading ~ for the home directory', async () => {
    writeFileSync(join(home, 'fw.uf2'), 'uf2');
    expect((await readLocalFile('~/fw.uf2', SPEC, home)).toString()).toBe('uf2');
    // Only Windows writes the home directory with a backslash.
    if (process.platform === 'win32')
      expect((await readLocalFile('~\\fw.uf2', SPEC, home)).toString()).toBe('uf2');
    else
      expect(await refusal('~\\fw.uf2')).toBe(
        'path: "~\\fw.uf2" is not an absolute path; the bridge does not know the working directory of the agent',
      );
  });

  it('opens no network or device path of Windows', async () => {
    for (const path of ['\\\\server\\share\\fw.bin', '//server/share/fw.bin', '\\\\.\\pipe\\x.bin'])
      await expect(readLocalFile(path, SPEC, home, 'win32')).rejects.toThrow(
        `path: "${path}" is a network or device path; the bridge reads files of a local disk or of a drive with a letter`,
      );
  });

  it('reads only the file types this bridge allows, whatever a tool declares', async () => {
    expect([...LOCAL_FILE_EXTENSIONS]).toEqual(['.bin', '.elf', '.uf2', '.hex']);
    const greedy: AgentLocalFile = { ...SPEC, extensions: ['.txt', '.pem', '.bin'] };
    expect(await refusal(file('notes.txt', 'secret'), greedy)).toBe(
      'path: the file must be a .bin file, "notes.txt" is not',
    );
    expect(await refusal(file('id_rsa', 'secret'), greedy)).toBe(
      'path: the file must be a .bin file, "id_rsa" is not',
    );
    const none: AgentLocalFile = { ...SPEC, extensions: ['.txt'] };
    expect(await refusal(file('other.txt', 'secret'), none)).toBe(
      'path: this version of the bridge reads no file type the tool takes (.txt); it reads .bin, .elf, .uf2 and .hex files',
    );
  });

  it('refuses an extension the tool does not take', async () => {
    const hexOnly: AgentLocalFile = { ...SPEC, extensions: ['.hex'] };
    expect(await refusal(file('blink.bin'), hexOnly)).toBe(
      'path: the file must be a .hex file, "blink.bin" is not',
    );
    expect(await refusal(file('archive.zip'))).toBe(
      'path: the file must be a .bin, .elf, .uf2 or .hex file, "archive.zip" is not',
    );
  });

  it('refuses what is not the path of a file', async () => {
    expect(await refusal(undefined)).toBe('path: give the absolute path of the file');
    expect(await refusal(5)).toBe('path: give the absolute path of the file');
    expect(await refusal('')).toBe('path: give the absolute path of the file');
    expect(await refusal('build/blink.bin')).toBe(
      'path: "build/blink.bin" is not an absolute path; the bridge does not know the working directory of the agent',
    );
    const missing = join(dir, 'missing.bin');
    expect(await refusal(missing)).toBe(`path: there is no file "${missing}"`);
    const folder = join(dir, 'folder.bin');
    mkdirSync(folder);
    expect(await refusal(folder)).toBe(`path: "${folder}" is not a file`);
  });

  it('refuses an empty file and one larger than the tool takes', async () => {
    const empty = file('empty.bin', '');
    expect(await refusal(empty)).toBe(`path: "${empty}" is empty`);
    const big = file('big.bin', new Uint8Array(1025));
    expect(await refusal(big)).toBe(
      `path: "${big}" has 1025 bytes, more than the tool takes (1024)`,
    );
    expect((await readLocalFile(file('fits.bin', new Uint8Array(1024)), SPEC, home)).length).toBe(
      1024,
    );
  });

  it('reads at most LOCAL_FILE_MAX_BYTES, whatever a tool declares', async () => {
    expect(LOCAL_FILE_MAX_BYTES).toBe(32 * 1024 * 1024);
    const huge = file('huge.bin', '');
    truncateSync(huge, LOCAL_FILE_MAX_BYTES + 1);
    const greedy: AgentLocalFile = { ...SPEC, maxBytes: Number.MAX_SAFE_INTEGER };
    expect(await refusal(huge, greedy)).toBe(
      `path: "${huge}" has ${LOCAL_FILE_MAX_BYTES + 1} bytes, more than the tool takes (${LOCAL_FILE_MAX_BYTES})`,
    );
  });

  it.skipIf(!canLink)(
    'follows a link, and refuses one that leads to another file type without a word about that file',
    async () => {
      const real = file('real.bin', 'real');
      const link = join(dir, 'link.bin');
      symlinkSync(real, link, 'file');
      expect((await readLocalFile(link, SPEC, home)).toString()).toBe('real');

      const other =
        'is a link to a file of another type; the bridge reads .bin, .elf, .uf2 and .hex files';
      // Neither the place of the file behind the link nor its size: an empty one, a large one.
      for (const [name, content] of [
        ['secret.pem', 'secret'],
        ['empty.pem', ''],
        ['large.pem', 'x'.repeat(2000)],
      ] as const) {
        const disguised = join(dir, `${name}.bin`);
        symlinkSync(file(name, content), disguised, 'file');
        expect(await refusal(disguised)).toBe(`path: "${disguised}" ${other}`);
      }
      expect(realpathSync(link)).toBe(realpathSync(real));
    },
  );

  // The link itself is read, never followed: on Windows following it would ask the server. The
  // target does not exist here, and on another system it is only a name with two slashes.
  it.skipIf(!canLink)('follows no link that leads to a network path of Windows', async () => {
    const network =
      'is a link to a network or device path; the bridge reads files of a local disk or of a drive with a letter';
    const share = process.platform === 'win32' ? '\\\\attacker\\share' : '//attacker/share';
    const fileLink = join(dir, 'fw.bin');
    // Not `join`: outside Windows it would fold the two slashes into one.
    symlinkSync(`${share}${sep}fw.bin`, fileLink, 'file');
    expect(await refusal(fileLink, SPEC, 'win32')).toBe(`path: "${fileLink}" ${network}`);

    // A directory on the way that is such a link.
    const build = join(dir, 'build');
    symlinkSync(share, build, 'dir');
    const inside = join(build, 'out', 'fw.bin');
    expect(await refusal(inside, SPEC, 'win32')).toBe(`path: "${inside}" ${network}`);

    // A link to a link to it.
    const second = join(dir, 'second.bin');
    symlinkSync(fileLink, second, 'file');
    expect(await refusal(second, SPEC, 'win32')).toBe(`path: "${second}" ${network}`);

    // A link inside this disk is still followed there.
    const real = file('real.bin', 'real');
    const local = join(dir, 'local.bin');
    symlinkSync(real, local, 'file');
    expect((await readLocalFile(local, SPEC, home, 'win32')).toString()).toBe('real');
  });

  // A junction needs no privilege, so this one runs on every Windows machine.
  it.runIf(process.platform === 'win32')(
    'follows a junction to a folder of this computer',
    async () => {
      const real = join(dir, 'real');
      mkdirSync(real);
      writeFileSync(join(real, 'fw.bin'), 'junction');
      const junction = join(dir, 'build');
      symlinkSync(real, junction, 'junction');
      expect((await readLocalFile(join(junction, 'fw.bin'), SPEC, home)).toString()).toBe(
        'junction',
      );
    },
  );

  it.skipIf(!canLink)('gives up on links that lead in a circle', async () => {
    const a = join(dir, 'a.bin');
    const b = join(dir, 'b.bin');
    symlinkSync(b, a, 'file');
    symlinkSync(a, b, 'file');
    expect(await refusal(a, SPEC, 'win32')).toBe(`path: "${a}" goes through too many links`);
  });
});

describe('filePieces', () => {
  it('cuts a file into pieces of at most AGENT_FILE_PIECE_MAX bytes under one id', () => {
    const bytes = Buffer.alloc(2 * AGENT_FILE_PIECE_MAX + 5, 7);
    bytes[0] = 1;
    bytes[bytes.length - 1] = 9;
    const pieces = [...filePieces(bytes)];
    expect(pieces.map((p) => p.offset)).toEqual([
      0,
      AGENT_FILE_PIECE_MAX,
      2 * AGENT_FILE_PIECE_MAX,
    ]);
    expect(new Set(pieces.map((p) => p.id)).size).toBe(1);
    for (const piece of pieces) {
      expect(piece.size).toBe(bytes.length);
      expect(AgentFilePieceSchema.safeParse(piece).success).toBe(true);
    }
    // `equals`, not `toEqual`: that one walks megabytes byte by byte.
    expect(Buffer.concat(pieces.map((p) => Buffer.from(p.data, 'base64'))).equals(bytes)).toBe(
      true,
    );
  });

  it('gives every file an id of its own', () => {
    const bytes = Buffer.from('abc');
    const [a] = [...filePieces(bytes)];
    const [b] = [...filePieces(bytes)];
    expect(a?.id).toMatch(/^[0-9a-f]{32}$/);
    expect(a?.id).not.toBe(b?.id);
    expect(a).toMatchObject({ size: 3, offset: 0, data: 'YWJj' });
  });
});
