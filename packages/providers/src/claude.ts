import { pieces } from './pieces.js';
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

const fallbacks = [join(homedir(), '.claude', 'local', 'claude'), join(homedir(), '.local', 'bin', 'claude'), ...(process.platform === 'win32' ? [join(homedir(), '.local', 'bin', 'claude.exe')] : [])];
const flushMs = 300;
const flushChars = 1500;

/** How Claude Code signs in: the owner's own subscription login, or an API key from AICC's environment. */
export type ClaudeAuth = 'subscription' | 'api-key';
export const CLAUDE_AUTH_NAMES: Record<ClaudeAuth, string> = { subscription: 'Subskrypcja Claude', 'api-key': 'Klucz API' };

/**
 * Profile P1 for `claude -p`: read-only built-in tools, no MCP tools, and `dontAsk`, which denies anything
 * that would need approval, including reads outside the working directory.
 * - API key: `--bare` skips the subscription login, hooks, skills, plugins, MCP servers and CLAUDE.md.
 * - Subscription: `--bare` would also skip the login, so `--safe-mode` turns off the same customizations,
 *   hooks are disabled again through `--settings`, and hook events are streamed so that any hook that
 *   still runs stops the run.
 */
export function claudeArgs(model: string | null, budgetUsd: number, auth: ClaudeAuth = 'api-key', resume: string | null = null): string[] {
  const isolation = auth === 'api-key'
    ? ['--bare']
    : ['--safe-mode', '--settings', JSON.stringify({ disableAllHooks: true }), '--disable-slash-commands', '--include-hook-events'];
  return [
    '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', ...isolation,
    '--tools', CLAUDE_TOOLS.join(','), '--disallowedTools', 'mcp__*', '--strict-mcp-config',
    '--permission-mode', 'dontAsk', '--max-budget-usd', String(budgetUsd),
    ...(model ? ['--model', model] : []),
    ...(resume ? ['--resume', resume] : []),
  ];
}

/** The worker gets the base allowlist plus the API key, the config directory and the auth override. */
export function claudeEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return allowEnvironment(['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'AICC_CLAUDE_AUTH'], env);
}

/**
 * The Claude Code process itself. In subscription mode it never gets ANTHROPIC_API_KEY (in `-p` the key
 * would win over the login) and loads no CLAUDE.md or auto memory.
 */
export function claudeProcessEnvironment(auth: ClaudeAuth, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (auth === 'api-key') return allowEnvironment(['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR'], env);
  return {
    ...allowEnvironment(['CLAUDE_CONFIG_DIR'], env),
    CLAUDE_CODE_SAFE_MODE: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  };
}

/**
 * Whether the owner signed in to Claude Code with a Claude subscription. Reads only `authMethod` from
 * `claude auth status`; the rest of its output (account details) is discarded and never logged.
 */
function subscriptionLogin(executable: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const [file, prefix] = command(executable);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, [...prefix, 'auth', 'status'], {
        env: claudeProcessEnvironment('subscription', env), stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, windowsHide: true,
      });
    } catch {
      return resolve(false);
    }
    let output = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      if (output.length < 65_536) output += chunk.toString('utf8');
    });
    child.once('error', () => resolve(false));
    child.once('close', (code) => {
      try {
        resolve(code === 0 && object(JSON.parse(output)).authMethod === 'claude.ai');
      } catch {
        resolve(false);
      }
    });
  });
}

export interface ClaudeAuthState {
  /** null: Claude Code cannot run (no login and no key, or the chosen mode is not ready). */
  auth: ClaudeAuth | null;
  subscription: boolean;
  /** Set when AICC_CLAUDE_AUTH has an unsupported value. */
  invalid?: true;
}

/**
 * Subscription when the owner is signed in, otherwise the API key. AICC_CLAUDE_AUTH (`subscription` or
 * `api-key`) forces one mode.
 */
export async function resolveClaudeAuth(executable: string, env: NodeJS.ProcessEnv = process.env): Promise<ClaudeAuthState> {
  const override = env.AICC_CLAUDE_AUTH || undefined;
  if (override && override !== 'subscription' && override !== 'api-key') return { auth: null, subscription: false, invalid: true };
  const subscription = override === 'api-key' ? false : await subscriptionLogin(executable, env);
  const key = Boolean(env.ANTHROPIC_API_KEY);
  if (override === 'subscription') return { auth: subscription ? 'subscription' : null, subscription };
  if (override === 'api-key') return { auth: key ? 'api-key' : null, subscription };
  return { auth: subscription ? 'subscription' : key ? 'api-key' : null, subscription };
}

