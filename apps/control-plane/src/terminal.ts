import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import type { TerminalPlatform, TerminalResult } from '@aicc/contracts';

export interface TerminalLaunch {
  command: string;
  args: string[];
  cwd: string;
}

/** POSIX shell single quotes: the text stays literal. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** An AppleScript string literal. */
function appleQuote(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * How to open a terminal in `directory`, optionally running `command` and keeping the window open, in the
 * order to try. Arguments go as an array: AICC builds no shell line of its own, except the one the target
 * shell runs, made from a catalogue command. Empty when this system has no known terminal.
 */
export function terminalLaunches(
  platform: TerminalPlatform,
  directory: string,
  command: string | null,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): TerminalLaunch[] {
  if (platform === 'win32') {
    const launches: TerminalLaunch[] = [];
    const wt = win32.join(env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps', 'wt.exe');
    const powershell = win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // Windows Terminal splits on semicolons. Pass the script as PowerShell's UTF-16LE encoded command.
    const shellArgs = command ? ['-NoExit', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')] : ['-NoExit'];
    if (env.LOCALAPPDATA && !directory.includes(';') && exists(wt)) {
      launches.push({ command: wt, args: ['-d', directory, ...(command ? [powershell, ...shellArgs] : [])], cwd: directory });
    }
    launches.push({ command: powershell, args: shellArgs, cwd: directory });
    return launches;
  }
  if (platform === 'darwin') {
    if (!command) return [{ command: 'open', args: ['-a', 'Terminal', directory], cwd: directory }];
    const script = `cd ${shellQuote(directory)} && ${command}`;
    return [{ command: 'osascript', args: ['-e', `tell application "Terminal" to do script ${appleQuote(script)}`, '-e', 'tell application "Terminal" to activate'], cwd: directory }];
  }
  const keepOpen = command ? ['bash', '-c', `${command}; exec bash`] : [];
  const terminals: Array<[string, string[]]> = [
    ['x-terminal-emulator', command ? ['-e', ...keepOpen] : []],
    ['gnome-terminal', command ? ['--', ...keepOpen] : []],
    ['konsole', command ? ['-e', ...keepOpen] : []],
    ['xterm', command ? ['-e', ...keepOpen] : []],
  ];
  const folders = (env.PATH ?? '').split(':').filter(Boolean);
  return terminals.flatMap(([name, args]) => {
    const found = folders.map((folder) => posix.join(folder, name)).find(exists);
    return found ? [{ command: found, args, cwd: directory }] : [];
  });
}

/** Whether a file is there. lstat, not stat: Windows app aliases such as wt.exe fail stat (and existsSync). */
export function present(path: string): boolean {
  return Boolean(lstatSync(path, { throwIfNoEntry: false }));
}

function launch({ command, args, cwd }: TerminalLaunch, env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', () => resolve(false));
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}

/** Opens a terminal, trying each known one; without any, the owner gets the command to run by hand. */
export async function openTerminal(directory: string, command: string | null, env: NodeJS.ProcessEnv = process.env): Promise<TerminalResult> {
  const platform = (['win32', 'darwin'].includes(process.platform) ? process.platform : 'linux') as TerminalPlatform;
  for (const attempt of terminalLaunches(platform, directory, command, env, present)) {
    if (await launch(attempt, env)) return { state: 'opened', terminal: platform === 'win32' ? win32.basename(attempt.command) : posix.basename(attempt.command) };
  }
  return { state: 'copy', command, directory };
}
