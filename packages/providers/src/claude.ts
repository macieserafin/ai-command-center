import type { ProviderStatus, RunUsage, WorkerOutput } from '@aicc/contracts';
import { spawn, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { allowEnvironment, command, findExecutable, killTree, track } from './process.js';

export const CLAUDE_PROFILE = 'P1 · tylko odczyt';
/** Oldest Claude Code release that enforces `--max-budget-usd`. */
export const MINIMUM_CLAUDE_VERSION = '2.1.217';
export const CLAUDE_TOOLS = ['Read', 'Grep', 'Glob'];
export const CLAUDE_MODELS = ['sonnet', 'opus', 'haiku'];

const fallbacks = [join(homedir(), '.claude', 'local', 'claude'), join(homedir(), '.local', 'bin', 'claude')];
const flushMs = 300;
const flushChars = 1500;

/**
 * Profile P1 for `claude -p`: API key only (`--bare` reads no subscription login, hooks, skills, MCP
 * servers or CLAUDE.md), read-only built-in tools, no MCP tools, and `dontAsk`, which denies anything
 * that would need approval, including reads outside the working directory.
 */
export function claudeArgs(model: string | null, budgetUsd: number): string[] {
  return [
    '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--bare',
    '--tools', CLAUDE_TOOLS.join(','), '--disallowedTools', 'mcp__*', '--strict-mcp-config',
    '--permission-mode', 'dontAsk', '--max-budget-usd', String(budgetUsd),
    ...(model ? ['--model', model] : []),
  ];
}

/** Claude Code gets the base allowlist plus its API key and config directory. */
export function claudeEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return allowEnvironment(['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR'], env);
}

/** `AICC_CLAUDE_PATH` (absolute), then `claude` on PATH, then the native installer locations. */
export function resolveClaudeExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  return findExecutable('AICC_CLAUDE_PATH', 'claude', fallbacks, env);
}

function older(version: string, minimum: string): boolean {
  const a = version.split('.').map(Number);
  const b = minimum.split('.').map(Number);
  for (let index = 0; index < b.length; index += 1) {
    if ((a[index] ?? 0) !== b[index]) return (a[index] ?? 0) < b[index];
  }
  return false;
}

export async function checkClaude(executable: string | null, budgetUsd: number, env: NodeJS.ProcessEnv = process.env): Promise<ProviderStatus> {
  const base = { id: 'claude' as const, name: 'Claude Code', demo: false, profile: CLAUDE_PROFILE, checkedAt: new Date().toISOString() };
  const models = CLAUDE_MODELS.map((name) => ({ name, sizeBytes: null, family: null, parameterSize: null }));
  if (!executable) {
    return {
      ...base, state: 'unavailable', version: null, mode: null, models: [],
      detail: 'Nie znaleziono Claude Code. Zainstaluj CLI lub ustaw AICC_CLAUDE_PATH.',
    };
  }
  const [file, prefix] = command(executable);
  const probe = spawnSync(file, [...prefix, '--version'], { env: claudeEnvironment(env), encoding: 'utf8', timeout: 10_000, windowsHide: true });
  const version = /(\d+\.\d+\.\d+)/.exec(probe.stdout ?? '')?.[1] ?? null;
  if (probe.status !== 0 || !version) {
    return { ...base, state: 'error', version: null, mode: null, models: [], detail: 'Claude Code nie podał wersji. Sprawdź instalację CLI.' };
  }
  if (older(version, MINIMUM_CLAUDE_VERSION)) {
    return {
      ...base, state: 'error', version, mode: null, models: [],
      detail: `Claude Code ${version} nie egzekwuje limitu kosztu. Wymagana wersja ${MINIMUM_CLAUDE_VERSION} lub nowsza.`,
    };
  }
  if (!env.ANTHROPIC_API_KEY) {
    return {
      ...base, state: 'unavailable', version, mode: null, models: [],
      detail: 'Brak ANTHROPIC_API_KEY w środowisku AICC. Profil używa wyłącznie klucza API, bez logowania subskrypcją.',
    };
  }
  return {
    ...base, state: 'available', version, mode: 'Klucz API', models,
    detail: `Profil P1: narzędzia ${CLAUDE_TOOLS.join(', ')} w katalogu projektu, bez poleceń, zapisu, MCP i hooków. `
      + `Limit kosztu runu: ${budgetUsd} USD (estymacja Claude Code). Klucz zostanie sprawdzony przy pierwszym runie.`,
  };
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {});
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null);
const short = (value: unknown, limit = 300): string => {
  const text = typeof value === 'string' ? value : '';
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
};

function usageFrom(result: Json): RunUsage | null {
  const usage = object(result.usage);
  const parts = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens].map(count);
  const cost = typeof result.total_cost_usd === 'number' && Number.isFinite(result.total_cost_usd) && result.total_cost_usd >= 0
    ? result.total_cost_usd : null;
  const measured: RunUsage = {
    source: 'claude',
    // Every input token the model processed, cached or not.
    inputTokens: parts[0] === null ? null : parts.reduce<number>((sum, part) => sum + (part ?? 0), 0),
    outputTokens: count(usage.output_tokens),
    inferenceMs: count(result.duration_ms),
    estimatedCostUsd: cost,
    billing: 'api-key',
  };
  const { source: _source, billing: _billing, ...counters } = measured;
  return Object.values(counters).every((value) => value === null) ? null : measured;
}

function toolSummary(input: Json): string {
  return short(input.file_path ?? input.pattern ?? input.path ?? '', 160);
}

interface TurnInput {
  executable: string;
  cwd: string;
  model: string | null;
  prompt: string;
  budgetUsd: number;
}

