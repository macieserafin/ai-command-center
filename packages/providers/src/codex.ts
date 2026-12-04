import type { ProviderModel, ProviderStatus, RunUsage, WorkerOutput } from '@aicc/contracts';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { RpcSession } from './codex/vendor/rpc/index.js';
import type { RpcInboundRequest, RpcNotificationMessage } from './codex/vendor/rpc/index.js';
import { StdioTransport } from './codex/vendor/transport/stdioTransport.js';
import type { JsonValue } from './codex/vendor/transport/transport.js';

/** Codex release the adapter was verified against (`codex app-server generate-ts`). */
export const TESTED_CODEX_VERSION = '0.171.0-alpha.13.2';
export const CODEX_PROFILE = 'P1 · tylko odczyt';

/**
 * Process-level overrides for every app-server AICC starts. Plugins, apps, hooks, notify commands,
 * browser and computer use act outside the Codex sandbox, so profile P1 turns them off. Shell
 * commands stay inside the read-only sandbox.
 */
export const CODEX_LOCKDOWN_ARGS = [
  '--disable', 'plugins', '--disable', 'apps', '--disable', 'hooks', '--disable', 'computer_use',
  '--disable', 'browser_use', '--disable', 'in_app_browser', '--disable', 'multi_agent', '--disable', 'image_generation',
  '-c', 'web_search="disabled"', '-c', 'notify=[]',
];

/** Thread items allowed in profile P1. Anything else is interrupted as a tool outside the profile. */
const allowedItems = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan', 'commandExecution', 'contextCompaction', 'hookPrompt']);
const approvalDecisions: Record<string, JsonValue> = {
  'item/commandExecution/requestApproval': { decision: 'decline' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  execCommandApproval: { decision: 'denied' },
  applyPatchApproval: { decision: 'denied' },
};
const environmentKeys = [
  'HOME', 'USERPROFILE', 'PATH', 'Path', 'PATHEXT', 'CODEX_HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'USER', 'LOGNAME',
  'SHELL', 'SystemRoot', 'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'ComSpec', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
];
const bundledExecutables = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/Codex.app/Contents/Resources/codex',
];
const flushMs = 300;
const flushChars = 1500;
const running = new Set<ChildProcess>();

/** Variables Codex needs to find its login and reach the network. Nothing else from AICC's environment. */
export function codexEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of environmentKeys) if (env[key] !== undefined) result[key] = env[key];
  return result;
}

function executableFile(path: string): boolean {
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
 * Finds the Codex executable: `AICC_CODEX_PATH` (absolute), then `codex` on PATH, then the copy bundled
 * with the ChatGPT or Codex app on macOS. Returns null when Codex is not installed.
 */
export function resolveCodexExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env.AICC_CODEX_PATH;
  if (configured) {
    if (!isAbsolute(configured) || !executableFile(configured)) {
      throw new Error('AICC_CODEX_PATH must be an absolute path to an existing Codex executable');
    }
    return configured;
  }
  const names = process.platform === 'win32' ? ['codex.exe'] : ['codex'];
  for (const directory of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = join(directory, name);
      if (executableFile(candidate)) return candidate;
    }
  }
  if (process.platform === 'darwin') return bundledExecutables.find(executableFile) ?? null;
  return null;
}

function command(executable: string): [string, string[]] {
  // A JavaScript entry point (test fixtures, wrappers) runs on the current Node binary.
  return /\.(c|m)?js$/.test(executable) ? [process.execPath, [executable]] : [executable, []];
}

/** Ends the app-server and every process it started (shell commands run as its descendants). */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    if (child.exitCode === null && child.signalCode === null) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    }
    return;
  }
  try {
    // The app-server leads its own process group, so this also reaches commands that outlived it.
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // ESRCH: the group is already gone.
  }
}

let exitHook = false;
function track(child: ChildProcess): void {
  running.add(child);
  child.once('exit', () => running.delete(child));
  if (!exitHook) {
    exitHook = true;
    process.once('exit', () => running.forEach(killTree));
  }
}

function tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

function record(value: JsonValue | undefined): Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
}

function text(value: JsonValue | undefined, limit = 300): string {
  const result = typeof value === 'string' ? value : '';
  return result.length > limit ? `${result.slice(0, limit)}…` : result;
}