const LOGIN_HINT = 'Zaloguj się sam w terminalu: claude auth login (subskrypcja Claude). AICC nie obsługuje logowania i nie widzi danych logowania.';

function authProblem(state: ClaudeAuthState, env: NodeJS.ProcessEnv): string {
  if (state.invalid) return 'AICC_CLAUDE_AUTH przyjmuje tylko wartości subscription albo api-key.';
  if (env.AICC_CLAUDE_AUTH === 'api-key') return 'AICC_CLAUDE_AUTH=api-key, ale w środowisku AICC brak ANTHROPIC_API_KEY.';
  if (env.AICC_CLAUDE_AUTH === 'subscription') return `Claude Code nie jest zalogowany subskrypcją Claude. ${LOGIN_HINT}`;
  return `Claude Code nie jest zalogowany i brak ANTHROPIC_API_KEY. ${LOGIN_HINT}`;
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
  const probe = spawnSync(file, [...prefix, '--version'], { env: claudeProcessEnvironment('subscription', env), encoding: 'utf8', timeout: 10_000, windowsHide: true });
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
  const state = await resolveClaudeAuth(executable, env);
  if (!state.auth) {
    return { ...base, state: state.invalid ? 'error' : 'unavailable', version, mode: null, models: [], detail: authProblem(state, env) };
  }
  const profile = `Profil P1: narzędzia ${CLAUDE_TOOLS.join(', ')} w katalogu projektu, bez poleceń, zapisu, MCP, wtyczek i hooków.`;
  const detail = state.auth === 'subscription'
    ? `${profile} Logujesz się sam w Claude Code, na własny użytek; AICC nie widzi danych logowania. `
      + `Runy zużywają limit subskrypcji Claude, a koszt jest tylko wartością referencyjną. Bezpiecznik: ${budgetUsd} USD (estymacja Claude Code).`
      + (env.ANTHROPIC_API_KEY ? ' ANTHROPIC_API_KEY nie trafia do Claude Code (AICC_CLAUDE_AUTH=api-key włącza klucz).' : '')
    : `${profile} Limit kosztu runu: ${budgetUsd} USD (estymacja Claude Code). Klucz zostanie sprawdzony przy pierwszym runie.`;
  return { ...base, state: 'available', version, mode: CLAUDE_AUTH_NAMES[state.auth], models, detail };
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {});
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null);
const short = (value: unknown, limit = 300): string => {
  const text = typeof value === 'string' ? value : '';
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
};

function usageFrom(result: Json, billing: ClaudeAuth): RunUsage | null {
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
    billing,
  };
  const { source: _source, billing: _billing, ...counters } = measured;
  return Object.values(counters).every((value) => value === null) ? null : measured;
}

const names = (value: unknown): string[] => (Array.isArray(value) ? value.map((item) => short(object(item).name ?? item, 80)) : []);

/** What the init message reports beyond profile P1: tools, MCP servers, plugins, or an API key in subscription mode. */
function profileProblems(init: Json, auth: ClaudeAuth): string[] {
  const problems: string[] = [];
  const tools = Array.isArray(init.tools) ? init.tools.map(String) : [];
  const extra = tools.filter((tool) => !CLAUDE_TOOLS.includes(tool));
  if (extra.length > 0) problems.push(`dodatkowe narzędzia: ${extra.join(', ')}`);
  const mcp = names(init.mcp_servers);
  if (mcp.length > 0) problems.push(`serwery MCP: ${mcp.join(', ')}`);
  const plugins = names(init.plugins);
  if (plugins.length > 0) problems.push(`wtyczki: ${plugins.join(', ')}`);
  if (auth === 'subscription' && init.apiKeySource !== undefined && init.apiKeySource !== 'none') {
    problems.push(`źródło klucza ${short(init.apiKeySource, 40)} zamiast subskrypcji`);
  }
  return problems;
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
  /** A Claude Code session of this chat to continue (`--resume`), under the same profile. */
  resume?: string | null;
}

/**
 * Runs one `claude -p` turn in the workspace with profile P1.
 * - failed: Claude Code did not start, or reported the run as failed (also a key or budget problem).
 * - interrupted: cancel, a tool outside the profile, or the process ended without a result.
 */