/**
 * Runs one `claude -p` turn in the workspace with profile P1.
 * - failed: Claude Code did not start, or reported the run as failed (also a key or budget problem).
 * - interrupted: cancel, a tool outside the profile, or the process ended without a result.
 */
export async function runClaudeTurn(input: TurnInput, emit: (output: WorkerOutput) => void, signal: AbortSignal): Promise<void> {
  const [file, prefix] = command(input.executable);
  const child = spawn(file, [...prefix, ...claudeArgs(input.model, input.budgetUsd)], {
    cwd: input.cwd,
    env: claudeEnvironment(),
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  track(child);
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
    child.once('error', () => resolve(null));
  });

  let pending = '';
  let lastFlush = Date.now();
  let partial = false;
  let texts = 0;
  let started = false;
  let stop: string | undefined;
  let result: Json | undefined;
  const flush = () => {
    if (pending) emit({ kind: 'output', message: pending });
    pending = '';
    lastFlush = Date.now();
  };
  const write = (text: string) => {
    pending += text;
    if (pending.length >= flushChars || Date.now() - lastFlush >= flushMs) flush();
  };
  const log = (message: string) => {
    flush();
    emit({ kind: 'log', message });
  };
  const halt = (reason: string) => {
    if (stop) return;
    stop = reason;
    killTree(child);
  };

  const lines = createInterface({ input: child.stdout! });
  // stdout can still hold the result line when the process exits; wait for the reader, bounded.
  const drained = new Promise<void>((resolve) => lines.once('close', resolve));
  lines.on('line', (line) => {
    if (stop) return; // lines already buffered after a halt must not reach the run
    let message: Json;
    try {
      message = object(JSON.parse(line));
    } catch {
      return;
    }
    if (message.type === 'system' && message.subtype === 'init') {
      started = true;
      const tools = Array.isArray(message.tools) ? message.tools.map(String) : null;
      const extra = tools?.filter((tool) => !CLAUDE_TOOLS.includes(tool)) ?? [];
      if (extra.length > 0) {
        halt('profile');
        emit({ kind: 'failed', message: `Claude Code nie potwierdził profilu P1 (dodatkowe narzędzia: ${extra.join(', ')}). Tura nie została rozpoczęta.` });
        return;
      }
      log(`Sesja Claude Code ${short(message.session_id, 80) || 'bez identyfikatora'} · model ${short(message.model, 80) || 'domyślny'} · narzędzia ${CLAUDE_TOOLS.join(', ')}.`);
    } else if (message.type === 'system' && message.subtype === 'permission_denied') {
      log(`Claude Code odmówił narzędzia poza profilem: ${short(message.tool_name ?? message.message, 160) || 'brak opisu'}.`);
    } else if (message.type === 'stream_event') {
      const delta = object(object(message.event).delta);
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        if (!partial && texts++ > 0) write('\n\n');
        partial = true;
        write(delta.text);
      }
    } else if (message.type === 'assistant' && message.parent_tool_use_id == null) {
      for (const block of Array.isArray(object(message.message).content) ? object(message.message).content as unknown[] : []) {
        const part = object(block);
        if (part.type === 'text' && typeof part.text === 'string' && !partial) {
          if (texts++ > 0) write('\n\n');
          write(part.text);
        } else if (part.type === 'tool_use') {
          const name = short(part.name, 80);
          if (!CLAUDE_TOOLS.includes(name)) {
            log(`AICC zatrzymało narzędzie spoza profilu P1: ${name}.`);
            halt(`narzędzie ${name}`);
            return;
          }
          log(`Narzędzie ${name}: ${toolSummary(object(part.input))}`);
        }
      }
      partial = false;
    } else if (message.type === 'result') {
      result = message;
    }
  });

  child.stdin!.on('error', () => undefined);
  child.stdin!.end(input.prompt);
  const onAbort = () => halt('cancel');
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();

  const code = await exited;
  await Promise.race([drained, new Promise((resolve) => setTimeout(resolve, 2000))]);
  lines.close();
  signal.removeEventListener('abort', onAbort);
  killTree(child);
  flush();

  if (stop === 'profile') return;
  if (stop === 'cancel') {
    emit({ kind: 'interrupted', message: 'AICC przerwało turę Claude Code. Stan tury jest nieznany.' });
    return;
  }
  if (stop) {
    emit({ kind: 'interrupted', message: `Tura przerwana: Claude Code próbował użyć narzędzia spoza profilu P1 (${stop.replace('narzędzie ', '')}).` });
    return;
  }
  if (!result) {
    emit(started
      ? { kind: 'interrupted', message: `Proces Claude Code zakończył się bez wyniku (kod ${code ?? 'nieznany'}). Stan tury jest nieznany.` }
      : { kind: 'failed', message: `Claude Code nie wystartował (kod ${code ?? 'nieznany'}). Tura nie została rozpoczęta.` });
    return;
  }
  const usage = usageFrom(result);
  if (usage) emit({ kind: 'usage', usage });
  const denials = Array.isArray(result.permission_denials) ? result.permission_denials.length : 0;
  if (denials > 0) log(`Odmowy narzędzi poza profilem: ${denials}.`);
  if (result.subtype === 'success' && result.is_error !== true) {
    emit({ kind: 'result', message: `Claude Code zakończył turę (${count(result.num_turns) ?? '?'} kroków agenta).` });
  } else if (result.subtype === 'error_max_budget_usd') {
    emit({ kind: 'failed', message: `Claude Code przerwał pracę po osiągnięciu limitu kosztu ${input.budgetUsd} USD (estymacja).` });
  } else {
    const errors = Array.isArray(result.errors) ? result.errors.map((error) => short(error, 200)).join('; ') : '';
    emit({ kind: 'failed', message: `Claude Code zakończył turę błędem: ${errors || short(result.result) || String(result.subtype)}` });
  }
}
