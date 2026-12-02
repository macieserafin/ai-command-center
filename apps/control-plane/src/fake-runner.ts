import type { FakeWorkerOutput } from '@aicc/contracts';
import type { createRunStore } from '@aicc/storage';
import type { FastifyInstance } from 'fastify';
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const workerEntry = fileURLToPath(new URL('../../worker/dist/fake-run.js', import.meta.url));
const leaseMs = 10_000;
const maximumRunMs = 15_000;

function isWorkerOutput(value: object): value is FakeWorkerOutput {
  return value !== null && 'kind' in value && (value.kind === 'log' || value.kind === 'result') &&
    'message' in value && typeof value.message === 'string' && value.message.length <= 2048;
}

export function startFakeRunner(app: FastifyInstance, store: ReturnType<typeof createRunStore>): void {
  let active: { child: ChildProcess; runId: string; token: string; deadline: number } | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopping = false;

  function tick(): void {
    if (stopping) return;
    const now = Date.now();
    if (active) {
      if (now >= active.deadline || !store.renew(active.runId, active.token, now, leaseMs)) {
        store.complete(active.runId, active.token, 'interrupted', 'Worker przekroczył czas wykonania.', now);
        active.child.kill();
      }
      return;
    }

    const claim = store.claim(now, leaseMs);
    if (!claim) return;
    let child: ChildProcess;
    try {
      child = fork(workerEntry, [], { execArgv: [], env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    } catch {
      store.complete(claim.runId, claim.token, 'failed', 'Worker nie uruchomił się.', Date.now());
      return;
    }
    active = { ...claim, child, deadline: now + maximumRunMs };

    child.on('message', (message) => {
      if (stopping || active?.child !== child || typeof message !== 'object' || !isWorkerOutput(message)) return;
      const at = Date.now();
      if (message.kind === 'log') store.append(claim.runId, claim.token, message.message, at);
      else store.complete(claim.runId, claim.token, 'succeeded', message.message, at);
    });
    child.once('error', () => {
      if (!stopping) store.complete(claim.runId, claim.token, 'failed', 'Błąd procesu workera.', Date.now());
    });
    child.once('close', () => {
      if (!stopping) store.complete(claim.runId, claim.token, 'failed', 'Worker zakończył proces bez wyniku.', Date.now());
      if (active?.child === child) active = undefined;
    });
    child.send({ prompt: claim.prompt }, (error) => {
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
