import { RUN_BILLING, SESSION_PATTERN, USAGE_SOURCES } from '@aicc/contracts';
import type { ProviderId, WorkerInput, WorkerOutput } from '@aicc/contracts';
import { claudeEnvironment, codexEnvironment } from '@aicc/providers';
import type { createRunStore } from '@aicc/storage';
import type { FastifyInstance } from 'fastify';
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const workerEntry = fileURLToPath(new URL('../../worker/dist/run.js', import.meta.url));
const leaseMs = 10_000;
/** How long a run may stay in `cancelling` before AICC stops waiting for the agent's confirmation. */
const cancelGraceMs = 15_000;
const maximumMessage = 4096;

export interface RunnerOptions {
  ollamaHost: string;
  codexExecutable: () => string | null;
  claudeExecutable: () => string | null;
  claudeBudgetUsd: number;
  /** Upper bound for one run, per provider. */
  maximumRunMs: Record<ProviderId, number>;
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
  return ['log', 'output', 'result', 'failed', 'cancelled', 'interrupted'].includes(String(output.kind)) &&
    typeof output.message === 'string' && output.message.length <= maximumMessage;
}

export function startRunner(app: FastifyInstance, store: ReturnType<typeof createRunStore>, options: RunnerOptions): void {
  let active: {
    child: ChildProcess; runId: string; token: string; deadline: number; provider: ProviderId; cancelSentAt?: number;
  } | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopping = false;

  function tick(): void {
    if (stopping) return;
    const now = Date.now();
    if (active) {
      if (active.cancelSentAt === undefined && store.cancelRequested(active.runId)) {
        active.cancelSentAt = now;
        active.child.send({ kind: 'cancel' }, () => undefined);
      }
      if (active.cancelSentAt !== undefined && now - active.cancelSentAt >= cancelGraceMs) {
        store.complete(active.runId, active.token, 'interrupted', 'Agent nie potwierdził anulowania. AICC zatrzymało proces, stan tury jest nieznany.', now);
        active.child.kill();
      } else if (now >= active.deadline) {
        const detail = active.provider === 'demo' ? '' : ' Połączenie z providerem przerwano, stan inferencji jest nieznany.';
        store.complete(active.runId, active.token, 'interrupted', `Przekroczono czas wykonania.${detail}`, now);
        active.child.kill();
      } else if (!store.renew(active.runId, active.token, now, leaseMs)) {
        store.complete(active.runId, active.token, 'interrupted', 'Utracono dzierżawę workera.', now);
        active.child.kill();
      }
      return;
    }

    const claim = store.claim(now, leaseMs);
    if (!claim) return;
    let executable: string | null = null;
    if (claim.provider === 'codex' || claim.provider === 'claude') {
      const name = claim.provider === 'codex' ? 'Codex' : 'Claude Code';
      try {
        executable = claim.provider === 'codex' ? options.codexExecutable() : options.claudeExecutable();
      } catch {
        executable = null;
      }
      if (!executable) {
        store.complete(claim.runId, claim.token, 'failed', `Nie znaleziono ${name}. Tura nie została rozpoczęta.`, now);
        return;
      }
    }
    let child: ChildProcess;
    try {
      // The worker gets no environment, except what Codex needs to find its login and the network.
      const env = claim.provider === 'codex' ? codexEnvironment() : claim.provider === 'claude' ? claudeEnvironment() : {};
      child = fork(workerEntry, [], { execArgv: [], env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    } catch {
      store.complete(claim.runId, claim.token, 'failed', 'Worker nie uruchomił się.', Date.now());
      return;
    }
    active = { ...claim, child, deadline: now + options.maximumRunMs[claim.provider] };

    child.on('message', (message) => {
      if (stopping || active?.child !== child || !isWorkerOutput(message)) return;
      const at = Date.now();
      switch (message.kind) {
        case 'log':
        case 'output':
          store.append(claim.runId, claim.token, message.message, at, message.kind);
          break;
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
      if (active?.child === child) active = undefined;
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
    };
    child.send(input, (error) => {
      if (error && !stopping) {
        store.complete(claim.runId, claim.token, 'failed', 'Nie udało się przekazać zadania workerowi.', Date.now());
        child.kill();
      }
    });
  }

  app.addHook('onReady', async () => {
    timer = setInterval(tick, 200);
    timer.unref();
  });
  app.addHook('preClose', async () => {
    stopping = true;
    clearInterval(timer);
    if (active) {
      store.complete(active.runId, active.token, 'interrupted', 'Control plane został zatrzymany.', Date.now());
      active.child.kill();
    }
  });
}
