import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const json = (path: string) =>
  JSON.parse(readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));
const text = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

/** The entry of the official MCP Registry; the release workflow publishes it as it is. */
const server = json('../server.json');
const npm = json('../npm/package.json');

describe('server.json', () => {
  it('carries the name the npm package proves with its mcpName', () => {
    // The registry reads mcpName from the published package and refuses another name.
    expect(server.name).toBe('io.github.jumperly/mcp');
    expect(npm.mcpName).toBe(server.name);
  });

  it('names the npm package in the version being released', () => {
    expect(server.packages).toHaveLength(1);
    const [pkg] = server.packages;
    expect(pkg.registryType).toBe('npm');
    expect(pkg.identifier).toBe(npm.name);
    expect(pkg.version).toBe(npm.version);
    expect(server.version).toBe(npm.version);
    expect(pkg.transport).toEqual({ type: 'stdio' });
  });

  it('keeps the texts within the limits of the registry', () => {
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.title.length).toBeLessThanOrEqual(100);
  });

  it('points at the repository of the package', () => {
    expect(`git+${server.repository.url}.git`).toBe(npm.repository.url);
    expect(server.repository.source).toBe('github');
  });

  it('lists the variables the bridge reads, none of them required', () => {
    const config = text('../src/config.ts');
    const read = [...new Set(config.match(/JUMPERLY_[A-Z_]+/g) ?? [])].sort();
    const listed = server.packages[0].environmentVariables;
    expect(listed.map((v: { name: string }) => v.name).sort()).toEqual(read);
    for (const variable of listed) {
      expect(variable.isRequired ?? false).toBe(false);
      expect(variable.description).toBeTruthy();
    }
  });

  it('the release workflow waits for the same name on npm', () => {
    const workflow = text('../.github/workflows/release.yml');
    expect(workflow).toContain(`= "${server.name}" ]`);
  });
});
