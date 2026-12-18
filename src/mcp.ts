import {
  type CallToolResult,
  Server,
  type Tool,
  type Transport,
} from '@modelcontextprotocol/server';
import { type StdioServerHandle, serveStdio } from '@modelcontextprotocol/server/stdio';
import { type EditorLink, INTERRUPTED, NoTabError, TAB_CLOSED, type ToolOutcome } from './hub';
import { LocalFileError, filePieces, localFileOf, readLocalFile } from './local-file';
import type { TabOpener } from './opener';
import {
  AGENT_FILE_ARG,
  AGENT_FILE_PIECE_MAX,
  type AgentLocalFile,
  type AgentToolDef,
  type AgentToolsFile,
} from './protocol/agent-protocol';

export const SERVER_NAME = 'jumperly';

/** The bridge's own tool: the others come from the editor and run in its tab. */
export const OPEN_EDITOR_TOOL: AgentToolDef = {
  name: 'open_editor',
  title: 'Open the editor',
  description:
    'Gets the Jumperly editor tab connected: waits a few seconds for an open tab, otherwise opens ' +
    'the pairing link in the default browser (unless the bridge is set not to) and waits up to ' +
    '90 s for the person to allow the agent. Returns { connected, link }; when not connected, ask ' +
    'the person to open the link and allow the agent. When the bridge cannot use its port, the ' +
    'result is an error that says what to change. The other tools do this by themselves; call ' +
    'this one to connect ahead of time or when only this tool is listed. When the session began ' +
    'without the tool list, the instructions for the tools follow in a second text block.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, idempotentHint: true },
};

/** The instructions when neither a tab nor the tools file gave a tool list. */
export const NO_TOOLS_INSTRUCTIONS =
  'Jumperly is a circuit editor and microcontroller simulator open in a browser tab; its tools ' +
  'work on the project open there. The tool list could not be loaded yet: call open_editor to ' +
  'connect the editor tab, and the full list follows.';

/**
 * The second block of an `open_editor` result in a session whose `instructions` were the short
 * fallback: the SDK fixes them per connection, so the list's own come this way (once a tab gave it).
 */
export function lateInstructionsText(instructions: string): string {
  return `Instructions for the Jumperly tools (this session began before they could be loaded):\n\n${instructions}`;
}

/** What a call tells the agent when no tab came. */
export function noTabText(link: string): string {
  return [
    `No Jumperly editor tab is connected. Ask the person to open ${link} in a browser and to allow`,
    'the agent in the dialog that appears (when the editor is already open with the agent turned',
    'off, they turn it on in the agent menu of its header), then call the tool again.',
  ].join(' ');
}

