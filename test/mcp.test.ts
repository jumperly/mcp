import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INTERRUPTED, TAB_CLOSED } from '../src/hub';
import {
  NO_TOOLS_INSTRUCTIONS,
  OPEN_EDITOR_TOOL,
  TAB_LEFT_MID_FILE,
  createMcpServer,
} from '../src/mcp';
import type { TabOpener } from '../src/opener';
import {
  AGENT_FILE_ARG,
  AGENT_FILE_PIECE_MAX,
  AGENT_LOCAL_FILE_META,
  type AgentFilePiece,
  type AgentToolsFile,
} from '../src/protocol/agent-protocol';
import { FakeLink } from './fake-link';
import { TEST_TOOLS, sleep } from './helpers';

const LINK = 'https://app.jumperly.dev/#agent=ABCDEFGHJKLMNPQRSTUVWXYZ23';

/** The list a tab sends: one tool more than the file, other instructions. */
const TAB_TOOLS: AgentToolsFile = {
  rev: 2,
  instructions: 'The tab instructions.',
  tools: [
    ...TEST_TOOLS.tools,
    {
      name: 'add_part',
      title: 'Add a part',
      description: 'Places a part.',
      inputSchema: {
        type: 'object',
        properties: { type: { type: 'string' } },
        required: ['type'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
  ],
};

/** The list of a tab whose `load_firmware` takes a file the bridge reads. */
const FILE_TOOLS: AgentToolsFile = {
  rev: 3,
  instructions: 'The tab instructions.',
  tools: [
    ...TEST_TOOLS.tools,
    {
      name: 'load_firmware',
      title: 'Load a firmware file',
      description: 'Loads a file into a board.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' }, board: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      _meta: {
        [AGENT_LOCAL_FILE_META]: {
          param: 'path',
          extensions: ['.bin', '.hex'],
          maxBytes: 8 * 1024 * 1024,
        },
      },
    } as AgentToolsFile['tools'][number],
  ],
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Resolves once `check` holds, polling every 5 ms for at most `ms`. */
async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(5);
  }
}

interface Setup {
  link?: FakeLink;
  file?: AgentToolsFile | null;
  opener?: TabOpener['ensureTab'];
  client?: ConstructorParameters<typeof Client>[1];
  home?: string;
}

/** The bridge server over a linked in-memory pair, an SDK client on the other end. */
async function start(opts: Setup = {}) {
  const link = opts.link ?? new FakeLink();
  const fetchTools = vi.fn(async () => (opts.file === undefined ? TEST_TOOLS : opts.file));
  const ensureTab = vi.fn(
    opts.opener ?? (async (_signal: AbortSignal) => ({ connected: false, link: LINK })),
  );
  const server = createMcpServer({
    link,
    opener: { ensureTab },
    fetchTools,
    home: opts.home ?? tmpdir(),
    version: '1.2.3',
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client(
    { name: 'test-agent', version: '1.0.0' },
    { logger: {}, ...opts.client },
  );
  const listChanged: number[] = [];
  client.setNotificationHandler('notifications/tools/list_changed', () => {
    listChanged.push(Date.now());
  });
  await client.connect(clientSide);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return { link, fetchTools, ensureTab, server, client, listChanged };
}

const names = (tools: Array<{ name: string }>) => tools.map((t) => t.name);
const text = (t: string) => [{ type: 'text', text: t }];

describe('initialize', () => {
  it('names the server jumperly with its version and the instructions of the list', async () => {
    const { client } = await start();
    expect(client.getServerVersion()).toMatchObject({ name: 'jumperly', version: '1.2.3' });
    expect(client.getInstructions()).toBe(TEST_TOOLS.instructions);
    expect(client.getServerCapabilities()).toEqual({ tools: { listChanged: true } });
  });

  it('takes the instructions of a connected tab over the file', async () => {
    const link = new FakeLink();
    link.connectTab(TAB_TOOLS);
    const { client, fetchTools } = await start({ link });
    expect(client.getInstructions()).toBe(TAB_TOOLS.instructions);
    expect(fetchTools).not.toHaveBeenCalled();
  });

  it('without a list it tells the agent to call open_editor', async () => {
    const { client } = await start({ file: null });
    expect(client.getInstructions()).toBe(NO_TOOLS_INSTRUCTIONS);
    expect(NO_TOOLS_INSTRUCTIONS).toContain('open_editor');
  });
});

describe('tools/list', () => {
  it('without a tab: the tools of the file plus open_editor, the file fetched once', async () => {
    const { client, fetchTools } = await start();
    const { tools } = await client.listTools();
    expect(names(tools)).toEqual(['get_status', 'open_editor']);
    expect(tools[0]).toMatchObject({
      name: 'get_status',
      title: 'Status',
      description: 'The simulation status.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    });
    expect(tools[1]).toMatchObject({
      name: OPEN_EDITOR_TOOL.name,
      inputSchema: OPEN_EDITOR_TOOL.inputSchema,
    });
    await client.listTools({}, { cacheMode: 'bypass' });
    expect(fetchTools).toHaveBeenCalledTimes(1);
  });

  it('without a tab and without the file: only open_editor', async () => {
    const { client } = await start({ file: null });
    expect(names((await client.listTools()).tools)).toEqual(['open_editor']);
  });

  it('a fetch that throws counts as no file, with a line in the log', async () => {
    const link = new FakeLink();
    const log = vi.fn();
    const server = createMcpServer({
      link,
      opener: { ensureTab: vi.fn() },
      fetchTools: () => Promise.reject(new Error('offline')),
      home: tmpdir(),
      version: '1.2.3',
      log,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test-agent', version: '1.0.0' }, { logger: {} });
    await client.connect(clientSide);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });
    expect(names((await client.listTools()).tools)).toEqual(['open_editor']);
    expect(log.mock.calls.filter(([line]) => /offline/.test(line))).toHaveLength(1);
  });

  it('a tab list replaces the file: list_changed, then the tab tools', async () => {
    const { client, link, listChanged } = await start();
    expect(names((await client.listTools()).tools)).toEqual(['get_status', 'open_editor']);
    link.connectTab(TAB_TOOLS);
    await until(() => listChanged.length === 1);
    expect(names((await client.listTools()).tools)).toEqual([
      'get_status',
      'add_part',
      'open_editor',
    ]);
  });

  it('a tab with the same tools as the file: no list_changed', async () => {
    const { client, link, listChanged } = await start();
    await client.listTools();
    link.connectTab({ ...TEST_TOOLS, rev: 7 });
    await sleep(100);
    expect(listChanged).toEqual([]);
  });

  it('a list the tab changes later: list_changed again', async () => {
    const link = new FakeLink();
    link.connectTab(TEST_TOOLS);
    const { client, listChanged } = await start({ link });
    await client.listTools();
    link.connectTab(TAB_TOOLS);
    await until(() => listChanged.length === 1);
    expect(names((await client.listTools()).tools)).toContain('add_part');
  });

  it('an open_editor of the tab does not shadow the bridge one', async () => {
    const link = new FakeLink();
    link.connectTab({
      ...TEST_TOOLS,
      tools: [...TEST_TOOLS.tools, { ...TAB_TOOLS.tools[1], name: 'open_editor' } as never],
    });
    const { client } = await start({ link });
    const { tools } = await client.listTools();
    expect(names(tools)).toEqual(['get_status', 'open_editor']);
    expect(tools[1]?.title).toBe(OPEN_EDITOR_TOOL.title);
  });
});

describe('tools/call', () => {
  it('relays the name and the arguments, the content comes back as is', async () => {
    const link = new FakeLink();
    link.connected = true;
    const content = [
      { type: 'text' as const, text: '{"status":"idle"}' },
      { type: 'image' as const, mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ];
    link.answer = async () => ({ ok: true, content });
    const { client, ensureTab } = await start({ link });
    const result = await client.callTool({ name: 'get_status', arguments: { waitMs: 10 } });
    expect(link.calls).toHaveLength(1);
    expect(link.calls[0]).toMatchObject({ tool: 'get_status', args: { waitMs: 10 } });
    expect(result.content).toEqual(content);
    expect(result.isError).toBeFalsy();
    expect(ensureTab).not.toHaveBeenCalled();
  });

  it('sends {} for a call without arguments', async () => {
    const link = new FakeLink();
    link.connected = true;
    const { client } = await start({ link });
    await client.callTool({ name: 'get_status' });
    expect(link.calls[0]?.args).toEqual({});
  });

  it('a tool error is isError with its text', async () => {
    const link = new FakeLink();
    link.connected = true;
    link.answer = async () => ({ ok: false, error: 'unknown part "led9"' });
    const { client } = await start({ link });
    const result = await client.callTool({ name: 'update_part', arguments: { id: 'led9' } });
    expect(result).toMatchObject({ isError: true, content: text('unknown part "led9"') });
  });

  it('an error the link gives without a tab does not open the editor', async () => {
    const link = new FakeLink();
    link.early = () => ({ ok: false, error: 'the tool arguments must be an object' });
    const { client, ensureTab } = await start({ link });
    const result = await client.callTool({ name: 'get_status', arguments: {} });
    expect(result).toMatchObject({
      isError: true,
      content: text('the tool arguments must be an object'),
    });
    expect(ensureTab).not.toHaveBeenCalled();
  });

  it('a link call that rejects with another error is isError with its text, no ensureTab', async () => {
    const link = new FakeLink();
    link.connected = true;
    link.answer = () => Promise.reject(new Error('the hub sent a frame outside the protocol'));
    const { client, ensureTab } = await start({ link });
    const result = await client.callTool({ name: 'get_status', arguments: {} });
    expect(result).toMatchObject({
      isError: true,
      content: text('the hub sent a frame outside the protocol'),
    });
    expect(ensureTab).not.toHaveBeenCalled();
  });

  it('no tab: ensureTab, then the call once more', async () => {
    const link = new FakeLink();
    const { client, ensureTab } = await start({
      link,
      opener: async () => {
        link.connected = true;
        return { connected: true, link: LINK };
      },
    });
    const result = await client.callTool({ name: 'get_status', arguments: { a: 1 } });
    expect(ensureTab).toHaveBeenCalledTimes(1);
    expect(ensureTab.mock.calls[0]?.[0]).toBeInstanceOf(AbortSignal);
    expect(link.calls.map((c) => [c.tool, c.args])).toEqual([
      ['get_status', { a: 1 }],
      ['get_status', { a: 1 }],
    ]);
    expect(result).toMatchObject({ content: text('ok get_status') });
    expect(result.isError).toBeFalsy();
  });

  it('no tab and none after ensureTab: isError with the link, no second call', async () => {
    const { client, ensureTab, link } = await start();
    const result = await client.callTool({ name: 'get_status', arguments: {} });
    expect(ensureTab).toHaveBeenCalledTimes(1);
    expect(link.calls).toHaveLength(1);
    expect(result.isError).toBe(true);
    const [block] = result.content as Array<{ type: string; text: string }>;
    expect(block?.text).toContain(LINK);
    expect(block?.text).toMatch(/allow/i);
  });

  it('a tab that leaves again before the second call: isError with the link, one retry', async () => {
    const link = new FakeLink();
    const { client, ensureTab } = await start({
      link,
      opener: async () => ({ connected: true, link: LINK }),
    });
    const result = await client.callTool({ name: 'get_status', arguments: {} });
    expect(ensureTab).toHaveBeenCalledTimes(1);
    expect(link.calls).toHaveLength(2);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(LINK);
  });

  it('open_editor gives { connected, link } and calls no tab tool', async () => {
    const { client, ensureTab, link } = await start({
      opener: async () => ({ connected: true, link: LINK }),
    });
    const result = await client.callTool({ name: 'open_editor', arguments: {} });
    expect(ensureTab).toHaveBeenCalledTimes(1);
    expect(link.calls).toHaveLength(0);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')).toEqual({
      connected: true,
      link: LINK,
    });
  });

  it('open_editor without a tab says not connected, with the link', async () => {
    const { client } = await start();
    const result = await client.callTool({ name: 'open_editor' });
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')).toEqual({
      connected: false,
      link: LINK,
    });
  });

  it('open_editor while another program holds the port: an error with the advice, no link', async () => {
    const link = new FakeLink();
    link.problemText =
      'The Jumperly bridge cannot use port 3010 on 127.0.0.1: set JUMPERLY_MCP_PORT.';
    const { client, ensureTab } = await start({ link, file: null });
    const result = await client.callTool({ name: 'open_editor' });
    expect(ensureTab).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ isError: true, content: text(link.problemText) });
    expect(JSON.stringify(result.content)).not.toContain(LINK);
  });

  it('a tool call whose wait for the tab ends with the port held: the advice, not the link', async () => {
    const link = new FakeLink();
    const advice = 'The Jumperly bridge cannot use port 3010 on 127.0.0.1: set JUMPERLY_MCP_PORT.';
    const { client } = await start({
      link,
      opener: async () => {
        link.problemText = advice;
        return { connected: false, link: LINK };
      },
    });
    const result = await client.callTool({ name: 'get_status', arguments: {} });
    expect(result).toMatchObject({ isError: true, content: text(advice) });
  });

  it('a session begun without the list: open_editor brings the instructions of the tab', async () => {
    const link = new FakeLink();
    const { client } = await start({
      link,
      file: null,
      opener: async () => {
        link.connectTab(TAB_TOOLS);
        return { connected: true, link: LINK };
      },
    });
    expect(client.getInstructions()).toBe(NO_TOOLS_INSTRUCTIONS);
    const result = await client.callTool({ name: 'open_editor' });
    const blocks = result.content as Array<{ type: string; text: string }>;
    expect(blocks).toHaveLength(2);
    expect(JSON.parse(blocks[0]?.text ?? '')).toEqual({ connected: true, link: LINK });
    expect(blocks[1]?.type).toBe('text');
    expect(blocks[1]?.text).toContain(TAB_TOOLS.instructions);
  });

  it('open_editor brings no instructions without a tab or when the session had them', async () => {
    const noTab = await start({ file: null });
    const without = await noTab.client.callTool({ name: 'open_editor' });
    expect(without.content).toHaveLength(1);

    const link = new FakeLink();
    const withFile = await start({
      link,
      opener: async () => {
        link.connectTab(TAB_TOOLS);
        return { connected: true, link: LINK };
      },
    });
    expect(withFile.client.getInstructions()).toBe(TEST_TOOLS.instructions);
    const connected = await withFile.client.callTool({ name: 'open_editor' });
    expect(connected.content).toHaveLength(1);
  });

  it('a request the client cancels aborts the signal of the relayed call', async () => {
    const link = new FakeLink();
    link.connected = true;
    link.answer = (call) =>
      new Promise((resolve) =>
        call.signal.addEventListener('abort', () =>
          resolve({ ok: false, error: 'the call was cancelled' }),
        ),
      );
    const { client } = await start({ link });
    const abort = new AbortController();
    const result = client.callTool(
      { name: 'run_simulation', arguments: {} },
      { signal: abort.signal },
    );
    await until(() => link.calls.length === 1);
    expect(link.calls[0]?.signal.aborted).toBe(false);
    abort.abort();
    await expect(result).rejects.toThrow();
    await until(() => link.calls[0]?.signal.aborted === true);
  });

  it('a request the client cancels while waiting for a tab aborts the wait', async () => {
    let waitSignal: AbortSignal | undefined;
    const { client } = await start({
      opener: (signal) =>
        new Promise((resolve) => {
          waitSignal = signal;
          signal.addEventListener('abort', () => resolve({ connected: false, link: LINK }));
        }),
    });
    const abort = new AbortController();
    const result = client.callTool({ name: 'get_status', arguments: {} }, { signal: abort.signal });
    await until(() => waitSignal !== undefined);
    abort.abort();
    await expect(result).rejects.toThrow();
    await until(() => waitSignal?.aborted === true);
  });
});

