import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { readConfig } from '../src/config';

const HOME = join('/home', 'someone');

describe('readConfig', () => {
  it('defaults to port 3010, the production editor, its origin and the dev origins', () => {
    expect(readConfig({}, HOME)).toEqual({
      port: 3010,
      appUrl: 'https://app.jumperly.dev',
      origins: [
        'https://app.jumperly.dev',
        'http://localhost:5173',
        'http://127.0.0.1:5173',
        'http://localhost:5174',
        'http://127.0.0.1:5174',
        'http://localhost:4173',
        'http://127.0.0.1:4173',
      ],
      codeFile: join(HOME, '.jumperly', 'mcp.json'),
      noOpen: false,
    });
  });

  it('reads JUMPERLY_MCP_PORT and rejects one that is not a port above 1023', () => {
    expect(readConfig({ JUMPERLY_MCP_PORT: '3110' }, HOME).port).toBe(3110);
    expect(readConfig({ JUMPERLY_MCP_PORT: ' 65535 ' }, HOME).port).toBe(65535);
    for (const bad of ['abc', '80', '1023', '65536', '3010.5', '-1', '0x1000'])
      expect(() => readConfig({ JUMPERLY_MCP_PORT: bad }, HOME), bad).toThrow(/JUMPERLY_MCP_PORT/);
  });

  it('treats an empty variable as unset', () => {
    expect(
      readConfig(
        {
          JUMPERLY_MCP_PORT: '',
          JUMPERLY_APP_URL: ' ',
          JUMPERLY_MCP_ORIGINS: '',
          JUMPERLY_MCP_FILE: '',
          JUMPERLY_MCP_NO_OPEN: '',
        },
        HOME,
      ),
    ).toEqual(readConfig({}, HOME));
  });

  it('reads JUMPERLY_APP_URL without a trailing slash, its origin first among the defaults', () => {
    const config = readConfig({ JUMPERLY_APP_URL: 'http://localhost:4173/' }, HOME);
    expect(config.appUrl).toBe('http://localhost:4173');
    expect(config.origins).toEqual([
      'http://localhost:4173',
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://localhost:5174',
      'http://127.0.0.1:5174',
      'http://127.0.0.1:4173',
    ]);
    expect(readConfig({ JUMPERLY_APP_URL: 'https://example.com/editor/' }, HOME)).toMatchObject({
      appUrl: 'https://example.com/editor',
      origins: expect.arrayContaining(['https://example.com']),
    });
  });

  it('rejects a JUMPERLY_APP_URL that is not an http(s) address of a page', () => {
    for (const bad of [
      'app.jumperly.dev',
      'ftp://app.jumperly.dev',
      'https://app.jumperly.dev/?a=1',
      'https://app.jumperly.dev/#agent',
      'https://user:secret@app.jumperly.dev',
    ])
      expect(() => readConfig({ JUMPERLY_APP_URL: bad }, HOME), bad).toThrow(/JUMPERLY_APP_URL/);
  });

  it('reads JUMPERLY_MCP_ORIGINS as a comma-separated list instead of the defaults', () => {
    expect(
      readConfig(
        { JUMPERLY_MCP_ORIGINS: 'https://a.example, http://127.0.0.1:8080/ ,,http://b.example' },
        HOME,
      ).origins,
    ).toEqual(['https://a.example', 'http://127.0.0.1:8080', 'http://b.example']);
    expect(() => readConfig({ JUMPERLY_MCP_ORIGINS: 'https://a.example,*' }, HOME)).toThrow(
      /JUMPERLY_MCP_ORIGINS/,
    );
  });

  it('a JUMPERLY_MCP_ORIGINS of separators only: the default origins and one warning', () => {
    for (const blank of [',', ' , ,', ',,,']) {
      const warn = vi.fn();
      expect(readConfig({ JUMPERLY_MCP_ORIGINS: blank }, HOME, warn).origins, blank).toEqual(
        readConfig({}, HOME).origins,
      );
      expect(warn, blank).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0], blank).toMatch(/JUMPERLY_MCP_ORIGINS/);
    }
    const warn = vi.fn();
    readConfig({ JUMPERLY_MCP_ORIGINS: 'https://a.example,' }, HOME, warn);
    readConfig({}, HOME, warn);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads JUMPERLY_MCP_FILE and JUMPERLY_MCP_NO_OPEN', () => {
    const file = join('/tmp', 'agent.json');
    expect(readConfig({ JUMPERLY_MCP_FILE: file }, HOME).codeFile).toBe(file);
    // JSON client configurations do not expand `~`: the bridge does.
    for (const home of ['~/agent.json', `~${sep}agent.json`, ' ~/agent.json '])
      expect(readConfig({ JUMPERLY_MCP_FILE: home }, HOME).codeFile, home).toBe(
        join(HOME, 'agent.json'),
      );
    expect(readConfig({ JUMPERLY_MCP_FILE: '~/.jumperly/a.json' }, HOME).codeFile).toBe(
      join(HOME, '.jumperly', 'a.json'),
    );
    for (const other of ['~someone/agent.json', join('/tmp', '~', 'agent.json'), 'agent~.json'])
      expect(readConfig({ JUMPERLY_MCP_FILE: other }, HOME).codeFile, other).toBe(other);
    expect(readConfig({ JUMPERLY_MCP_NO_OPEN: '1' }, HOME).noOpen).toBe(true);
    expect(readConfig({ JUMPERLY_MCP_NO_OPEN: 'true' }, HOME).noOpen).toBe(true);
    expect(readConfig({ JUMPERLY_MCP_NO_OPEN: '0' }, HOME).noOpen).toBe(false);
    expect(() => readConfig({ JUMPERLY_MCP_NO_OPEN: 'maybe' }, HOME)).toThrow(
      /JUMPERLY_MCP_NO_OPEN/,
    );
  });
});

describe('the package', () => {
  // It becomes a public repository with English sources only. A clone has a .git directory, whose
  // packed objects read as UTF-8 can look like Cyrillic.
  it('has no Cyrillic text', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const skip = new Set(['.git', 'node_modules', 'dist', '.turbo', 'coverage']);
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (skip.has(name)) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/[\u0400-\u04ff]/.test(readFileSync(path, 'utf8'))) found.push(path);
      }
    };
    walk(root);
    expect(found).toEqual([]);
  });
});
