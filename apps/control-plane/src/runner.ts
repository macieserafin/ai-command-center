import { keepThinking, THINKING_LIMIT } from './thinking.js';
import { RUN_BILLING, SESSION_PATTERN, USAGE_SOURCES } from '@aicc/contracts';
import type { ModelSettings, ProviderId, WorkerInput, WorkerOutput } from '@aicc/contracts';
import { claudeEnvironment, codexEnvironment, killTree } from '@aicc/providers';
import type { createRunStore } from '@aicc/storage';
import type { FastifyInstance } from 'fastify';
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const workerEntry = fileURLToPath(new URL('../../worker/dist/run.js', import.meta.url));
const leaseMs = 10_000;
/** How long a run may stay in `cancelling` before AICC stops waiting for the agent's confirmation. */
const cancelGraceMs = 15_000;
/** POSIX: SIGKILL for a worker that has not exited this long after SIGTERM. */
const workerKillMs = 15_000;
const maximumMessage = 4096;

export interface RunnerOptions {
  ollamaHost: string;
  /** The owner's settings for an Ollama model, if any. */
  modelSettings?: (model: string) => ModelSettings | null;
  codexExecutable: (env: NodeJS.ProcessEnv) => string | null;
  claudeExecutable: (env: NodeJS.ProcessEnv) => string | null;
  environment: () => Promise<NodeJS.ProcessEnv>;
  claudeBudgetUsd: number;
  /** Upper bound for one run, per provider. */
  maximumRunMs: Record<ProviderId, number>;
  /** Runs at the same time, per provider. */
  parallel: Record<ProviderId, number>;
}

function isWorkerOutput(value: unknown): value is WorkerOutput {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return false;
  const output = value as Record<string, unknown>;
  if (output.kind === 'usage') {
    const usage = output.usage as Record<string, unknown> | undefined;
    const field = (name: string) => usage?.[name] === null || (typeof usage?.[name] === 'number' && Number.isSafeInteger(usage[name]) && Number(usage[name]) >= 0);
    const cost = usage?.estimatedCostUsd;
    const estimate = cost === null || (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0);
    const billing = usage?.billing === null || (RUN_BILLING as readonly unknown[]).includes(usage?.billing);
    return (USAGE_SOURCES as readonly unknown[]).includes(usage?.source) && field('inputTokens') && field('outputTokens') && field('inferenceMs') && estimate && billing;
  }
  if (output.kind === 'session') return typeof output.id === 'string' && SESSION_PATTERN.test(output.id);
  return ['log', 'output', 'thinking', 'result', 'failed', 'cancelled', 'interrupted'].includes(String(output.kind)) &&
    typeof output.message === 'string' && output.message.length <= maximumMessage;
}

/**
 * Stops a worker and every agent process under it. On Windows `kill()` terminates the worker at once, so its
 * own cleanup never runs: the whole tree goes with `taskkill /T`. On POSIX SIGTERM lets the worker stop its
 * agent first (an agent gets up to 5 s to confirm an interrupt, then its process group is killed); SIGKILL is
 * only the fallback for a worker that hangs, late enough not to cut that cleanup short.
 */
function stopWorker(child: ChildProcess): void {
  if (process.platform === 'win32') {
    killTree(child);
    return;
  }
  child.kill('SIGTERM');
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, workerKillMs).unref();
}

function withoutModel(settings: ModelSettings | null): Omit<ModelSettings, 'model'> | null {
  if (!settings) return null;
  const { model: _model, ...rest } = settings;
  return rest;
}

export function startRunner(app: FastifyInstance, store: ReturnType<typeof createRunStore>, options: RunnerOptions): void {
  const runner = createRunner(store, options);
  let timer: ReturnType<typeof setInterval> | undefined;
  app.addHook('onReady', async () => {
    timer = setInterval(runner.tick, 200);
    timer.unref();
  });
  app.addHook('preClose', async () => {
    clearInterval(timer);
    runner.stop();
  });
}