export async function runClaudeTurn(input: TurnInput, emit: (output: WorkerOutput) => void, signal: AbortSignal): Promise<void> {
  const state = await resolveClaudeAuth(input.executable);
  const auth = state.auth;
  if (!auth) {
    emit({ kind: 'failed', message: `${authProblem(state, process.env)} Tura nie została rozpoczęta.` });
    return;
  }
  if (signal.aborted) {
    emit({ kind: 'failed', message: 'Run anulowano przed startem Claude Code.' });
    return;
  }
  emit({ kind: 'log', message: auth === 'subscription'
    ? 'Tryb: Subskrypcja Claude. Run zużywa limit subskrypcji, koszt jest wartością referencyjną.'
    : 'Tryb: Klucz API. Run jest rozliczany z klucza API.' });
  const [file, prefix] = command(input.executable);
  const child = spawn(file, [...prefix, ...claudeArgs(input.model, input.budgetUsd, auth, input.resume ?? null)], {
    cwd: input.cwd,
    env: claudeProcessEnvironment(auth),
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
  let thinkingStreamed = false;
  let texts = 0;
  let started = false;
  let stop: string | undefined;
  let result: Json | undefined;
  let hook = '';
  let pendingThinking = '';
  let thoughtChars = 0;
  const flush = () => {
    for (const message of pieces(pendingThinking)) emit({ kind: 'thinking', message });
    for (const message of pieces(pending)) emit({ kind: 'output', message });
    pending = '';
    pendingThinking = '';
    lastFlush = Date.now();
  };
  /** The agent's reasoning, kept apart from the answer; a new block starts on a new paragraph. */
  const think = (value: string, block = false) => {
    if (!value) return;
    if (block && thoughtChars > 0) value = `\n\n${value}`;
    thoughtChars += value.length;
    pendingThinking += value;
    if (pendingThinking.length >= flushChars || Date.now() - lastFlush >= flushMs) flush();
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
    if (message.type === 'system' && typeof message.subtype === 'string' && message.subtype.startsWith('hook_')) {
      // A hook from the owner's settings ran despite the profile; what it did is unknown.
      hook = `${short(message.hook_event, 40) || 'zdarzenie'}: ${short(message.hook_name, 80) || 'bez nazwy'}`;
      halt('hook');
      return;
    }
    if (message.type === 'system' && message.subtype === 'init') {
      started = true;
      const problems = profileProblems(message, auth);
      if (problems.length > 0) {
        halt('profile');
        emit({ kind: 'failed', message: `Claude Code nie potwierdził profilu P1 (${problems.join('; ')}). Tura nie została rozpoczęta.` });
        return;
      }
      if (typeof message.session_id === 'string' && message.session_id) emit({ kind: 'session', id: message.session_id });
      log(`${input.resume ? 'Wznowiona sesja' : 'Sesja'} Claude Code ${short(message.session_id, 80) || 'bez identyfikatora'} · model ${short(message.model, 80) || 'domyślny'} · narzędzia ${CLAUDE_TOOLS.join(', ')}.`);
    } else if (message.type === 'system' && message.subtype === 'permission_denied') {
      log(`Claude Code odmówił narzędzia poza profilem: ${short(message.tool_name ?? message.message, 160) || 'brak opisu'}.`);
    } else if (message.type === 'stream_event') {
      const delta = object(object(message.event).delta);
      if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        thinkingStreamed = true;
        think(delta.thinking);
      } else if (delta.type === 'text_delta' && typeof delta.text === 'string') {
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
        } else if (part.type === 'redacted_thinking' || (part.type === 'thinking' && !part.thinking && !thinkingStreamed)) {
          think('[rozumowanie niedostępne]', true);
        } else if (part.type === 'thinking' && typeof part.thinking === 'string' && !thinkingStreamed) {
          think(part.thinking, true);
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
  if (stop === 'hook') {
    emit({ kind: 'interrupted', message: `Claude Code uruchomił hook spoza profilu P1 (${hook}). AICC zatrzymało run, skutek hooka jest nieznany.` });
    return;
  }
  if (stop === 'cancel') {
    // P1 allows only reading tools, and the whole process tree has exited: the stop is confirmed.
    emit({ kind: 'cancelled', message: 'Anulowano. Proces Claude Code zatrzymany; w profilu P1 agent mógł tylko czytać pliki.' });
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
  const usage = usageFrom(result, auth);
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
