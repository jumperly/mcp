import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { thirdPartyNotices } from '../scripts/build-npm.mjs';

// THIRD-PARTY-NOTICES.txt of the npm bundle, from the files esbuild put into it. A fake project:
// packages under node_modules/.pnpm, the bundle's inputs as paths relative to the project.
let root: string;
let noticesDir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'jumperly-mcp-notices-'));
  noticesDir = join(root, 'scripts', 'notices');
  mkdirSync(noticesDir, { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, text: string): string {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
  return path;
}

/** A package in node_modules; `files` are written into its directory. Returns its directory. */
function pkg(name: string, version: string, meta: object, files: Record<string, string> = {}) {
  const dir = `node_modules/.pnpm/${name.replace('/', '+')}@${version}/node_modules/${name}`;
  write(`${dir}/package.json`, JSON.stringify({ name, version, ...meta }));
  for (const [file, text] of Object.entries(files)) write(`${dir}/${file}`, text);
  return dir;
}

const MIT = 'MIT License\n\nCopyright (c) 2020 Someone\n';
const notices = (inputs: string[]) =>
  thirdPartyNotices({ name: '@jumperly/mcp', root, inputs, noticesDir });

describe('thirdPartyNotices', () => {
  it('gives the license file of every package with code in the bundle, once', () => {
    const ws = pkg('ws', '8.0.0', { license: 'MIT' }, { LICENSE: `${MIT}ws\n`, 'index.js': '' });
    const api = pkg(
      '@opentelemetry/api',
      '1.9.1',
      { license: 'Apache-2.0' },
      {
        'LICENSE.txt': 'Apache License\n',
        NOTICE: 'OpenTelemetry notice\n',
        'a.js': '',
        'b.js': '',
      },
    );
    const text = notices([
      `${ws}/index.js`,
      `${api}/a.js`,
      `${api}/b.js`,
      write('src/main.ts', '// own code\n'),
    ]);
    expect(text).toMatch(/^@jumperly\/mcp bundles the following third-party packages\.\n/);
    expect(text).toContain('ws@8.0.0 (MIT)\n\nMIT License\n\nCopyright (c) 2020 Someone\nws\n');
    expect(text).toContain(
      '@opentelemetry/api@1.9.1 (Apache-2.0)\n\nApache License\n\nOpenTelemetry notice\n',
    );
    expect(text.match(/^\S+@\d\S* \(/gm)).toEqual(['@opentelemetry/api@1.9.1 (', 'ws@8.0.0 (']);
  });

  it('a package without a license file: the license and the author of its package.json', () => {
    const tiny = pkg('tiny', '1.0.0', {
      license: 'ISC',
      author: { name: 'Some One', email: 'one@example.com', url: 'https://example.com' },
    });
    const plain = pkg('plain', '2.0.0', { license: 'MIT', author: 'Other One' });
    const text = notices([write(`${tiny}/index.js`, ''), write(`${plain}/index.js`, '')]);
    expect(text).toContain(
      'tiny@1.0.0 (ISC)\n\nLicense: ISC\nAuthor: Some One <one@example.com> (https://example.com)\n',
    );
    expect(text).toContain('plain@2.0.0 (MIT)\n\nLicense: MIT\nAuthor: Other One\n');
  });

  it('fails for a package with neither a license file nor a license', () => {
    const bare = pkg('bare', '1.0.0', {});
    expect(() => notices([write(`${bare}/index.js`, '')])).toThrow(/bare@1\.0\.0/);
  });

  it('packages another package bundled into its own files get the license text kept for them', () => {
    const host = pkg('@scope/host', '2.5.0', { license: 'MIT' }, { LICENSE: MIT });
    const dist = write(
      `${host}/dist/index.mjs`,
      [
        '//#region ../core/src/own.ts',
        '//#endregion',
        '//#region ../../node_modules/.pnpm/inner@8.18.0/node_modules/inner/dist/core.js',
        '//#endregion',
        '//#region ../../node_modules/.pnpm/inner@8.18.0/node_modules/inner/dist/util.js',
        '//#endregion',
        '//#region ../../node_modules/.pnpm/inner-formats@3.0.1_inner@8.18.0/node_modules/inner-formats/dist/index.js',
        '//#endregion',
        '//#region ../../node_modules/.pnpm/@deep+schema@4.1.1/node_modules/@deep/schema/dist/index.js',
        '//#endregion',
        '',
      ].join('\n'),
    );
    writeFileSync(join(noticesDir, 'inner@8.18.0.txt'), 'Inner license\n');
    writeFileSync(join(noticesDir, 'inner-formats@3.0.1.txt'), 'Formats license\n');
    writeFileSync(join(noticesDir, '@deep+schema@4.1.1.txt'), 'Deep license\n');
    const text = notices([dist]);
    expect(text).toContain('inner@8.18.0 (bundled inside @scope/host@2.5.0)\n\nInner license\n');
    expect(text).toContain(
      'inner-formats@3.0.1 (bundled inside @scope/host@2.5.0)\n\nFormats license\n',
    );
    expect(text).toContain(
      '@deep/schema@4.1.1 (bundled inside @scope/host@2.5.0)\n\nDeep license\n',
    );
    expect(text.match(/^\S+@\d\S* \(/gm)).toEqual([
      '@deep/schema@4.1.1 (',
      '@scope/host@2.5.0 (',
      'inner-formats@3.0.1 (',
      'inner@8.18.0 (',
    ]);
  });

  it('fails for a package bundled inside another without a kept license text', () => {
    const host = pkg('host', '1.0.0', { license: 'MIT' }, { LICENSE: MIT });
    const dist = write(
      `${host}/dist/index.mjs`,
      [
        '//#region ../../node_modules/.pnpm/inner@8.18.0/node_modules/inner/dist/core.js',
        '//#region ../../node_modules/.pnpm/other@1.2.3/node_modules/other/index.js',
        '',
      ].join('\n'),
    );
    writeFileSync(join(noticesDir, 'inner@8.18.0.txt'), 'Inner license\n');
    expect(() => notices([dist])).toThrow(
      /other@1\.2\.3 \(bundled inside host@1\.0\.0\): .*other@1\.2\.3\.txt/,
    );
  });

  it('fails for a bundled module whose package version it cannot tell', () => {
    const host = pkg('host', '1.0.0', { license: 'MIT' }, { LICENSE: MIT });
    const dist = write(`${host}/dist/index.mjs`, '//#region ../node_modules/inner/index.js\n');
    expect(() => notices([dist])).toThrow(/node_modules\/inner\/index\.js/);
  });
});
