import { type AgentToolsFile, AgentToolsFileSchema } from './protocol/agent-protocol';

/** How long the tools file may take, from the request to the parsed body. */
export const TOOLS_FILE_TIMEOUT_MS = 5_000;

/**
 * `GET <appUrl>/agent-tools.json`: the tool list the web app publishes, for an agent that asks
 * before any editor tab has connected. Null on any failure: no answer within `timeoutMs`, a status
 * other than 2xx, a body that is not JSON or not a tools file. `log` gets one line about a failure,
 * with the address and the reason.
 */
export async function fetchToolsFile(
  appUrl: string,
  opts: { timeoutMs?: number; fetch?: typeof fetch; log?: (line: string) => void } = {},
): Promise<AgentToolsFile | null> {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? TOOLS_FILE_TIMEOUT_MS;
  const url = new URL('agent-tools.json', appUrl.endsWith('/') ? appUrl : `${appUrl}/`).href;
  const abort = new AbortController();

  /** The tools file, or why there is none. */
  const load = async (): Promise<AgentToolsFile | string> => {
    let res: Response;
    try {
      res = await doFetch(url, {
        signal: abort.signal,
        headers: { accept: 'application/json' },
      });
    } catch (err) {
      return `the request failed (${reasonOf(err)})`;
    }
    if (!res.ok) return `HTTP ${res.status}`;
    let body: unknown;
    try {
      body = await res.json();
    } catch (err) {
      return `the answer is not JSON (${reasonOf(err)})`;
    }
    const parsed = AgentToolsFileSchema.safeParse(body);
    if (parsed.success) return parsed.data;
    const issue = parsed.error.issues[0];
    return `the answer is not a tools file (${issue?.path.join('.') || 'the file'}: ${issue?.message})`;
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<string>((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve(`no answer within ${timeoutMs} ms`);
    }, timeoutMs);
  });
  try {
    // The request the deadline aborts settles later, unheard: one line per failure.
    const outcome = await Promise.race([load(), deadline]);
    if (typeof outcome !== 'string') return outcome;
    opts.log?.(`the tool list ${url} could not be loaded: ${outcome}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The message of an error; for a failed fetch its cause, which names the address it tried
 * (`connect ECONNREFUSED 127.0.0.1:5173`), every address of a name that has several.
 */
function reasonOf(err: unknown): string {
  const cause = err instanceof Error && err.cause !== undefined ? err.cause : err;
  if (cause instanceof AggregateError && cause.errors.length)
    return cause.errors.map(reasonOf).join(', ');
  return cause instanceof Error ? cause.message || cause.name : String(cause);
}
