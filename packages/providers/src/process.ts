import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

/** Variables a CLI provider needs to find its login, temp files and the network. */
const baseEnvironment = [
  'HOME', 'USERPROFILE', 'PATH', 'Path', 'PATHEXT', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'USER', 'LOGNAME',
  'SHELL', 'SystemRoot', 'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'ComSpec', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
];
const running = new Set<ChildProcess>();
let exitHook = false;

/** Copies only the base allowlist and the provider's own variables. Nothing else from AICC's environment. */
export function allowEnvironment(extra: string[], env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of [...baseEnvironment, ...extra]) if (env[key] !== undefined) result[key] = env[key];
  return result;
}

export function executableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    const script = /\.(c|m)?js$/.test(path);
    accessSync(path, process.platform === 'win32' || script ? constants.R_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds a provider CLI: the override variable (absolute path), then the name on PATH, then known
 * install locations. Returns null when it is not installed.
 */
export function findExecutable(
  override: string | null, name: string, fallbacks: string[], env: NodeJS.ProcessEnv = process.env,
  /** On Windows, the package script behind an npm `.cmd` shim, e.g. `@openai/codex/bin/codex.js`; it runs on Node. */
  npmScript?: string, platform: NodeJS.Platform = process.platform,
): string | null {
  const configured = override ? env[override] : undefined;
  if (configured) {
    if (!isAbsolute(configured) || !executableFile(configured)) {
      throw new Error(`${override} must be an absolute path to an existing executable`);
    }
    return configured;
  }
  const windows = platform === 'win32';
  const file = windows ? `${name}.exe` : name;
  const directories = (env.PATH ?? env.Path ?? '').split(windows ? ';' : delimiter).filter(Boolean);
  for (const directory of directories) {
    const candidate = join(directory, file);
    if (executableFile(candidate)) return candidate;
  }
  if (windows && npmScript) {
    for (const directory of directories) {
      const script = join(directory, 'node_modules', ...npmScript.split('/'));
      if (statSync(join(directory, `${name}.cmd`), { throwIfNoEntry: false })?.isFile() && executableFile(script)) return script;
    }
  }
  return fallbacks.find(executableFile) ?? null;
}

/** A JavaScript entry point (test fixtures, wrappers) runs on the current Node binary. */
export function command(executable: string): [string, string[]] {
  return /\.(c|m)?js$/.test(executable) ? [process.execPath, [executable]] : [executable, []];
}

/** Ends a provider process and everything it started (its process group on POSIX, `taskkill /T` on Windows). */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    if (child.exitCode === null && child.signalCode === null) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // ESRCH: the group is already gone.
  }
}

/** Kills tracked provider processes when the worker exits, however it exits. */
export function track(child: ChildProcess): void {
  running.add(child);
  child.once('exit', () => running.delete(child));
  if (!exitHook) {
    exitHook = true;
    process.once('exit', () => running.forEach(killTree));
  }
}
