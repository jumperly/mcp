import { type EditorLink, NoTabError, type ToolOutcome, waitAmong } from '../src/hub';
import type { AgentToolsFile } from '../src/protocol/agent-protocol';

export interface FakeCall {
  tool: string;
  args: unknown;
  signal: AbortSignal;
}

/**
 * An editor link the test drives: a tab comes and goes with `connectTab` / `disconnectTab`, calls
 * are recorded and answered by `answer` (the default one says `ok` with the tool's name). Without a
 * tab a call rejects `NoTabError`, unless `answer` settles it first (the hub answers a bad name or
 * bad arguments that way). `waitForTab` uses `setTimeout`, so fake timers drive it.
 */
export class FakeLink implements EditorLink {
  connected = false;
  list: AgentToolsFile | null = null;
  readonly calls: FakeCall[] = [];
  openRequests = 0;
  closed = false;
  /** What `problem()` says: set it to play a port another program holds. */
  problemText: string | null = null;
  /** Answers a call before the tab check; `undefined` lets it go on to the tab. */
  early: (call: FakeCall) => ToolOutcome | undefined = () => undefined;
  answer: (call: FakeCall) => Promise<ToolOutcome> = async (call) => ({
    ok: true,
    content: [{ type: 'text', text: `ok ${call.tool}` }],
  });
  private readonly listeners = new Set<(what: 'tab' | 'tools') => void>();
  private readonly waiters = new Set<(connected: boolean) => void>();

  tabConnected(): boolean {
    return this.connected;
  }

  tools(): AgentToolsFile | null {
    return this.list;
  }

  call(tool: string, args: unknown, signal: AbortSignal): Promise<ToolOutcome> {
    const call = { tool, args, signal };
    this.calls.push(call);
    const early = this.early(call);
    if (early) return Promise.resolve(early);
    if (!this.connected) return Promise.reject(new NoTabError());
    return this.answer(call);
  }

  waitForTab(ms: number, signal: AbortSignal): Promise<boolean> {
    if (this.connected) return Promise.resolve(true);
    return waitAmong(this.waiters, ms, signal);
  }

  requestOpen(): void {
    this.openRequests++;
  }

  problem(): string | null {
    return this.problemText;
  }

  onChange(fn: (what: 'tab' | 'tools') => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  /** A tab connects; with `tools`, its list replaces the last one (`tools` fires when it differs). */
  connectTab(tools?: AgentToolsFile): void {
    this.connected = true;
    if (tools && JSON.stringify(tools) !== JSON.stringify(this.list)) {
      this.list = tools;
      this.emit('tools');
    }
    this.emit('tab');
    for (const w of [...this.waiters]) w(true);
  }

  /** The tab leaves; its list stays (`Hub.tools()` keeps the last one). */
  disconnectTab(): void {
    this.connected = false;
    this.emit('tab');
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  private emit(what: 'tab' | 'tools'): void {
    for (const fn of [...this.listeners]) fn(what);
  }
}