/** One scheduler per store. The host controls when to dispatch work and how to start a worker. */
export function createRunner(store: ReturnType<typeof createRunStore>, options: RunnerOptions, forkWorker = fork) {
  interface Active {
    child: ChildProcess; runId: string; token: string; deadline: number; provider: ProviderId; cancelSentAt?: number;
    /** Set once AICC has recorded the end and stopped the worker; it is only waited for after that. */
    stopped?: boolean;
  }
  const active = new Map<string, Active>();
  type Claim = NonNullable<ReturnType<typeof store.claim>>;
  const preparing = new Map<string, Claim>();
  let stopping = false;

  /** Records how the run ended and stops its worker, once: a second SIGTERM would kill it mid-cleanup. */
  function end(run: Active, message: string, now: number): void {
    run.stopped = true;
    store.complete(run.runId, run.token, 'interrupted', message, now);
    stopWorker(run.child);
  }

  function watch(run: Active, now: number): void {
    if (run.stopped) return;
    if (run.cancelSentAt === undefined && store.cancelRequested(run.runId)) {
      run.cancelSentAt = now;
      run.child.send({ kind: 'cancel' }, () => undefined);
    }
    if (run.cancelSentAt !== undefined && now - run.cancelSentAt >= cancelGraceMs) {
      end(run, 'Agent nie potwierdził anulowania. AICC zatrzymało proces, stan tury jest nieznany.', now);
    } else if (now >= run.deadline) {
      const detail = run.provider === 'demo' ? '' : ' Połączenie z providerem przerwano, stan inferencji jest nieznany.';
      end(run, `Przekroczono czas wykonania.${detail}`, now);
    } else if (!store.renew(run.runId, run.token, now, leaseMs)) {
      end(run, 'Utracono dzierżawę workera.', now);
    }
  }

  /** Agents with a free slot under their parallel limit. A stopped worker holds its slot until it exits. */
  function freeProviders(): ProviderId[] {
    const busy = (provider: ProviderId) => [...active.values(), ...preparing.values()].filter((run) => run.provider === provider).length;
    return (Object.keys(options.parallel) as ProviderId[]).filter((provider) => busy(provider) < options.parallel[provider]);
  }

  function tick(): void {
    if (stopping) return;
    const now = Date.now();
    for (const run of active.values()) watch(run, now);
    for (let providers = freeProviders(); providers.length > 0; providers = freeProviders()) {
      const claim = store.claim(now, leaseMs, providers);
      if (!claim) return;
      if (claim.provider === 'codex' || claim.provider === 'claude') {
        preparing.set(claim.runId, claim);
        void prepare(claim);
      } else {
        launch(claim, now, null, {});
      }
    }
  }

  async function prepare(claim: Claim): Promise<void> {
    let executable: string | null = null;
    let env: NodeJS.ProcessEnv = {};
    try {
      env = await options.environment();
      executable = claim.provider === 'codex' ? options.codexExecutable(env) : options.claudeExecutable(env);
    } catch {
      // Discovery failed. The worker must not be started.
    }
    preparing.delete(claim.runId);
    if (stopping) return;
    const now = Date.now();
    if (!store.renew(claim.runId, claim.token, now, leaseMs)) return;
    if (store.cancelRequested(claim.runId)) {
      store.complete(claim.runId, claim.token, 'cancelled', 'Zatrzymano przed uruchomieniem agenta.', now);
    } else if (!executable) {
      const name = claim.provider === 'codex' ? 'Codex' : 'Claude Code';
      store.complete(claim.runId, claim.token, 'failed', `Nie znaleziono ${name}. Tura nie została rozpoczęta.`, now);
    } else {
      launch(claim, now, executable, claim.provider === 'codex' ? codexEnvironment(env) : claudeEnvironment(env));
    }
  }

  function launch(claim: Claim, now: number, executable: string | null, env: NodeJS.ProcessEnv): void {
    let child: ChildProcess;
    try {
      child = forkWorker(workerEntry, [], { execArgv: [], env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    } catch {
      store.complete(claim.runId, claim.token, 'failed', 'Worker nie uruchomił się.', Date.now());
      return;
    }
    const run: Active = { child, runId: claim.runId, token: claim.token, provider: claim.provider, deadline: now + options.maximumRunMs[claim.provider] };
    active.set(claim.runId, run);

    let thought = 0;
    child.on('message', (message) => {
      if (stopping || active.get(claim.runId)?.child !== child || !isWorkerOutput(message)) return;
      const at = Date.now();
      switch (message.kind) {
        case 'log':
        case 'output':
          store.append(claim.runId, claim.token, message.message, at, message.kind);
          break;
        case 'thinking': {
          const { keep, cut } = keepThinking(thought, message.message);
          thought += keep.length;
          if (keep) store.append(claim.runId, claim.token, keep, at, 'thinking');
          if (cut) store.append(claim.runId, claim.token, `Rozumowanie skrócone: AICC zapisuje do ${THINKING_LIMIT} znaków na odpowiedź.`, at, 'log');
          break;
        }
        case 'usage':
          store.recordUsage(claim.runId, claim.token, message.usage, at);
          break;
        case 'session':
          store.recordSession(claim.runId, claim.token, message.id, at);
          break;
        case 'result':
          store.complete(claim.runId, claim.token, 'succeeded', message.message, at);
          break;
        default:
          store.complete(claim.runId, claim.token, message.kind, message.message, at);
      }
    });
    child.once('error', () => {
      if (!stopping) store.complete(claim.runId, claim.token, 'failed', 'Błąd procesu workera.', Date.now());
    });
    child.once('close', () => {
      if (!stopping) {
        const status = claim.provider === 'demo' ? 'failed' : 'interrupted';
        store.complete(claim.runId, claim.token, status, 'Worker zakończył proces bez wyniku.', Date.now());
      }
      if (active.get(claim.runId)?.child === child) active.delete(claim.runId);
    });
    const input: WorkerInput = {
      provider: claim.provider,
      prompt: claim.prompt,
      history: claim.history,
      resume: claim.resume,
      model: claim.model,
      host: claim.provider === 'ollama' ? options.ollamaHost : null,
      executable,
      cwd: claim.provider === 'codex' || claim.provider === 'claude' ? claim.directory : null,
      budgetUsd: claim.provider === 'claude' ? options.claudeBudgetUsd : null,
      ollamaSettings: claim.provider === 'ollama' && claim.model ? withoutModel(options.modelSettings?.(claim.model) ?? null) : null,
    };
    child.send(input, (error) => {
      if (error && !stopping) {
        store.complete(claim.runId, claim.token, 'failed', 'Nie udało się przekazać zadania workerowi.', Date.now());
        stopWorker(child);
      }
    });
  }

  function stop(): void {
    stopping = true;
    for (const claim of preparing.values()) {
      store.complete(claim.runId, claim.token, 'interrupted', 'Control plane został zatrzymany.', Date.now());
    }
    for (const run of active.values()) {
      if (run.stopped) continue;
      end(run, 'Control plane został zatrzymany.', Date.now());
    }
  }
  return { tick, stop };
}
