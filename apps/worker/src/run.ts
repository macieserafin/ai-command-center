import type { WorkerInput, WorkerOutput } from '@aicc/contracts';
import { runOllamaChat } from '@aicc/providers';

const controller = new AbortController();
process.once('SIGTERM', () => controller.abort());
process.once('disconnect', () => {
  controller.abort();
  process.exit();
});

function send(output: WorkerOutput): Promise<void> {
  return new Promise((resolve) => {
    if (!process.connected || !process.send) return resolve();
    process.send(output, () => resolve());
  });
}

function valid(input: unknown): input is WorkerInput {
  if (typeof input !== 'object' || input === null) return false;
  const value = input as Record<string, unknown>;
  return typeof value.prompt === 'string' && (value.provider === 'demo' || value.provider === 'ollama') &&
    (value.model === null || typeof value.model === 'string') && (value.host === null || typeof value.host === 'string');
}

async function run(input: WorkerInput): Promise<void> {
  if (input.provider === 'demo') {
    await send({ kind: 'log', message: 'Provider testowy odebrał polecenie.' });
    await send({ kind: 'result', message: `Symulacja zakończona (${input.prompt.length} znaków wejścia).` });
    return;
  }
  if (!input.model || !input.host) {
    await send({ kind: 'failed', message: 'Brak modelu lub adresu Ollama.' });
    return;
  }
  const outputs: Promise<void>[] = [];
  await runOllamaChat({ host: input.host, model: input.model, prompt: input.prompt }, (output) => {
    outputs.push(send(output));
  }, controller.signal);
  await Promise.all(outputs);
}

process.once('message', (input: unknown) => {
  if (!valid(input) || !process.send) {
    process.exitCode = 1;
    process.disconnect?.();
    return;
  }
  run(input).finally(() => process.disconnect?.());
});