export interface McpBridge {
  /** Serves MCP on `transport`: the 2025 `initialize` era and the 2026-07-28 one. */
  connect(transport: Transport): Promise<void>;
  /** Resolves when a connection ends: the agent closed its side, or `close()`. */
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

/** What a call tells the agent when the tab left with a part of a file. */
export const TAB_LEFT_MID_FILE =
  'the editor tab went away while the file was being sent; nothing was loaded, call the tool again';

/** No tab took the call: the caller gets one. */
const NO_TAB = Symbol('no tab');

const toolError = (text: string): CallToolResult => ({
  content: [{ type: 'text', text }],
  isError: true,
});

/**
 * The MCP side of the bridge, on the SDK's low-level server: the tool list comes as ready JSON
 * Schemas (the connected tab's, else the tools file's) plus `open_editor`; every other call goes
 * to the tab through `link`, its content back as is. A call without a tab gets one through
 * `opener` and goes again, once. A tool that declares a local file gets it read here (the tab
 * cannot read a path) and sent with the call, a large one over several calls.
 */
export function createMcpServer(deps: {
  link: EditorLink;
  opener: TabOpener;
  fetchTools: () => Promise<AgentToolsFile | null>;
  /** The home directory: a leading `~` of a file path. */
  home: string;
  version: string;
  log?: (line: string) => void;
}): McpBridge {
  const log = (line: string) => deps.log?.(`mcp: ${line}`);
  const servers = new Set<Server>();
  const connections = new Set<StdioServerHandle>();
  let file: Promise<AgentToolsFile | null> | undefined;
  /** The tools of the last `tools/list` answer (JSON): a tab list that differs is announced. */
  let listed: string | undefined;
  let markClosed = () => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });

  /** The connected tab's list (the last one after it leaves), else the tools file (fetched once). */
  async function currentList(): Promise<AgentToolsFile | null> {
    const fromTab = deps.link.tools();
    if (fromTab) return fromTab;
    file ??= deps.fetchTools().catch((err: unknown) => {
      log(`tool list: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    const fromFile = await file;
    return deps.link.tools() ?? fromFile;
  }

  const toolsOf = (list: AgentToolsFile | null): AgentToolDef[] => [
    ...(list?.tools ?? []).filter((t) => t.name !== OPEN_EDITOR_TOOL.name),
    OPEN_EDITOR_TOOL,
  ];

  const unsubscribe = deps.link.onChange((what) => {
    if (what !== 'tools' || listed === undefined) return;
    const next = JSON.stringify(toolsOf(deps.link.tools()));
    if (next === listed) return;
    listed = next;
    for (const server of servers)
      server.sendToolListChanged().catch((err: Error) => log(`list_changed: ${err.message}`));
  });

  /** The call's result, or NO_TAB when no tab is connected to take it. */
  async function relay(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<CallToolResult | typeof NO_TAB> {
    let outcome: ToolOutcome;
    try {
      outcome = await deps.link.call(name, args, signal);
    } catch (err) {
      if (err instanceof NoTabError) return NO_TAB;
      outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    return outcome.ok ? { content: outcome.content } : toolError(outcome.error);
  }

  /** `withInstructions`: the connection began without a list, so `open_editor` brings them. */
  async function callTool(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    withInstructions: boolean,
  ): Promise<CallToolResult> {
    if (name === OPEN_EDITOR_TOOL.name) {
      const state = await deps.opener.ensureTab(signal);
      // The pairing link leads nowhere while another program holds the port: the advice does.
      const problem = state.connected ? null : (deps.link.problem?.() ?? null);
      if (problem) return toolError(problem);
      const content: CallToolResult['content'] = [{ type: 'text', text: JSON.stringify(state) }];
      const list = withInstructions && state.connected ? deps.link.tools() : null;
      if (list) content.push({ type: 'text', text: lateInstructionsText(list.instructions) });
      return { content };
    }
    // The piece of a file is the bridge's to add: one an agent sends is not what a disk holds.
    const { [AGENT_FILE_ARG]: _forged, ...own } = args;
    const file = fileOf(await currentList(), name);
    return file ? sendFile(name, own, file, signal) : relayWithTab(name, own, signal);
  }

  /** What `list` declares about a file argument of the tool `name`. */
  const fileOf = (list: AgentToolsFile | null, name: string): AgentLocalFile | null =>
    localFileOf(list?.tools.find((t) => t.name === name));

  /**
   * The call's result; without a tab, one is waited for (and opened) and the call goes again.
   * `whole`: the call is not a piece of a file yet, so a tab that declares a file for the tool
   * when it connects (the tools file was missing or older than the tool) gets the file.
   */
  async function relayWithTab(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    whole = true,
  ): Promise<CallToolResult> {
    const first = await relay(name, args, signal);
    if (first !== NO_TAB) return first;
    const { connected, link } = await deps.opener.ensureTab(signal);
    if (connected) {
      const file = whole ? fileOf(deps.link.tools(), name) : null;
      if (file) return sendFile(name, args, file, signal);
      const again = await relay(name, args, signal);
      if (again !== NO_TAB) return again;
    }
    return toolError(deps.link.problem?.() ?? noTabText(link));
  }

  /** Whether a call ended because the link to the tab was lost, not by the tab's answer. */
  const linkLost = (result: CallToolResult): boolean => {
    const [block] = result.content;
    return block?.type === 'text' && (block.text === TAB_CLOSED || block.text === INTERRUPTED);
  };

  /**
   * A call of a tool that takes a local file: the file is read first (a path it does not read
   * opens no editor), then goes piece by piece, each a call of the tool with the agent's arguments
   * and the piece. The tab answers a piece that is not the last with what it has, so only the last
   * answer is the tool's; an error of any piece ends the call. A link lost under a piece that is
   * not the last loaded nothing, whatever the link's own text says about a call that may have run.
   */
  async function sendFile(
    name: string,
    args: Record<string, unknown>,
    file: AgentLocalFile,
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    let bytes: Buffer;
    try {
      bytes = await readLocalFile(args[file.param], file, deps.home);
    } catch (err) {
      if (err instanceof LocalFileError) return toolError(err.message);
      throw err;
    }
    let result: CallToolResult | undefined;
    let calls = 0;
    for (const piece of filePieces(bytes)) {
      if (signal.aborted) return toolError('the call was cancelled');
      const withPiece = { ...args, [AGENT_FILE_ARG]: piece };
      // Only the first piece waits for a tab: one that comes later has not got the pieces before.
      const sent: CallToolResult | typeof NO_TAB =
        calls === 0
          ? await relayWithTab(name, withPiece, signal, false)
          : await relay(name, withPiece, signal);
      if (sent === NO_TAB) return toolError(TAB_LEFT_MID_FILE);
      const last = piece.offset + AGENT_FILE_PIECE_MAX >= piece.size;
      if (sent.isError) return !last && linkLost(sent) ? toolError(TAB_LEFT_MID_FILE) : sent;
      result = sent;
      calls++;
    }
    log(`${name}: a file of ${bytes.length} bytes in ${calls} call${calls === 1 ? '' : 's'}`);
    return result ?? toolError(`${file.param}: the file is empty`);
  }

  /**
   * One server per connection, built when the agent opens it (twice when a 2026-07-28 probe falls
   * back to `initialize`): `instructions` are fixed at construction and come from the list.
   */
  async function newServer(): Promise<Server> {
    const list = await currentList();
    const server = new Server(
      { name: SERVER_NAME, title: 'Jumperly', version: deps.version },
      {
        capabilities: { tools: { listChanged: true } },
        instructions: list ? list.instructions : NO_TOOLS_INSTRUCTIONS,
      },
    );
    server.setRequestHandler('tools/list', async () => {
      const tools = toolsOf(await currentList());
      listed = JSON.stringify(tools);
      // The definitions are the tab's JSON Schemas, passed on unchanged.
      return { tools: tools as unknown as Tool[] };
    });
    server.setRequestHandler('tools/call', (request, ctx) =>
      callTool(request.params.name, request.params.arguments ?? {}, ctx.mcpReq.signal, !list),
    );
    server.onerror = (err) => log(err.message);
    server.onclose = () => {
      servers.delete(server);
    };
    servers.add(server);
    return server;
  }

  return {
    closed,

    async connect(transport) {
      const handle = serveStdio(newServer, {
        transport,
        onerror: (err) => log(err.message),
      });
      connections.add(handle);
      // `serveStdio` owns the transport's callbacks; this one runs after its own.
      const entryOnClose = transport.onclose;
      transport.onclose = () => {
        entryOnClose?.();
        connections.delete(handle);
        markClosed();
      };
    },

    async close() {
      unsubscribe();
      await Promise.all([...connections].map((handle) => handle.close()));
      connections.clear();
      markClosed();
    },
  };
}
