import type { WorkerInput, WorkerOutput } from '@aicc/contracts';
import { chatPrompt, runClaudeTurn, runCodexTurn, runOllamaChat } from '@aicc/providers';

const controller = new AbortController();
// Every SIGTERM only asks to stop: the default action would kill the worker before it stops its agent.
process.on('SIGTERM', () => controller.abort());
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
    optional('model') && optional('host') && optional('executable') && optional('cwd') && (value.resume === undefined || optional('resume')) &&
    (value.budgetUsd === null || (typeof value.budgetUsd === 'number' && value.budgetUsd > 0)) &&
    (value.ollamaSettings === undefined || value.ollamaSettings === null || typeof value.ollamaSettings === 'object');
}

type Turn = (prompt: string, resume: string | null, emit: (output: WorkerOutput) => void) => Promise<void>;

/**
 * Continues the agent's own session with the prompt alone. A resume that fails before the agent reports
 * a session never started a turn, so it is safe to start over once, fresh, with the chat history.
 */
async function withResume(input: WorkerInput, emit: (output: WorkerOutput) => void, turn: Turn): Promise<void> {
  if (!input.resume) return turn(chatPrompt(input.history, input.prompt), null, emit);
  let started = false;
  let refused: string | undefined;
  await turn(input.prompt, input.resume, (output) => {
    if (output.kind === 'session') started = true;
    if (output.kind === 'failed' && !started) refused = output.message;
    else emit(output);
  });
  if (refused === undefined || controller.signal.aborted) return;
  emit({ kind: 'log', message: `Nie udało się wznowić sesji agenta (${refused}). AICC zaczyna nową sesję z historią rozmowy.` });
  await turn(chatPrompt(input.history, input.prompt), null, emit);
}

/** The demo provider waits this long before answering when the prompt asks for it ("wolno"), so tests can cancel it. */
const demoDelayMs = 30_000;
/** The demo provider "thinks" this long when the prompt asks for it ("pomyśl"), like a reasoning model. */
const demoThinkMs = 2_500;

async function run(input: WorkerInput): Promise<void> {
  if (input.provider === 'demo') {
    await send({ kind: 'log', message: 'Provider testowy odebrał polecenie.' });
    if (input.history.length > 0) await send({ kind: 'log', message: `Historia rozmowy: ${input.history.length} wiadomości.` });
    if (input.prompt.includes('pomyśl')) {
      await send({ kind: 'log', message: 'Model myśli…' });
      await send({ kind: 'thinking', message: 'Symulowane rozumowanie: ' });
      await new Promise((resolve) => setTimeout(resolve, demoThinkMs));
      await send({ kind: 'thinking', message: 'rozważam polecenie.' });
      await send({ kind: 'log', message: `Model myślał ${demoThinkMs / 1000} s, teraz pisze odpowiedź.` });
    }
    if (input.prompt.includes('wolno')) {
      await new Promise((resolve) => {
        // A stop may have arrived while the logs above were being sent: an aborted signal fires no more events.
        if (controller.signal.aborted) return resolve(undefined);
        const timer = setTimeout(resolve, demoDelayMs);
        controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(undefined); }, { once: true });
      });
      if (controller.signal.aborted) {
        await send({ kind: 'cancelled', message: 'Anulowano. Provider testowy zatrzymał się przed odpowiedzią.' });
        return;
      }
    }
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
    const { executable, cwd, budgetUsd } = input;
    await withResume(input, emit, (prompt, resume, out) => runClaudeTurn({ executable, cwd, model: input.model, prompt, budgetUsd, resume }, out, controller.signal));
  } else if (input.provider === 'codex') {
    if (!input.executable || !input.cwd) {
      await send({ kind: 'failed', message: 'Brak pliku Codex lub katalogu projektu.' });
      return;
    }
    const { executable, cwd } = input;
    await withResume(input, emit, (prompt, resume, out) => runCodexTurn({ executable, cwd, model: input.model, prompt, resume }, out, controller.signal));
  } else {
    if (!input.model || !input.host) {
      await send({ kind: 'failed', message: 'Brak modelu lub adresu Ollama.' });
      return;
    }
    await runOllamaChat({ host: input.host, model: input.model, prompt: input.prompt, history: input.history, settings: input.ollamaSettings ?? null }, emit, controller.signal);
  }
  await Promise.all(outputs);
}

let started = false;
process.on('message', (message: unknown) => {
  if (started) {
    // After the input, the only message is a request to stop (IPC: Windows has no SIGTERM handler).
    if (typeof message === 'object' && message !== null && (message as { kind?: unknown }).kind === 'cancel') controller.abort();
    return;
  }
  started = true;
  if (!valid(message) || !process.send) {
    process.exitCode = 1;
    process.disconnect?.();
    return;
  }
  run(message).finally(() => process.disconnect?.());
});
