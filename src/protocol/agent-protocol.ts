import { z } from 'zod';

/**
 * Agent protocol v1 between the editor tab, the bridge's loopback hub and its peers (other bridge
 * processes of the same machine).
 *
 * `GET /agent/v1` on `127.0.0.1:<port>`, WebSocket subprotocol `jumperly-agent.1`. Text frames
 * only, one JSON object per frame, at most `AGENT_FRAME_MAX` bytes. A side closes the socket with
 * 1008 on a frame its schema rejects (an unknown type or field). The tools file a frame carries is
 * the exception: its objects keep unknown fields (see `AgentToolDefSchema`).
 *
 * Handshake, both sides prove they know the pairing code without sending it:
 * `hello { v, role, nonce }` ->
 * `challenge { nonce, proof: HMAC(code, hubProofInput(port, client nonce)) }` ->
 * `auth { proof: HMAC(code, clientProofInput(role, hub nonce)), ... }` -> `ready` or `refused`.
 *
 * This file imports only `zod`: `apps/mcp/src/protocol/agent-protocol.ts` is its byte-for-byte copy.
 */
export const AGENT_PROTOCOL_VERSION = 1;
export const AGENT_SUBPROTOCOL = 'jumperly-agent.1';
export const AGENT_PATH = '/agent/v1';
export const AGENT_DEFAULT_PORT = 3010;
/** The most bytes of one text frame. */
export const AGENT_FRAME_MAX = 4 * 1024 * 1024;
/** The pairing code: upper-case letters and digits without the look-alikes I, O, 0 and 1. */
export const AGENT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const AGENT_CODE_LENGTH = 26;
/** Exactly `AGENT_CODE_LENGTH` characters of `AGENT_CODE_ALPHABET`. */
export const AGENT_CODE_RE = new RegExp(`^[${AGENT_CODE_ALPHABET}]{${AGENT_CODE_LENGTH}}$`);

export type AgentRole = 'tab' | 'peer';

/**
 * What each side signs with HMAC-SHA256 keyed by the code.
 *
 * The hub signs before the client has proven anything, so it answers any `hello`. The `hub:` prefix
 * keeps that answer from being reflected on the same connection; the port keeps it from being
 * relayed across ports: a program on port A that forwards its victim's nonce to the real hub on
 * port B gets a proof for B, while the victim checks it with the port it dialed, A. The hub signs
 * the port it listens on, a client verifies with the port it dialed.
 */
export const hubProofInput = (port: number, clientNonce: string): string =>
  `hub:${port}:${clientNonce}`;
export const clientProofInput = (role: AgentRole, hubNonce: string): string =>
  `${role}:${hubNonce}`;

/** `<appUrl>/#agent=<code>`, with `@<port>` when the port is not the default. */
export function formatAgentLink(appUrl: string, code: string, port?: number): string {
  const base = appUrl.endsWith('/') ? appUrl : `${appUrl}/`;
  const at = port === undefined || port === AGENT_DEFAULT_PORT ? '' : `@${port}`;
  return `${base}#agent=${code}${at}`;
}

const HASH_RE = new RegExp(
  `^#agent=([${AGENT_CODE_ALPHABET}]{${AGENT_CODE_LENGTH}})(?:@([1-9][0-9]{3,4}))?$`,
);
const PORT_MIN = 1024;
const PORT_MAX = 65535;

/** The code and port of a pairing hash, or null for anything else. */
export function parseAgentHash(hash: string): { code: string; port: number } | null {
  const m = HASH_RE.exec(hash);
  if (!m) return null;
  const code = m[1] as string;
  const port = m[2] === undefined ? AGENT_DEFAULT_PORT : Number(m[2]);
  if (port < PORT_MIN || port > PORT_MAX) return null;
  return { code, port };
}

// --- Frames -------------------------------------------------------------------------------------

/** A nonce (16 random bytes) or an HMAC-SHA256 proof, base64url without padding. */
const base64url = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/, 'base64url, 16-64 characters');
/** Base64 (RFC 4648 section 4, padded, no line breaks), not empty. */
const base64 = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'base64')
  .refine((s) => s.length % 4 === 0, 'base64');
/** A call id, unique at its sender. */
const id = z.string().min(1).max(64);
/** A tool name as MCP allows it: what a tool definition declares. */
const toolName = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/, 'tool name');
/**
 * The tool a call asks for: any name, as the agent sent it. The hub relays it without checking it
 * against the tools file, and the tab answers an unknown tool with a tool error; a name outside the
 * MCP charset must not close the link.
 */
const calledTool = z.string().min(1).max(256);

export const AgentContentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }).strict(),
  z
    .object({
      type: z.literal('image'),
      mimeType: z.string().regex(/^image\/[a-z0-9.+-]+$/, 'image MIME type'),
      data: base64,
    })
    .strict(),
]);
export type AgentContent = z.infer<typeof AgentContentSchema>;

/*
 * The tools file, its tool definitions and their annotations are declared by the web app and change
 * with the site, not with the bridge package. They keep fields this file does not know (for example
 * MCP's `outputSchema` or `openWorldHint`), so an older bridge relays them unchanged; the known
 * fields stay required and typed. The frames around them stay strict.
 */
export const AgentToolDefSchema = z
  .object({
    name: toolName,
    title: z.string(),
    description: z.string(),
    /** JSON Schema 2020-12 with an object root; every other keyword passes as is. */
    inputSchema: z.object({ type: z.literal('object') }).catchall(z.unknown()),
    annotations: z
      .object({
        readOnlyHint: z.boolean(),
        destructiveHint: z.boolean().optional(),
        idempotentHint: z.boolean().optional(),
      })
      .passthrough(),
  })
  .passthrough();