function count(value: JsonValue | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

class LockdownError extends Error {}

interface AppServer {
  child: ChildProcess;
  rpc: RpcSession;
  userAgent: string;
  exited: Promise<number | null>;
}

async function launch(executable: string, cwd: string, extra: string[]): Promise<AppServer> {
  const [file, prefix] = command(executable);
  const child = spawn(file, [...prefix, 'app-server', ...CODEX_LOCKDOWN_ARGS, ...extra], {
    cwd,
    env: codexEnvironment(),
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  track(child);
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  const rpc = new RpcSession({ transport: new StdioTransport({ input: child.stdout!, output: child.stdin! }), defaultRequestTimeoutMs: 20_000 });
  await rpc.start();
  const init = record(await rpc.request('initialize', {
    clientInfo: { name: 'aicc', title: 'AI Command Center', version: '0.1.0' },
    capabilities: null,
  }));
  await rpc.initialized();
  return { child, rpc, userAgent: text(init.userAgent, 500), exited };
}

async function exposedMcpServers(server: AppServer): Promise<string[]> {
  const list = record(await server.rpc.request('mcpServerStatus/list', {}));
  const data = Array.isArray(list.data) ? list.data : [];
  return data.map(record).filter((entry) => Object.keys(record(entry.tools)).length > 0).map((entry) => String(entry.name));
}

/**
 * Graceful: close stdin and give Codex two seconds to finish writing its state. Otherwise (the turn did
 * not end cleanly) the process tree is killed first, so no command outlives the run.
 */
async function shutdown(server: AppServer, graceful = true): Promise<void> {
  if (graceful) {
    await server.rpc.close().catch(() => undefined);
    await Promise.race([server.exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
  }
  killTree(server.child);
  await server.rpc.close().catch(() => undefined);
  await Promise.race([server.exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
}

/** Starts an app-server with every MCP server that exposes tools disabled, and verifies that none is left. */
async function launchLocked(executable: string, cwd: string): Promise<AppServer> {
  let server = await launch(executable, cwd, []);
  let exposed = await exposedMcpServers(server);
  if (exposed.length === 0) return server;
  await shutdown(server);
  server = await launch(executable, cwd, exposed.flatMap((name) => ['-c', `mcp_servers.${tomlKey(name)}.enabled=false`]));
  exposed = await exposedMcpServers(server);
  if (exposed.length > 0) {
    await shutdown(server);
    throw new LockdownError(`serwery MCP nadal udostępniają narzędzia (${exposed.join(', ')})`);
  }
  return server;
}

function versionFrom(userAgent: string): string | null {
  return /^[^/\s]+\/(\S+)/.exec(userAgent)?.[1] ?? null;
}

function describe(error: unknown): string {
  if (error instanceof LockdownError) return `AICC nie mogło wyłączyć narzędzi poza sandboxem: ${error.message}`;
  const code = (error as { code?: unknown }).code;
  if (code === 'ENOENT' || code === 'EACCES') return 'Nie można uruchomić pliku wykonywalnego Codex.';
  return error instanceof Error ? error.message : 'nieznany błąd';
}

export async function checkCodex(executable: string | null, timeoutMs = 20_000): Promise<ProviderStatus> {
  const base = { id: 'codex' as const, name: 'Codex', demo: false, profile: CODEX_PROFILE, checkedAt: new Date().toISOString() };
  if (!executable) {
    return {
      ...base, state: 'unavailable', version: null, mode: null, models: [],
      detail: 'Nie znaleziono Codex. Zainstaluj Codex CLI lub aplikację ChatGPT albo ustaw AICC_CODEX_PATH.',
    };
  }
  let server: AppServer | undefined;
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Codex nie odpowiedział w ${timeoutMs / 1000} s.`)), timeoutMs).unref());
  try {
    server = await Promise.race([launchLocked(executable, tmpdir()), timeout]);
    const version = versionFrom(server.userAgent);
    const account = record(await server.rpc.request('account/read', {}));
    const details = record(account.account);
    const mode = details.type === 'chatgpt'
      ? `ChatGPT${typeof details.planType === 'string' ? ` (${details.planType})` : ''}`
      : details.type === 'apiKey' ? 'Klucz API' : typeof details.type === 'string' ? details.type : null;
    if (!mode) {
      return {
        ...base, state: 'unavailable', version, mode: null, models: [],
        detail: 'Codex nie jest zalogowany. Zaloguj się w aplikacji lub poleceniem `codex login` i sprawdź ponownie.',
      };
    }
    const list = record(await server.rpc.request('model/list', {}));
    const models: ProviderModel[] = (Array.isArray(list.data) ? list.data : []).map(record)
      .filter((model) => model.hidden !== true && typeof model.model === 'string')
      .sort((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true))
      .map((model) => ({ name: String(model.model), sizeBytes: null, family: null, parameterSize: model.isDefault === true ? 'domyślny' : null }));
    const untested = version && version !== TESTED_CODEX_VERSION ? ` Wersja ${version} nie była testowana z AICC (testowana: ${TESTED_CODEX_VERSION}).` : '';
    return {
      ...base, state: 'available', version, mode, models,
      detail: `Profil P1: odczyt w katalogu projektu w sandboxie Codex, bez zgód, wtyczek, MCP i wyszukiwania w sieci.${untested}`,
    };
  } catch (error) {
    return { ...base, state: 'error', version: null, mode: null, models: [], detail: `Codex: ${describe(error)}` };
  } finally {
    if (server) await shutdown(server);
  }
}

interface TurnInput {
  executable: string;
  cwd: string;
  model: string | null;
  prompt: string;
}

/**
 * Runs one Codex turn in the workspace with profile P1 and reports it as worker outputs.
 * - failed: Codex did not start the turn, or reported the turn as failed.
 * - interrupted: the turn was interrupted, the process ended early, or AICC stopped a tool outside
 *   the profile. Without a `turn/completed` confirmation the state of the turn is unknown.
 */
export async function runCodexTurn(input: TurnInput, emit: (output: WorkerOutput) => void, signal: AbortSignal): Promise<void> {
  let server: AppServer;
  try {
    server = await launchLocked(input.executable, input.cwd);
  } catch (error) {
    emit({ kind: 'failed', message: `Nie można uruchomić Codex: ${describe(error)} Tura nie została rozpoczęta.` });
    return;
  }

  let pending = '';
  let lastFlush = Date.now();
  let messages = 0;
  const streamed = new Set<string>();
  const flush = () => {
    if (pending) emit({ kind: 'output', message: pending });
    pending = '';
    lastFlush = Date.now();
  };
  const write = (value: string) => {
    pending += value;
    if (pending.length >= flushChars || Date.now() - lastFlush >= flushMs) flush();
  };
  const log = (message: string) => {
    flush();
    emit({ kind: 'log', message });
  };

  let graceful = true;
  try {
    let thread: Record<string, JsonValue>;
    try {
      thread = record(await server.rpc.request('thread/start', {
        cwd: input.cwd,
        model: input.model,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        serviceName: 'aicc',
      }));
    } catch (error) {
      emit({ kind: 'failed', message: `Codex odrzucił wątek: ${describe(error)} Tura nie została rozpoczęta.` });
      return;
    }
    const sandbox = record(thread.sandbox);
    if (sandbox.type !== 'readOnly' || thread.approvalPolicy !== 'never') {
      emit({ kind: 'failed', message: 'Codex nie potwierdził sandboxa tylko do odczytu bez zgód. AICC nie rozpoczęło tury.' });
      return;
    }
    const threadId = String(record(thread.thread).id);
    log(`Wątek Codex ${threadId} · model ${text(thread.model) || 'domyślny'} · sandbox tylko do odczytu.`);

    let turnId: string | undefined;
    let blocked: string | undefined;
    let usage: Record<string, JsonValue> | undefined;
    let interrupting: Promise<unknown> | undefined;
    let settle!: (turn: Record<string, JsonValue>) => void;
    const completed = new Promise<Record<string, JsonValue>>((resolve) => { settle = resolve; });
    // Codex may send turn/completed in the same chunk as the turn/start response, before turnId is set.
    const finished = new Map<string, Record<string, JsonValue>>();
    const interrupt = () => {
      if (turnId && !interrupting) {
        interrupting = server.rpc.request('turn/interrupt', { threadId, turnId }, { timeoutMs: 3000 }).catch(() => undefined);
      }
    };

    server.rpc.onRequest((request: RpcInboundRequest) => {
      const decision = approvalDecisions[request.method];
      log(`Odrzucono prośbę Codex ${request.method}: profil P1 nie obsługuje zgód (AICC-302).`);
      if (decision) void request.respond(decision).catch(() => undefined);
      else void request.respondError({ code: -32000, message: 'Rejected by AICC profile P1' }).catch(() => undefined);
    });
    server.rpc.onNotification((notification: RpcNotificationMessage) => {
      const params = record(notification.params);
      if (params.threadId !== undefined && params.threadId !== threadId) return;
      switch (notification.method) {
        case 'item/agentMessage/delta':
          streamed.add(String(params.itemId));
          write(text(params.delta, 100_000));
          break;
        case 'item/started': {
          const item = record(params.item);
          if (item.type === 'agentMessage' && messages++ > 0) write('\n\n');
          if (!allowedItems.has(String(item.type)) && !blocked) {
            blocked = String(item.type);
            log(`AICC zatrzymało narzędzie spoza profilu P1: ${blocked}.`);
            interrupt();
          }
          break;
        }
        case 'item/completed': {
          const item = record(params.item);
          if (item.type === 'agentMessage' && !streamed.has(String(item.id))) write(text(item.text, 100_000));
          if (item.type === 'commandExecution') {
            const exit = count(item.exitCode);
            log(`Komenda w sandboxie: ${text(item.command, 200)} · ${text(item.status, 40)}${exit === null ? '' : ` · kod ${exit}`}`);
          }
          break;
        }
        case 'thread/tokenUsage/updated':
          usage = record(record(params.tokenUsage).total);
          break;
        case 'error': {
          const error = record(params.error);
          if (params.willRetry !== true) log(`Codex zgłosił błąd: ${text(error.message)}`);
          break;
        }
        case 'turn/completed': {
          const turn = record(params.turn);
          finished.set(String(turn.id), turn);
          if (turn.id === turnId) settle(turn);
          break;
        }
      }
    });

    try {
      const started = record(await server.rpc.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: input.prompt, text_elements: [] }],
      }));
      turnId = String(record(started.turn).id);
      const early = finished.get(turnId);
      if (early) settle(early);
      if (blocked) interrupt();
    } catch (error) {
      emit({ kind: 'failed', message: `Codex odrzucił turę: ${describe(error)}` });
      return;
    }
    log(`Codex rozpoczął turę ${turnId}.`);

    const aborted = new Promise<'aborted'>((resolve) => {
      if (signal.aborted) resolve('aborted');
      signal.addEventListener('abort', () => resolve('aborted'), { once: true });
    });
    const outcome = await Promise.race([completed, server.exited.then(() => 'exited' as const), aborted]);
    if (outcome === 'aborted') {
      graceful = false;
      interrupt();
      const stopped = await Promise.race([
        completed,
        server.exited.then(() => 'exited' as const),
        new Promise<'timeout'>((resolve) => setTimeout(resolve, 5000, 'timeout')),
      ]);
      flush();
      const confirmed = typeof stopped === 'object' && stopped.status === 'interrupted';
      emit({
        kind: 'interrupted',
        message: confirmed
          ? 'AICC przerwało turę Codex. Codex potwierdził przerwanie.'
          : 'AICC przerwało turę Codex bez potwierdzenia. Stan tury jest nieznany.',
      });
      return;
    }
    flush();
    if (outcome === 'exited') {
      graceful = false;
      emit({ kind: 'interrupted', message: 'Proces Codex zakończył się przed końcem tury. Stan tury jest nieznany.' });
      return;
    }

    const runUsage: RunUsage = {
      source: 'codex',
      inputTokens: usage ? count(usage.inputTokens) : null,
      outputTokens: usage ? count(usage.outputTokens) : null,
      inferenceMs: count(outcome.durationMs),
      estimatedCostUsd: null,
    };
    if (runUsage.inputTokens !== null || runUsage.outputTokens !== null || runUsage.inferenceMs !== null) {
      emit({ kind: 'usage', usage: runUsage });
    }
    if (blocked) {
      graceful = false;
      emit({ kind: 'interrupted', message: `Tura przerwana: Codex próbował użyć narzędzia spoza profilu P1 (${blocked}).` });
    } else if (outcome.status === 'completed') {
      emit({ kind: 'result', message: 'Codex zakończył turę.' });
    } else if (outcome.status === 'failed') {
      emit({ kind: 'failed', message: `Codex zakończył turę błędem: ${text(record(outcome.error).message) || 'brak opisu'}` });
    } else {
      emit({ kind: 'interrupted', message: 'Codex przerwał turę.' });
    }
  } finally {
    flush();
    await shutdown(server, graceful);
  }
}
