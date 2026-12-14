import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { type Server, createServer } from 'node:http';
import { builtinModules } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { formatAgentLink } from '../src/protocol/agent-protocol';
import { TEST_CODE, TEST_TOOLS, freePort } from './helpers';

// The npm package as it is published: scripts/build-npm.mjs bundles the bridge into one CommonJS
// file that runs with plain `node`. The tests run a copy in a temporary directory, away from any
// node_modules.
const root = fileURLToPath(new URL('..', import.meta.url));
const pkgDir = join(root, 'npm');
const built = join(pkgDir, 'dist', 'jumperly-mcp.cjs');
const npmPackage = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
  version: string;
};

let dir: string;
let bundle: string;
let codeFile: string;
let app: Server;
let appUrl: string;

beforeAll(async () => {
  execFileSync(process.execPath, [join(root, 'scripts', 'build-npm.mjs')], { stdio: 'pipe' });
  dir = mkdtempSync(join(tmpdir(), 'jumperly-mcp-bundle-'));
  bundle = join(dir, 'jumperly-mcp.cjs');
  copyFileSync(built, bundle);
  codeFile = join(dir, 'mcp.json');
  app = createServer((req, res) => {
    if (req.url === '/agent-tools.json')
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(TEST_TOOLS));
    else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  appUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  await new Promise<void>((resolve) => app.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

/** The bridge's environment: nothing of the test runner's own `JUMPERLY_*` settings. */
function env(vars: Record<string, string>): Record<string, string> {
  return {
    ...getDefaultEnvironment(),
    JUMPERLY_MCP_FILE: codeFile,
    JUMPERLY_MCP_NO_OPEN: '1',
    JUMPERLY_APP_URL: appUrl,
    ...vars,
  };
}

const runBundle = (args: string[], vars: Record<string, string> = {}) =>
  spawnSync(process.execPath, [bundle, ...args], { encoding: 'utf8', env: env(vars) });

describe('the npm bundle', () => {
  it('is one CommonJS file with a shebang that needs nothing but Node', () => {
    const text = readFileSync(built, 'utf8');
    expect(text.startsWith('#!/usr/bin/env node\n')).toBe(true);
    // Calls of require, not the ones inside the code strings Ajv generates for its standalone mode.
    const required = [...text.matchAll(/(?<![\w$.'"`])require\(["']([^"']+)["']\)/g)].map(
      (m) => m[1] ?? '',
    );
    const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
    // ws tries its optional native add-ons and goes on without them.
    const optional = new Set(['bufferutil', 'utf-8-validate']);
    expect(required.filter((name) => !builtins.has(name) && !optional.has(name))).toEqual([]);
  });

  it('only main.ts reads import.meta, which CommonJS lacks', () => {
    // The build silences esbuild's empty-import-meta warning: each module that reads import.meta
    // gets its own empty `import_meta` object, so a second one would go unnoticed.
    const text = readFileSync(built, 'utf8');
    expect(text.match(/\bvar import_meta\d*\b/g)).toEqual(['var import_meta']);
    expect(text).toMatch(/function isEntry\(\) \{[^}]*import_meta\.url/);
  });

  it('answers --version with the version of npm/package.json and writes nothing on stdout', () => {
    const r = runBundle(['--version']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe(`jumperly-mcp ${npmPackage.version}\n`);
  });

  it('--link prints the pairing link on stderr', () => {
    writeFileSync(codeFile, JSON.stringify({ code: TEST_CODE }));
    const r = runBundle(['--link'], { JUMPERLY_MCP_PORT: '3110' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain(`${formatAgentLink(appUrl, TEST_CODE, 3110)}\n`);
  });

  it('serves MCP on stdio: an SDK client gets its version and the tool list', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bundle],
      env: env({ JUMPERLY_MCP_PORT: String(await freePort()) }),
      stderr: 'pipe',
    });
    const client = new Client({ name: 'bundle-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      expect(client.getServerVersion()).toMatchObject({
        name: 'jumperly',
        version: npmPackage.version,
      });
      expect(client.getInstructions()).toBe(TEST_TOOLS.instructions);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['get_status', 'open_editor']);
    } finally {
      await client.close();
    }
  });

  // Linux and macOS: other users of the machine can read the command line of a process there.
  it.skipIf(process.platform === 'win32')(
    'opens the pairing link through a page only its user reads, never on a command line',
    async () => {
      const home = mkdtempSync(join(dir, 'home-'));
      const bin = mkdtempSync(join(dir, 'bin-'));
      const seen = join(dir, 'opener-arguments.txt');
      // The system opener of the test: writes down the arguments it was started with.
      const opener = [
        '#!/bin/sh',
        `printf '%s\\n' "$@" > '${seen}.part'`,
        `mv '${seen}.part' '${seen}'`,
        '',
      ].join('\n');
      for (const name of ['xdg-open', 'open'])
        writeFileSync(join(bin, name), opener, { mode: 0o755 });
      writeFileSync(codeFile, JSON.stringify({ code: TEST_CODE }));
      // A page a bridge left when it was killed: the next start removes it.
      const left = join(home, 'jumperly-open-0123456789abcdef.html');
      writeFileSync(left, 'left');
      const longAgo = new Date(Date.now() - 3_600_000);
      utimesSync(left, longAgo, longAgo);
      const port = await freePort();
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bundle],
        env: env({
          JUMPERLY_MCP_PORT: String(port),
          JUMPERLY_MCP_NO_OPEN: '0',
          HOME: home,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
        }),
        stderr: 'pipe',
      });
      const client = new Client({ name: 'bundle-test', version: '1.0.0' });
      await client.connect(transport);
      try {
        expect(existsSync(left)).toBe(false);
        // No tab answers: the bridge waits 4 s for one, then opens the link and waits on.
        client.callTool({ name: 'open_editor', arguments: {} }).catch(() => {});
        await vi.waitFor(() => expect(existsSync(seen)).toBe(true), {
          timeout: 20_000,
          interval: 100,
        });
        const args = readFileSync(seen, 'utf8').trimEnd().split('\n');
        expect(args).toHaveLength(1);
        const page = args[0] ?? '';
        expect(page).not.toContain(TEST_CODE);
        expect(page.startsWith(`${home}/jumperly-open-`)).toBe(true);
        expect(page.slice(home.length + 1)).toMatch(/^jumperly-open-[0-9a-f]{16}\.html$/);
        expect(statSync(page).mode & 0o777).toBe(0o600);
        expect(readFileSync(page, 'utf8')).toContain(
          `location.replace(${JSON.stringify(formatAgentLink(appUrl, TEST_CODE, port))})`,
        );
      } finally {
        await client.close();
      }
    },
    40_000,
  );

  it('carries the license and the notices of the bundled packages', () => {
    expect(readFileSync(join(pkgDir, 'LICENSE'), 'utf8')).toBe(
      readFileSync(join(root, 'LICENSE'), 'utf8'),
    );
    const notices = readFileSync(join(pkgDir, 'dist', 'THIRD-PARTY-NOTICES.txt'), 'utf8');
    for (const name of [
      '@modelcontextprotocol/server',
      '@modelcontextprotocol/core',
      'ws',
      'zod',
      // Bundled inside the MCP SDK's own dist files.
      'ajv',
      'ajv-formats',
      'json-schema-traverse',
      'fast-deep-equal',
      'content-type',
      'fast-uri',
    ])
      expect(notices, name).toMatch(new RegExp(`^${name}@\\d`, 'm'));
  });
});

describe('npm publish in npm/ (prepublishOnly)', () => {
  const check = join(root, 'scripts', 'prepublish-check.mjs');
  const runCheck = (cwd: string) =>
    spawnSync(process.execPath, [check], { cwd, encoding: 'utf8', env: getDefaultEnvironment() });

  /** A copy of npm/ with `version` in its package.json and only the files `keep`. */
  function copy(version: string, keep: string[]): string {
    const to = mkdtempSync(join(dir, 'npm-'));
    mkdirSync(join(to, 'dist'));
    writeFileSync(join(to, 'package.json'), JSON.stringify({ ...npmPackage, version }));
    for (const file of keep) copyFileSync(join(pkgDir, file), join(to, file));
    return to;
  }

  it('runs the check before a publish', () => {
    const scripts = (npmPackage as { scripts?: Record<string, string> }).scripts;
    expect(scripts?.prepublishOnly).toBe('node ../scripts/prepublish-check.mjs');
  });

  it('lets the built package through', () => {
    const r = runCheck(pkgDir);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('refuses a package that was not built', () => {
    const r = runCheck(copy(npmPackage.version, ['README.md']));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      'dist/jumperly-mcp.cjs, dist/THIRD-PARTY-NOTICES.txt, LICENSE missing',
    );
    const partly = runCheck(copy(npmPackage.version, ['dist/jumperly-mcp.cjs', 'LICENSE']));
    expect(partly.status).toBe(1);
    expect(partly.stderr).toContain('dist/THIRD-PARTY-NOTICES.txt missing');
  });

  it('refuses a bundle built for another version', () => {
    const files = ['dist/jumperly-mcp.cjs', 'dist/THIRD-PARTY-NOTICES.txt', 'LICENSE'];
    const r = runCheck(copy('9.9.9', files));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`jumperly-mcp ${npmPackage.version}`);
    expect(r.stderr).toContain('9.9.9');
  });
});
