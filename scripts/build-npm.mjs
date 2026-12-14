// The npm package @jumperly/mcp (npm/): the bridge bundled into one CommonJS file with a shebang,
// so `npx -y @jumperly/mcp` runs it with the user's `node` and installs nothing else.
//
//   pnpm build:npm
//   -> npm/dist/jumperly-mcp.cjs, npm/dist/THIRD-PARTY-NOTICES.txt, npm/LICENSE
//   cd npm && npm pack        (a release publishes it from GitHub Actions: .github/workflows)
//
// The bundle carries third-party code (the MCP SDK, ws, zod, ...): their license texts go into
// THIRD-PARTY-NOTICES.txt, as their licenses require. That includes the packages a dependency
// bundled into its own files (the MCP SDK's dist carries Ajv and others): their license texts are
// kept in scripts/notices/, and the build fails when one is missing.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

async function buildPackage() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const pkgDir = join(root, 'npm');
  const dist = join(pkgDir, 'dist');
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  // The oldest Node the package supports (`engines.node` of npm/package.json, ">=22").
  const nodeMajor = /\d+/.exec(pkg.engines.node)?.[0];

  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });

  const result = await build({
    absWorkingDir: root,
    entryPoints: [join(root, 'src/bin.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: `node${nodeMajor}`,
    outfile: join(dist, 'jumperly-mcp.cjs'),
    banner: { js: '#!/usr/bin/env node' },
    define: { JUMPERLY_MCP_VERSION: JSON.stringify(pkg.version) },
    // main.ts finds no `import.meta.url` in CommonJS and leaves the start to src/bin.ts. The test
    // of the bundle checks that no other module reads import.meta.
    logOverride: { 'empty-import-meta': 'silent' },
    legalComments: 'none',
    metafile: true,
    logLevel: 'warning',
  });

  // The files that put code into the bundle (one output file).
  const [output] = Object.values(result.metafile.outputs);
  const inputs = Object.entries(output?.inputs ?? {})
    .filter(([, input]) => input.bytesInOutput > 0)
    .map(([path]) => path);
  const text = thirdPartyNotices({
    name: pkg.name,
    root,
    inputs,
    noticesDir: join(root, 'scripts', 'notices'),
  });
  copyFileSync(join(root, 'LICENSE'), join(pkgDir, 'LICENSE'));
  writeFileSync(join(dist, 'THIRD-PARTY-NOTICES.txt'), text);
  console.log(`wrote ${join('npm', 'dist', 'jumperly-mcp.cjs')} (${pkg.name}@${pkg.version})`);
}

/**
 * THIRD-PARTY-NOTICES.txt: the license text of every third-party package in the bundle, one
 * section per package.
 *
 * A package in node_modules gives its license file (and its NOTICE file, if any), or the license
 * and the author of its package.json when it has no license file. A package that a dependency
 * bundled into its own files has no node_modules path in the bundle: rolldown, which builds the
 * MCP SDK, marks each of its modules with a `//#region .../node_modules/.pnpm/<dir>/node_modules/
 * <name>/...` comment. Its license text is the file `<name>@<version>.txt` in `noticesDir` (a
 * scope's slash written as `+`). Without a license text the build fails, so a dependency update
 * cannot drop a notice silently.
 *
 * @param {{ name: string, root: string, inputs: string[], noticesDir: string }} opts `inputs`:
 *   the files that put code into the bundle, relative to `root` (esbuild's metafile paths).
 * @returns {string}
 */
export function thirdPartyNotices({ name, root, inputs, noticesDir }) {
  /** @type {Map<string, string>} section text by `name@version` */
  const sections = new Map();
  /** @type {Map<string, Set<string>>} the packages each bundled-inside package came in */
  const inside = new Map();
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const input of inputs) {
    const dir = packageDir(join(root, input));
    if (!dir) continue;
    dirs.add(dir);
    const host = packageId(readMeta(dir));
    for (const id of bundledInside(readFileSync(join(root, input), 'utf8'), input)) {
      if (!inside.has(id)) inside.set(id, new Set());
      inside.get(id)?.add(host);
    }
  }
  for (const dir of dirs) {
    const meta = readMeta(dir);
    sections.set(
      packageId(meta),
      `${packageId(meta)} (${licenseOf(meta) ?? 'see below'})\n\n${packageText(dir, meta)}`,
    );
  }
  const missing = [];
  for (const [id, hosts] of inside) {
    if (sections.has(id)) continue;
    const file = join(noticesDir, `${id.replace('/', '+')}.txt`);
    const head = `${id} (bundled inside ${[...hosts].sort().join(', ')})`;
    let text;
    try {
      text = readFileSync(file, 'utf8').trim();
    } catch {
      missing.push(`  ${head}: ${relative(root, file)}`);
      continue;
    }
    sections.set(id, `${head}\n\n${text}`);
  }
  if (missing.length > 0)
    throw new Error(
      [
        'THIRD-PARTY-NOTICES.txt: no license text for packages bundled inside other packages:',
        ...missing,
        "Put there the LICENSE file of that version's npm package (npm pack <name>@<version>),",
        'or the license and the author of its package.json when it has no license file.',
      ].join('\n'),
    );
  const ids = [...sections.keys()].sort();
  const head = `${name} bundles the following third-party packages.\n`;
  return `${head}\n${ids.map((id) => `${'='.repeat(78)}\n${sections.get(id)}\n`).join('\n')}`;
}