export type AgentToolDef = z.infer<typeof AgentToolDefSchema>;

/**
 * A tool that takes a file of the computer the bridge runs on says so in its `_meta`, under this
 * key: `{ param, extensions, maxBytes }`. The agent names the file by its path in the argument
 * `param`. The bridge reads it (only with an extension the tool lists and the bridge itself allows,
 * at most `maxBytes` bytes) and sends it with the call, in pieces: see `AGENT_FILE_ARG`. A bridge
 * older than the key relays the call as it is, and the tab answers that the bridge is too old.
 */
export const AGENT_LOCAL_FILE_META = 'dev.jumperly/localFile';
export const AgentLocalFileSchema = z
  .object({
    /** The argument that holds the path. */
    param: z.string().min(1).max(64),
    /** The extensions the tool takes, in lower case with the dot (`.bin`). */
    extensions: z
      .array(z.string().regex(/^\.[a-z0-9]{1,8}$/, 'an extension such as ".bin"'))
      .min(1)
      .max(16),
    maxBytes: z.number().int().positive(),
  })
  .passthrough();
export type AgentLocalFile = z.infer<typeof AgentLocalFileSchema>;

/**
 * The argument a bridge adds to a call of such a tool: one piece of the file. A file larger than
 * `AGENT_FILE_PIECE_MAX` goes as several calls with the same other arguments, in order, the first
 * piece at offset 0; the tab answers each but the last with `{ received, size }` and runs the tool
 * on the last one. A field a later bridge adds is kept, as in a tool definition: a tab left open
 * for days meets bridges newer than itself.
 */
export const AGENT_FILE_ARG = '$file';
/** The most bytes of a file in one piece: its base64 and the rest of the call fit one frame. */
export const AGENT_FILE_PIECE_MAX = 2 * 1024 * 1024;
export const AgentFilePieceSchema = z
  .object({
    /** The same for every piece of one file: 16 random bytes in hex. */
    id: z.string().regex(/^[0-9a-f]{32}$/, '32 hex digits'),
    /** The size of the whole file in bytes. */
    size: z.number().int().positive(),
    /** Where this piece starts in the file. */
    offset: z.number().int().nonnegative(),
    data: base64,
  })
  .passthrough();
export type AgentFilePiece = z.infer<typeof AgentFilePieceSchema>;

/** `agent-tools.json` of the web app; `rev` grows with every change of the file. */
export const AgentToolsFileSchema = z
  .object({
    rev: z.number().int().positive(),
    instructions: z.string(),
    tools: z.array(AgentToolDefSchema),
  })
  .passthrough();
export type AgentToolsFile = z.infer<typeof AgentToolsFileSchema>;

const call = z
  .object({ t: z.literal('call'), id, tool: calledTool, args: z.record(z.string(), z.unknown()) })
  .strict();
const cancel = z.object({ t: z.literal('cancel'), id }).strict();
/** Two shapes under one tag, told apart by `ok`. */
const result = z.discriminatedUnion('ok', [
  z
    .object({
      t: z.literal('result'),
      id,
      ok: z.literal(true),
      content: z.array(AgentContentSchema),
    })
    .strict(),
  z.object({ t: z.literal('result'), id, ok: z.literal(false), error: z.string() }).strict(),
]);
const ping = z.object({ t: z.literal('ping') }).strict();
const pong = z.object({ t: z.literal('pong') }).strict();

/**
 * Frames the hub receives: `hello`, `auth`, `ping` and `pong` from a tab or a peer, `result` from
 * the tab, `call`, `cancel` and `open` from a peer.
 */
export const AgentToHubSchema = z.union([
  result,
  z.discriminatedUnion('t', [
    z
      .object({
        t: z.literal('hello'),
        v: z.literal(AGENT_PROTOCOL_VERSION),
        role: z.enum(['tab', 'peer']),
        nonce: base64url,
      })
      .strict(),
    z
      .object({
        t: z.literal('auth'),
        proof: base64url,
        /** The tab where the person has just consented: the connected tab gets `bye replaced`. */
        takeover: z.boolean().optional(),
        app: z
          .object({ version: z.string().min(1).max(64) })
          .strict()
          .optional(),
        tools: AgentToolsFileSchema.optional(),
      })
      .strict(),
    call,
    cancel,
    /** A peer asks the hub to get a tab open. */
    z
      .object({ t: z.literal('open') })
      .strict(),
    ping,
    pong,
  ]),
]);
export type AgentToHub = z.infer<typeof AgentToHubSchema>;

/**
 * Frames the hub sends: `challenge`, `ready`, `refused`, `ping` and `pong` to a tab or a peer,
 * `call`, `cancel` and `bye` to the tab, `result`, `tools` and `tab` to a peer.
 */
export const AgentFromHubSchema = z.union([
  result,
  z.discriminatedUnion('t', [
    z.object({ t: z.literal('challenge'), nonce: base64url, proof: base64url }).strict(),
    z.object({ t: z.literal('ready') }).strict(),
    z.object({ t: z.literal('refused'), reason: z.enum(['auth', 'busy']) }).strict(),
    call,
    cancel,
    /** The connected tab's tools: after `ready` and on every change. */
    z
      .object({ t: z.literal('tools'), tools: AgentToolsFileSchema })
      .strict(),
    z.object({ t: z.literal('tab'), connected: z.boolean() }).strict(),
    z.object({ t: z.literal('bye'), reason: z.enum(['replaced']) }).strict(),
    ping,
    pong,
  ]),
]);
export type AgentFromHub = z.infer<typeof AgentFromHubSchema>;
