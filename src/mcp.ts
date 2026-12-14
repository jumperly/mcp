import {
  type CallToolResult,
  Server,
  type Tool,
  type Transport,
} from '@modelcontextprotocol/server';
import { type StdioServerHandle, serveStdio } from '@modelcontextprotocol/server/stdio';
import { type EditorLink, NoTabError, type ToolOutcome } from './hub';
import type { TabOpener } from './opener';
import type { AgentToolDef, AgentToolsFile } from './protocol/agent-protocol';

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
 * `opener` and goes again, once.
 */
export function createMcpServer(deps: {
  link: EditorLink;
  opener: TabOpener;
  fetchTools: () => Promise<AgentToolsFile | null>;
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
    const first = await relay(name, args, signal);
    if (first !== NO_TAB) return first;
    const { connected, link } = await deps.opener.ensureTab(signal);
    if (connected) {
      const again = await relay(name, args, signal);
      if (again !== NO_TAB) return again;
    }
    return toolError(deps.link.problem?.() ?? noTabText(link));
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
