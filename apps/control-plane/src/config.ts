import { homedir, platform } from 'node:os';
import { isAbsolute, join } from 'node:path';

export function getDatabaseFile(): string {
  const configured = process.env.AICC_DATA_DIR;
  if (configured !== undefined) {
    if (!isAbsolute(configured)) throw new Error('AICC_DATA_DIR must be an absolute path');
    return join(configured, 'aicc.sqlite');
  }

  const home = homedir();
  let base: string;
  switch (platform()) {
    case 'win32':
      base = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
      break;
    case 'darwin':
      base = join(home, 'Library', 'Application Support');
      break;
    default:
      base = process.env.XDG_DATA_HOME || join(home, '.local', 'share');
      break;
  }
  return join(base, 'aicc', 'aicc.sqlite');
}

export function getPort(): number {
  const configured = process.env.AICC_PORT;
  if (configured === undefined) return 4310;
  const port = Number(configured);
  if (!/^\d{1,5}$/.test(configured) || port < 1 || port > 65535) throw new Error('AICC_PORT must be a port number');
  return port;
}

export function getOllamaTimeoutMs(): number {
  const configured = process.env.AICC_OLLAMA_TIMEOUT_MS;
  if (configured === undefined) return 10 * 60_000;
  const value = Number(configured);
  if (!/^\d{1,9}$/.test(configured) || value < 1000) throw new Error('AICC_OLLAMA_TIMEOUT_MS must be at least 1000');
  return value;
}
