import { spawn } from 'node:child_process';

/**
 * The program that opens `url` in the default browser and its arguments. No shell is involved: the
 * link reaches the program as one argument whatever characters it holds (`&` included).
 */
export function browserCommand(
  platform: NodeJS.Platform,
  url: string,
): { command: string; args: string[] } {
  if (platform === 'win32')
    return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url] };
  if (platform === 'darwin') return { command: 'open', args: [url] };
  return { command: 'xdg-open', args: [url] };
}

/**
 * Opens `url` in the default browser, detached from this process. A failure (no opener on the
 * machine) is one line in `log`, nothing more: the agent's error text carries the link for the
 * person to open by hand. The line names the program, not the link (it holds the pairing code).
 */
export function openInBrowser(url: string, log?: (line: string) => void): void {
  const { command, args } = browserCommand(process.platform, url);
  const failed = (err: unknown) =>
    log?.(
      `cannot open the browser with ${command}: ${err instanceof Error ? err.message : String(err)}`,
    );
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
    });
    child.on('error', failed);
    child.unref();
  } catch (err) {
    // spawn throws synchronously only for bad arguments; nothing to do but go without a browser.
    failed(err);
  }
}
