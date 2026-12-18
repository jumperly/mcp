import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EditorLink } from '../src/hub';
import { createMcpServer } from '../src/mcp';
import { connectPeer } from '../src/peer';
import {
  AGENT_FILE_ARG,
  AGENT_FILE_PIECE_MAX,
  AGENT_LOCAL_FILE_META,
  type AgentFilePiece,
  AgentFilePieceSchema,
  type AgentToolsFile,
} from '../src/protocol/agent-protocol';
import {
  type AgentClient,
  TEST_CODE,
  TEST_TOOLS,
  closeAll,
  fakeTab,
  startTestHub,
} from './helpers';

/** The firmware limit of the editor: the largest file a tab declares for `load_firmware`. */
const MAX_BYTES = 32 * 1024 * 1024;

const FILE_TOOLS: AgentToolsFile = {
  ...TEST_TOOLS,
  tools: [
    ...TEST_TOOLS.tools,
    {
      name: 'load_firmware',
      title: 'Load a firmware file',
      description: 'Loads a file into a board.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      annotations: { readOnlyHint: false },
      _meta: {
        [AGENT_LOCAL_FILE_META]: { param: 'path', extensions: ['.bin'], maxBytes: MAX_BYTES },
      },
    } as AgentToolsFile['tools'][number],
  ],
};

let dir: string;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jumperly-mcp-hub-file-'));
});

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await closeAll();
  rmSync(dir, { recursive: true, force: true });
});

/** An SDK client of a bridge server that relays through `link`. */
async function agentOn(link: EditorLink): Promise<Client> {
  const server = createMcpServer({
    link,
    opener: { ensureTab: async () => ({ connected: false, link: 'unused' }) },
    fetchTools: async () => null,
    home: dir,
    version: '1.2.3',
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test-agent', version: '1.0.0' }, { logger: {} });
  await client.connect(clientSide);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

/**
 * Plays the tab's side of a file: answers every piece as the editor does and resolves with the
 * bytes once the last one came.
 */
async function receive(tab: AgentClient): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (;;) {
    const call = await tab.take('call', undefined, 20_000);
    const piece: AgentFilePiece = AgentFilePieceSchema.parse(call.args[AGENT_FILE_ARG]);
    const part = Buffer.from(piece.data, 'base64');
    expect(part.length).toBeLessThanOrEqual(AGENT_FILE_PIECE_MAX);
    parts.push(part);
    const received = piece.offset + part.length;
    const done = received === piece.size;
    tab.send({
      t: 'result',
      id: call.id,
      ok: true,
      content: [
        { type: 'text', text: done ? 'loaded' : JSON.stringify({ received, size: piece.size }) },
      ],
    });
    if (done) return Buffer.concat(parts);
  }
}

/** A file of `size` bytes that differ along its length. */
function fileOf(size: number): { path: string; bytes: Buffer } {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i += 4) bytes.writeUInt32LE((i * 2654435761) >>> 0, i);
  const path = join(dir, 'app.bin');
  writeFileSync(path, bytes);
  return { path, bytes };
}

describe('a firmware file through the hub', () => {
  it('the largest file a tool takes arrives whole in the tab, every piece within one frame', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub, { tools: FILE_TOOLS });
    const client = await agentOn(hub);
    const { path, bytes } = fileOf(MAX_BYTES);
    const got = receive(tab);
    const result = await client.callTool({ name: 'load_firmware', arguments: { path } });
    expect(result.content).toEqual([{ type: 'text', text: 'loaded' }]);
    expect(result.isError).toBeFalsy();
    expect((await got).equals(bytes)).toBe(true);
    expect(tab.invalid).toEqual([]);
  }, 60_000);

  it('the same through a second bridge of the machine', async () => {
    const hub = await startTestHub();
    const tab = await fakeTab(hub, { tools: FILE_TOOLS });
    const peer = await connectPeer({ port: hub.port, code: TEST_CODE });
    cleanups.push(() => peer.close());
    const client = await agentOn(peer);
    const { path, bytes } = fileOf(2 * AGENT_FILE_PIECE_MAX + 4);
    const got = receive(tab);
    const result = await client.callTool({ name: 'load_firmware', arguments: { path } });
    expect(result.content).toEqual([{ type: 'text', text: 'loaded' }]);
    expect((await got).equals(bytes)).toBe(true);
  }, 60_000);
});