describe('a tool that takes a local file', () => {
  /** A directory of its own with `name` of `bytes` in it: the path of the file. */
  function fileOf(name: string, bytes: Uint8Array | string): string {
    const dir = mkdtempSync(join(tmpdir(), 'jumperly-mcp-call-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  }

  /** A link with a tab that declares `load_firmware`. */
  function tabLink(): FakeLink {
    const link = new FakeLink();
    link.connectTab(FILE_TOOLS);
    return link;
  }

  const pieceOf = (args: unknown): AgentFilePiece =>
    (args as Record<string, AgentFilePiece>)[AGENT_FILE_ARG] as AgentFilePiece;

  /** Answers as the tab does: what it has of the file so far, the tool's result on the last piece. */
  const tabAnswer = (link: FakeLink) => {
    link.answer = async (call) => {
      const piece = pieceOf(call.args);
      const received = piece.offset + Buffer.from(piece.data, 'base64').length;
      return {
        ok: true,
        content: [
          {
            type: 'text',
            text: received < piece.size ? JSON.stringify({ received, size: piece.size }) : 'loaded',
          },
        ],
      };
    };
  };

  it('reads the file and sends it with the call, the other arguments as they came', async () => {
    const link = tabLink();
    tabAnswer(link);
    const path = fileOf('blink.hex', ':00000001FF');
    const { client, ensureTab } = await start({ link });
    const result = await client.callTool({
      name: 'load_firmware',
      arguments: { path, board: 'mcu1' },
    });
    expect(result).toMatchObject({ content: text('loaded') });
    expect(result.isError).toBeFalsy();
    expect(link.calls).toHaveLength(1);
    expect(link.calls[0]?.tool).toBe('load_firmware');
    const { [AGENT_FILE_ARG]: piece, ...rest } = link.calls[0]?.args as Record<string, unknown>;
    expect(rest).toEqual({ path, board: 'mcu1' });
    expect(piece).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{32}$/),
      size: 11,
      offset: 0,
      data: Buffer.from(':00000001FF').toString('base64'),
    });
    expect(ensureTab).not.toHaveBeenCalled();
  });

  it('a file larger than one piece goes as calls in order, the result is that of the last', async () => {
    const link = tabLink();
    tabAnswer(link);
    const bytes = Buffer.alloc(AGENT_FILE_PIECE_MAX + 100, 3);
    bytes[AGENT_FILE_PIECE_MAX] = 9;
    const path = fileOf('app.bin', bytes);
    const { client } = await start({ link });
    const result = await client.callTool({ name: 'load_firmware', arguments: { path } });
    expect(result.content).toEqual(text('loaded'));
    const pieces = link.calls.map((c) => pieceOf(c.args));
    expect(pieces.map((p) => [p.offset, p.size])).toEqual([
      [0, bytes.length],
      [AGENT_FILE_PIECE_MAX, bytes.length],
    ]);
    expect(pieces[0]?.id).toBe(pieces[1]?.id);
    expect(Buffer.concat(pieces.map((p) => Buffer.from(p.data, 'base64'))).equals(bytes)).toBe(
      true,
    );
  });

  it('a file it does not read: isError with the reason, no call and no tab', async () => {
    const { client, ensureTab, link } = await start({ file: FILE_TOOLS });
    const secret = fileOf('id_rsa', 'secret');
    const refused = await client.callTool({ name: 'load_firmware', arguments: { path: secret } });
    expect(refused).toMatchObject({
      isError: true,
      content: text('path: the file must be a .bin or .hex file, "id_rsa" is not'),
    });
    const relative = await client.callTool({
      name: 'load_firmware',
      arguments: { path: 'build/app.bin' },
    });
    expect(relative.isError).toBe(true);
    expect(JSON.stringify(relative.content)).toContain('is not an absolute path');
    const none = await client.callTool({ name: 'load_firmware', arguments: {} });
    expect(none).toMatchObject({
      isError: true,
      content: text('path: give the absolute path of the file'),
    });
    expect(link.calls).toEqual([]);
    expect(ensureTab).not.toHaveBeenCalled();
  });

  it('takes a path under ~ from the home directory it was given', async () => {
    const link = tabLink();
    tabAnswer(link);
    const path = fileOf('fw.bin', 'abc');
    const { client } = await start({ link, home: join(path, '..') });
    const result = await client.callTool({
      name: 'load_firmware',
      arguments: { path: '~/fw.bin' },
    });
    expect(result.content).toEqual(text('loaded'));
    expect(pieceOf(link.calls[0]?.args).data).toBe('YWJj');
  });

  it('no tab: the file tool of the tools file, ensureTab, then the first piece once more', async () => {
    const link = new FakeLink();
    tabAnswer(link);
    const path = fileOf('app.bin', 'abc');
    const { client, ensureTab } = await start({
      link,
      file: FILE_TOOLS,
      opener: async () => {
        link.connected = true;
        return { connected: true, link: LINK };
      },
    });
    const result = await client.callTool({ name: 'load_firmware', arguments: { path } });
    expect(ensureTab).toHaveBeenCalledTimes(1);
    expect(result.content).toEqual(text('loaded'));
    expect(link.calls).toHaveLength(2);
    expect(pieceOf(link.calls[1]?.args)).toEqual(pieceOf(link.calls[0]?.args));
  });

  it('no tab and none after ensureTab: isError with the link', async () => {
    const path = fileOf('app.bin', 'abc');
    const { client, ensureTab, link } = await start({ file: FILE_TOOLS });
    const result = await client.callTool({ name: 'load_firmware', arguments: { path } });
    expect(ensureTab).toHaveBeenCalledTimes(1);
    expect(link.calls).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(LINK);
  });

  it('a tab that leaves in the middle of a file: isError, no other tab is waited for', async () => {
    const link = tabLink();
    tabAnswer(link);
    const answer = link.answer;
    link.answer = async (call) => {
      const outcome = await answer(call);
      link.connected = false;
      return outcome;
    };
    const path = fileOf('app.bin', Buffer.alloc(AGENT_FILE_PIECE_MAX + 1, 1));
    const { client, ensureTab } = await start({ link });
    const result = await client.callTool({ name: 'load_firmware', arguments: { path } });
    expect(result).toMatchObject({
      isError: true,
      content: text(
        'the editor tab went away while the file was being sent; nothing was loaded, call the tool again',
      ),
    });
    expect(link.calls).toHaveLength(2);
    expect(ensureTab).not.toHaveBeenCalled();
  });

  it('an error the tab gives for a piece ends the call with it', async () => {
    const link = tabLink();
    link.answer = async () => ({ ok: false, error: 'simulation is running' });
    const path = fileOf('app.bin', Buffer.alloc(AGENT_FILE_PIECE_MAX + 1, 1));
    const { client } = await start({ link });
    const result = await client.callTool({ name: 'load_firmware', arguments: { path } });
    expect(result).toMatchObject({ isError: true, content: text('simulation is running') });
    expect(link.calls).toHaveLength(1);
  });

  it('a call the client cancels between pieces sends no further piece', async () => {
    const link = tabLink();
    tabAnswer(link);
    const answer = link.answer;
    const path = fileOf('app.bin', Buffer.alloc(2 * AGENT_FILE_PIECE_MAX + 1, 1));
    const controller = new AbortController();
    let answered = false;
    // The tab takes the first piece; the cancellation reaches the bridge before its answer does.
    link.answer = async (call) => {
      controller.abort();
      await until(() => call.signal.aborted);
      const outcome = await answer(call);
      answered = true;
      return outcome;
    };
    const { client } = await start({ link });
    await expect(
      client.callTool(
        { name: 'load_firmware', arguments: { path } },
        { signal: controller.signal },
      ),
    ).rejects.toThrow();
    await until(() => answered);
    // The next piece would go within the same turn of the event loop as the answer.
    await sleep(20);
    expect(link.calls).toHaveLength(1);
  });

  it('a link lost under a piece that is not the last says nothing was loaded', async () => {
    for (const lost of [TAB_CLOSED, INTERRUPTED]) {
      const link = tabLink();
      link.answer = async () => ({ ok: false, error: lost });
      const { client } = await start({ link });
      const long = fileOf('app.bin', Buffer.alloc(AGENT_FILE_PIECE_MAX + 1, 1));
      expect(
        await client.callTool({ name: 'load_firmware', arguments: { path: long } }),
      ).toMatchObject({ isError: true, content: text(TAB_LEFT_MID_FILE) });
      // Under the last piece the tool may have run: the text of the link stays.
      const short = fileOf('small.bin', 'abc');
      expect(
        await client.callTool({ name: 'load_firmware', arguments: { path: short } }),
      ).toMatchObject({ isError: true, content: text(lost) });
    }
  });

  it('a tab that brings the file tool only when it connects still gets the file', async () => {
    // The tools file is missing or older than the tool: the first try goes without the file.
    for (const file of [null, TEST_TOOLS]) {
      const link = new FakeLink();
      tabAnswer(link);
      const path = fileOf('app.bin', 'abc');
      const { client, ensureTab } = await start({
        link,
        file,
        opener: async () => {
          link.connectTab(FILE_TOOLS);
          return { connected: true, link: LINK };
        },
      });
      const result = await client.callTool({ name: 'load_firmware', arguments: { path } });
      expect(ensureTab).toHaveBeenCalledTimes(1);
      expect(result.content).toEqual(text('loaded'));
      expect(link.calls.map((c) => Object.keys(c.args as object))).toEqual([
        ['path'],
        ['path', AGENT_FILE_ARG],
      ]);
    }
  });

  it('a $file the agent sends itself never reaches the tab', async () => {
    const link = tabLink();
    tabAnswer(link);
    const forged = { id: 'f'.repeat(32), size: 3, offset: 0, data: 'eHl6' };
    const { client } = await start({ link });
    await client.callTool({
      name: 'get_status',
      arguments: { waitMs: 1, [AGENT_FILE_ARG]: forged },
    });
    expect(link.calls[0]?.args).toEqual({ waitMs: 1 });
    const path = fileOf('app.bin', 'abc');
    await client.callTool({
      name: 'load_firmware',
      arguments: { path, [AGENT_FILE_ARG]: forged },
    });
    expect(pieceOf(link.calls[1]?.args)).toMatchObject({ size: 3, data: 'YWJj' });
  });

  it('a tool without the declaration gets its arguments as they came, no file is read', async () => {
    const link = new FakeLink();
    link.connectTab(TAB_TOOLS);
    const { client } = await start({ link });
    const args = { path: join(tmpdir(), 'no-such-file.bin') };
    await client.callTool({ name: 'load_firmware', arguments: args });
    expect(link.calls.map((c) => c.args)).toEqual([args]);
  });

  it('logs the size of a file, neither its path nor its content', async () => {
    const link = tabLink();
    tabAnswer(link);
    const path = fileOf('secret-name.bin', 'secret-content');
    const log: string[] = [];
    const server = createMcpServer({
      link,
      opener: { ensureTab: async () => ({ connected: true, link: LINK }) },
      fetchTools: async () => null,
      home: tmpdir(),
      version: '1.2.3',
      log: (line) => log.push(line),
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test-agent', version: '1.0.0' }, { logger: {} });
    await client.connect(clientSide);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });
    await client.callTool({ name: 'load_firmware', arguments: { path } });
    expect(log).toEqual(['mcp: load_firmware: a file of 14 bytes in 1 call']);
  });
});

