import { isControlPlaneHealth } from '@aicc/contracts';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, posix, win32 } from 'node:path';

/** A process to start: the executable and its arguments, never passed through a shell. */
export interface Launch {
  command: string;
  args: string[];
}

/** Browsers that can open AICC as an app window, in order of preference for each system. */
export function browserCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'win32') {
    const under = (base: string | undefined, ...parts: string[]) => (base ? [win32.join(base, ...parts)] : []);
    const edge = ['Microsoft', 'Edge', 'Application', 'msedge.exe'];
    const chrome = ['Google', 'Chrome', 'Application', 'chrome.exe'];
    return [
      ...under(env['ProgramFiles(x86)'], ...edge),
      ...under(env.ProgramFiles, ...edge),
      ...under(env.LOCALAPPDATA, ...chrome),
      ...under(env.ProgramFiles, ...chrome),
      ...under(env['ProgramFiles(x86)'], ...chrome),
    ];
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  const directories = (env.PATH ?? '').split(':').filter(Boolean);
  return ['google-chrome', 'chromium', 'microsoft-edge'].flatMap((name) => directories.map((directory) => posix.join(directory, name)));
}

export function pickBrowser(candidates: string[], exists: (path: string) => boolean): string | null {
  return candidates.find(exists) ?? null;
}

/** The window keeps its own browser profile next to the AICC database. */
export function windowProfileDir(databaseFile: string): string {
  return join(dirname(databaseFile), 'window-profile');
}

export function windowLaunch(browser: string | null, url: string, profileDir: string, platform: NodeJS.Platform): Launch {
  if (browser) {
    return {
      command: browser,
      args: [`--app=${url}`, `--user-data-dir=${profileDir}`, '--window-size=1400,900', '--no-first-run', '--no-default-browser-check'],
    };
  }
  const opener = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open';
  return { command: opener, args: [url] };
}

export function windowUrl(port: number): string {
  return `http://127.0.0.1:${port}/`;
}

/** What listens on the AICC address: AICC itself, another program, or nothing. */
export async function probe(url: string, fetchImpl: typeof fetch = fetch): Promise<'aicc' | 'other' | 'free'> {
  try {
    const response = await fetchImpl(new URL('/api/health', url), { signal: AbortSignal.timeout(1500) });
    const body: unknown = await response.json().catch(() => null);
    return isControlPlaneHealth(body) ? 'aicc' : 'other';
  } catch (error) {
    // Only a refused connection means nothing listens; a reset, a timeout or any other answer is someone else.
    const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
    return cause?.code === 'ECONNREFUSED' ? 'free' : 'other';
  }
}

/** Starts a process detached from AICC; `onError` hears when it cannot start at all. */
export function launchDetached({ command, args }: Launch, onError: (error: Error) => void): void {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', onError);
  child.unref();
}

/** Opens AICC in an app window of an installed browser, or in the default browser when none is found. */
export function openWindow(url: string, databaseFile: string, onError: (error: Error) => void): { browser: string | null } {
  const browser = pickBrowser(browserCandidates(process.platform, process.env), existsSync);
  launchDetached(windowLaunch(browser, url, windowProfileDir(databaseFile), process.platform), onError);
  return { browser };
}
