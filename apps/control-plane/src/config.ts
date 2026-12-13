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

function timeoutMs(name: string, fallback: number): number {
  const configured = process.env[name];
  if (configured === undefined) return fallback;
  const value = Number(configured);
  if (!/^\d{1,9}$/.test(configured) || value < 1000) throw new Error(`${name} must be at least 1000`);
  return value;
}

export function getOllamaTimeoutMs(): number {
  return timeoutMs('AICC_OLLAMA_TIMEOUT_MS', 10 * 60_000);
}

export function getCodexTimeoutMs(): number {
  return timeoutMs('AICC_CODEX_TIMEOUT_MS', 30 * 60_000);
}

export function getClaudeTimeoutMs(): number {
  return timeoutMs('AICC_CLAUDE_TIMEOUT_MS', 30 * 60_000);
}

/** Claude Code spend cap per run in USD (`--max-budget-usd`). The value is Claude Code's own estimate. */
export function getClaudeBudgetUsd(): number {
  const configured = process.env.AICC_CLAUDE_MAX_BUDGET_USD;
  if (configured === undefined) return 1;
  const value = Number(configured);
  if (!/^\d{1,4}(\.\d{1,4})?$/.test(configured) || value <= 0) throw new Error('AICC_CLAUDE_MAX_BUDGET_USD must be a positive amount');
  return value;
}

/**
 * Runs that may work at the same time, per agent. Subscriptions have usage limits and Ollama shares one
 * machine, so the defaults are small; a run over the limit waits in the queue.
 */
export function getParallelLimits(): { demo: number; ollama: number; codex: number; claude: number } {
  const limit = (name: string, fallback: number) => {
    const configured = process.env[name];
    if (configured === undefined) return fallback;
    const value = Number(configured);
    if (!/^\d{1,2}$/.test(configured) || value < 1 || value > 16) throw new Error(`${name} must be between 1 and 16`);
    return value;
  };
  return {
    demo: 4,
    ollama: limit('AICC_OLLAMA_PARALLEL', 1),
    codex: limit('AICC_CODEX_PARALLEL', 2),
    claude: limit('AICC_CLAUDE_PARALLEL', 2),
  };
}
