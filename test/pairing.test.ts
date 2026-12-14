import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateCode, loadOrCreateCode } from '../src/pairing';
import { AGENT_CODE_RE } from '../src/protocol/agent-protocol';
import { TEST_CODE } from './helpers';

// The real functions, observed: a test may step in at the moment the file is put in place.
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    linkSync: vi.fn(fs.linkSync),
    readFileSync: vi.fn(fs.readFileSync),
    rmSync: vi.fn(fs.rmSync),
    writeFileSync: vi.fn(fs.writeFileSync),
  };
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jumperly-mcp-pairing-'));
  vi.mocked(linkSync).mockClear();
  vi.mocked(readFileSync).mockClear();
  vi.mocked(rmSync).mockClear();
  vi.mocked(writeFileSync).mockClear();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const saved = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));

describe('generateCode', () => {
  it('gives 26 characters of the code alphabet, a new one every time', () => {
    const codes = new Set(Array.from({ length: 50 }, () => generateCode()));
    expect(codes.size).toBe(50);
    for (const code of codes) expect(code).toMatch(AGENT_CODE_RE);
  });
});

describe('loadOrCreateCode', () => {
  it('creates the file and its directories with { "code": ... }', () => {
    const file = join(dir, 'home', '.jumperly', 'mcp.json');
    const code = loadOrCreateCode(file);
    expect(code).toMatch(AGENT_CODE_RE);
    expect(saved(file)).toEqual({ code });
  });

  it('gives the saved code again', () => {
    const file = join(dir, 'mcp.json');
    const code = loadOrCreateCode(file);
    expect(loadOrCreateCode(file)).toBe(code);
    expect(loadOrCreateCode(file, { renew: false })).toBe(code);
  });

  it('renew saves a new code', () => {
    const file = join(dir, 'mcp.json');
    const code = loadOrCreateCode(file);
    const renewed = loadOrCreateCode(file, { renew: true });
    expect(renewed).toMatch(AGENT_CODE_RE);
    expect(renewed).not.toBe(code);
    expect(saved(file)).toEqual({ code: renewed });
    expect(loadOrCreateCode(file)).toBe(renewed);
  });

  it('replaces a damaged file with a new code', () => {
    const file = join(dir, 'mcp.json');
    for (const damaged of [
      'not json',
      '',
      '[]',
      'null',
      '{}',
      '{"code":"ABC"}',
      '{"code":"abcdefghjklmnpqrstuvwxyz23"}',
      '{"code":"ABCDEFGHJKLMNPQRSTUVWXYZ2O"}',
    ]) {
      writeFileSync(file, damaged);
      const code = loadOrCreateCode(file);
      expect(code, damaged).toMatch(AGENT_CODE_RE);
      expect(saved(file)).toEqual({ code });
    }
    expect(readdirSync(dir)).toEqual(['mcp.json']);
  });

  it('never writes the code file in place: it appears complete, no temporary file stays', () => {
    const file = join(dir, 'mcp.json');
    const code = loadOrCreateCode(file);
    loadOrCreateCode(file, { renew: true });
    writeFileSync(file, '');
    loadOrCreateCode(file);
    const targets = vi.mocked(writeFileSync).mock.calls.map(([target]) => target);
    // Only the test's own damaging write goes to the file itself.
    expect(targets.filter((t) => t === file)).toHaveLength(1);
    expect(code).toMatch(AGENT_CODE_RE);
    expect(readdirSync(dir)).toEqual(['mcp.json']);
  });

  it('a process that loses the first-run race gets the winner code and keeps its file', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const file = join(dir, 'mcp.json');
    const winner = generateCode();
    const link = vi.mocked(linkSync);
    // Another process puts its complete file in place between this one's read and its link.
    link.mockImplementationOnce((existing, target) => {
      fs.writeFileSync(file, `${JSON.stringify({ code: winner })}\n`);
      fs.linkSync(existing, target);
    });
    expect(loadOrCreateCode(file)).toBe(winner);
    expect(link).toHaveBeenCalledTimes(1);
    expect(saved(file)).toEqual({ code: winner });
    expect(loadOrCreateCode(file)).toBe(winner);
    expect(readdirSync(dir)).toEqual(['mcp.json']);
  });

  it('a file system without hard links: the first file is created exclusively', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const link = vi.mocked(linkSync);
    for (const errno of ['EPERM', 'ENOTSUP', 'ENOSYS', 'EISDIR']) {
      const file = join(dir, `${errno}.json`);
      link.mockImplementationOnce(() => {
        throw Object.assign(new Error(`${errno}: link`), { code: errno });
      });
      const code = loadOrCreateCode(file);
      expect(code, errno).toMatch(AGENT_CODE_RE);
      expect(saved(file), errno).toEqual({ code });
      expect(loadOrCreateCode(file), errno).toBe(code);

      // Another process was first: its code wins, this one's file is not written over.
      const other = join(dir, `${errno}-race.json`);
      const winner = generateCode();
      link.mockImplementationOnce(() => {
        fs.writeFileSync(other, `${JSON.stringify({ code: winner })}\n`);
        throw Object.assign(new Error(`${errno}: link`), { code: errno });
      });
      expect(loadOrCreateCode(other), errno).toBe(winner);
      expect(saved(other), errno).toEqual({ code: winner });
    }
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('a first file another process has created but not written yet: its code is waited for', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const file = join(dir, 'mcp.json');
    const winner = generateCode();
    // Another process on a file system without hard links has created the file (`wx`) and not
    // written its code yet; it does so just after this process first reads the empty file.
    vi.mocked(linkSync).mockImplementationOnce(() => {
      fs.writeFileSync(file, '');
      throw Object.assign(new Error('EPERM: link'), { code: 'EPERM' });
    });
    let written = false;
    vi.mocked(readFileSync).mockImplementation(((path: string, options: BufferEncoding) => {
      const content = fs.readFileSync(path, options);
      if (path === file && content === '' && !written) {
        written = true;
        fs.writeFileSync(file, `${JSON.stringify({ code: winner })}\n`);
      }
      return content;
    }) as typeof readFileSync);
    try {
      expect(loadOrCreateCode(file)).toBe(winner);
    } finally {
      vi.mocked(readFileSync).mockImplementation(fs.readFileSync);
    }
    expect(written).toBe(true);
    expect(saved(file)).toEqual({ code: winner });
    expect(readdirSync(dir)).toEqual(['mcp.json']);
  });

  it('fails the start when neither the link nor the exclusive write can create the file', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const file = join(dir, 'mcp.json');
    vi.mocked(linkSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EPERM: link'), { code: 'EPERM' });
    });
    vi.mocked(writeFileSync)
      .mockImplementationOnce(fs.writeFileSync) // the temporary file
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('EACCES: open'), { code: 'EACCES' });
      });
    expect(() => loadOrCreateCode(file)).toThrow(/EACCES/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('a temporary file that cannot be removed does not fail the start', () => {
    const file = join(dir, 'mcp.json');
    const busy = () => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    };
    vi.mocked(rmSync).mockImplementationOnce(busy);
    const code = loadOrCreateCode(file);
    expect(saved(file)).toEqual({ code });
    vi.mocked(rmSync).mockImplementationOnce(busy);
    const renewed = loadOrCreateCode(file, { renew: true });
    expect(saved(file)).toEqual({ code: renewed });
  });

  it.skipIf(process.platform === 'win32')('tightens a saved file others can read to 0600', () => {
    const file = join(dir, 'mcp.json');
    writeFileSync(file, JSON.stringify({ code: TEST_CODE }), { mode: 0o644 });
    chmodSync(file, 0o644);
    expect(loadOrCreateCode(file)).toBe(TEST_CODE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('keeps the file readable by its user only (0600)', () => {
    const file = join(dir, 'mcp.json');
    loadOrCreateCode(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    chmodSync(file, 0o644);
    loadOrCreateCode(file, { renew: true });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, 'not json');
    chmodSync(file, 0o644);
    loadOrCreateCode(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
