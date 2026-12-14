// `prepublishOnly` of npm/package.json: `npm publish` in npm/ refuses a package that was not built
// (`pnpm build:npm`) or whose bundle was built for another version. A version on npm can never be
// published again, so an incomplete one could not be fixed under its number.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const FILES = ['dist/jumperly-mcp.cjs', 'dist/THIRD-PARTY-NOTICES.txt', 'LICENSE'];

/** Stops the publish with the reason. */
function refuse(reason) {
  console.error(`Not publishing: ${reason}. Run pnpm build:npm first.`);
  process.exit(1);
}

const missing = FILES.filter((file) => !existsSync(file));
if (missing.length > 0) refuse(`${missing.join(', ')} missing`);

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const run = spawnSync(process.execPath, [FILES[0], '--version'], { encoding: 'utf8' });
const answer = run.stderr?.trim() || run.error?.message || `exit code ${run.status}`;
if (run.status !== 0 || answer !== `jumperly-mcp ${version}`)
  refuse(`${FILES[0]} answers --version with "${answer}", package.json says ${version}`);
