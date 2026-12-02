import type { FakeWorkerInput, FakeWorkerOutput } from '@aicc/contracts';

process.once('disconnect', () => process.exit());
process.once('message', (input: FakeWorkerInput) => {
  if (typeof input?.prompt !== 'string' || !process.send) {
    process.exitCode = 1;
    process.disconnect?.();
    return;
  }

  const log: FakeWorkerOutput = { kind: 'log', message: 'Provider testowy odebrał polecenie.' };
  const result: FakeWorkerOutput = { kind: 'result', message: `Symulacja zakończona (${input.prompt.length} znaków wejścia).` };
  process.send(log);
  process.send(result, () => process.disconnect?.());
});
