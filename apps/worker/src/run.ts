import type { WorkerInput, WorkerOutput } from '@aicc/contracts';
import { chatPrompt, runClaudeTurn, runCodexTurn, runOllamaChat } from '@aicc/providers';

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
  const optional = (key: string) => value[key] === null || typeof value[key] === 'string';
  const history = Array.isArray(value.history) && value.history.every((item) => {
    const message = item as Record<string, unknown>;
    return (message.role === 'user' || message.role === 'assistant') && typeof message.text === 'string';
  });
  return typeof value.prompt === 'string' && history && ['demo', 'ollama', 'codex', 'claude'].includes(String(value.provider)) &&
    optional('model') && optional('host') && optional('executable') && optional('cwd') &&
    (value.budgetUsd === null || (typeof value.budgetUsd === 'number' && value.budgetUsd > 0));
}

async function run(input: WorkerInput): Promise<void> {
  if (input.provider === 'demo') {
    await send({ kind: 'log', message: 'Provider testowy odebrał polecenie.' });
    if (input.history.length > 0) await send({ kind: 'log', message: `Historia rozmowy: ${input.history.length} wiadomości.` });
    await send({ kind: 'output', message: `Symulowana odpowiedź na: ${input.prompt.slice(0, 200)}` });
    await send({ kind: 'result', message: `Symulacja zakończona (${input.prompt.length} znaków wejścia).` });
    return;
  }
  const outputs: Promise<void>[] = [];
  const emit = (output: WorkerOutput) => {
    outputs.push(send(output));
  };
  if (input.provider === 'claude') {
    if (!input.executable || !input.cwd || !input.budgetUsd) {
      await send({ kind: 'failed', message: 'Brak pliku Claude Code, katalogu projektu lub limitu kosztu.' });
      return;
    }
    await runClaudeTurn({ executable: input.executable, cwd: input.cwd, model: input.model, prompt: chatPrompt(input.history, input.prompt), budgetUsd: input.budgetUsd }, emit, controller.signal);
  } else if (input.provider === 'codex') {
    if (!input.executable || !input.cwd) {
      await send({ kind: 'failed', message: 'Brak pliku Codex lub katalogu projektu.' });
      return;
    }
    await runCodexTurn({ executable: input.executable, cwd: input.cwd, model: input.model, prompt: chatPrompt(input.history, input.prompt) }, emit, controller.signal);
  } else {
    if (!input.model || !input.host) {
      await send({ kind: 'failed', message: 'Brak modelu lub adresu Ollama.' });
      return;
    }
    await runOllamaChat({ host: input.host, model: input.model, prompt: input.prompt, history: input.history }, emit, controller.signal);
  }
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