describe('close', () => {
  it('stops listening to the link and ends the connection', async () => {
    const { server, link, client } = await start();
    expect(link.listenerCount).toBe(1);
    let clientClosed = false;
    client.onclose = () => {
      clientClosed = true;
    };
    await server.close();
    expect(link.listenerCount).toBe(0);
    await until(() => clientClosed);
  });

  it('closed resolves when the agent ends the connection', async () => {
    const { server, client } = await start();
    let closed = false;
    void server.closed.then(() => {
      closed = true;
    });
    await sleep(20);
    expect(closed).toBe(false);
    await client.close();
    await until(() => closed);
  });
});

describe('the 2026-07-28 protocol revision', () => {
  it('serves discover, the tool list, calls and list changes to a modern client', async () => {
    const changes: string[][] = [];
    const link = new FakeLink();
    const { client, fetchTools } = await start({
      link,
      client: {
        versionNegotiation: { mode: { pin: '2026-07-28' } },
        listChanged: {
          tools: {
            debounceMs: 0,
            onChanged: (_err, tools) => {
              if (tools) changes.push(names(tools));
            },
          },
        },
      },
    });
    expect(client.getProtocolEra()).toBe('modern');
    expect(client.getInstructions()).toBe(TEST_TOOLS.instructions);
    expect(names((await client.listTools()).tools)).toEqual(['get_status', 'open_editor']);
    link.connectTab(TAB_TOOLS);
    await until(() => changes.length === 1);
    expect(changes[0]).toEqual(['get_status', 'add_part', 'open_editor']);
    const result = await client.callTool({ name: 'add_part', arguments: { type: 'led' } });
    expect(result.content).toEqual(text('ok add_part'));
    expect(fetchTools).toHaveBeenCalledTimes(1);
  });
});