/** The package directory under node_modules a file belongs to, or undefined for own sources. */
function packageDir(path) {
  const marker = `${sep}node_modules${sep}`;
  const at = path.lastIndexOf(marker);
  if (at < 0) return undefined;
  const rest = path.slice(at + marker.length).split(sep);
  const name = rest[0]?.startsWith('@') ? `${rest[0]}${sep}${rest[1]}` : rest[0];
  return name ? path.slice(0, at + marker.length) + name : undefined;
}

const readMeta = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const packageId = (meta) => `${meta.name}@${meta.version}`;
/** The license of a package.json: an SPDX expression, or the old `{ type, url }` form. */
const licenseOf = (meta) => (typeof meta.license === 'string' ? meta.license : meta.license?.type);

/** The license file and the NOTICE file of a package, or its package.json license and author. */
function packageText(dir, meta) {
  const files = readdirSync(dir);
  const file = files.find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
  let text;
  if (file) text = readFileSync(join(dir, file), 'utf8').trim();
  else if (licenseOf(meta)) {
    const author = meta.author && `Author: ${person(meta.author)}`;
    text = [`License: ${licenseOf(meta)}`, author].filter(Boolean).join('\n');
  } else throw new Error(`THIRD-PARTY-NOTICES.txt: no license found for ${packageId(meta)}`);
  const notice = files.find((f) => /^notice(\.|$)/i.test(f));
  if (notice) text += `\n\n${readFileSync(join(dir, notice), 'utf8').trim()}`;
  return text;
}

/** A package.json person: "Name <email> (url)" or the object form. */
const person = (p) =>
  typeof p === 'string'
    ? p
    : [p.name, p.email && `<${p.email}>`, p.url && `(${p.url})`].filter(Boolean).join(' ');

/**
 * The `name@version` of every package whose modules the bundled file `text` carries, by the
 * `//#region` comments of rolldown. A module path in node_modules whose package and version cannot
 * be told fails, rather than leaving its package out.
 */
function bundledInside(text, file) {
  const ids = new Set();
  for (const [, path] of text.matchAll(/^\/\/#region (\S*node_modules\/\S*)$/gm)) {
    const m = /(?:^|\/)node_modules\/\.pnpm\/([^/]+)\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(
      path,
    );
    const name = m?.[2];
    const prefix = `${name?.replace('/', '+')}@`;
    // `<name>@<version>`, then `_<peer>@<version>` for each peer dependency.
    const version = m?.[1]?.startsWith(prefix)
      ? /^[^_(]+/.exec(m[1].slice(prefix.length))?.[0]
      : undefined;
    if (!name || !version)
      throw new Error(`THIRD-PARTY-NOTICES.txt: ${file} bundles ${path} of an unknown package`);
    ids.add(`${name}@${version}`);
  }
  return ids;
}

if (process.argv[1]?.endsWith('build-npm.mjs')) await buildPackage();
