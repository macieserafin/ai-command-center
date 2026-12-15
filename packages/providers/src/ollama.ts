import { pieces } from './pieces.js';
import { modelSettingsSummary } from '@aicc/contracts';
import type { HistoryMessage, ModelSettings, ProviderModel, ProviderStatus, RunUsage, WorkerOutput } from '@aicc/contracts';
import { historyNote } from './chat.js';
import { Ollama } from 'ollama';

export const DEFAULT_OLLAMA_HOST = 'http://127.0.0.1:11434';
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
const flushMs = 300;
const flushChars = 1500;

/** Validates the configured Ollama origin. Only loopback is allowed: AICC never sends prompts off the host. */
export function ollamaHost(value: string | undefined = process.env.AICC_OLLAMA_HOST): string {
  const url = new URL(value || DEFAULT_OLLAMA_HOST);
  if (url.protocol !== 'http:' || !loopbackHosts.has(url.hostname) || url.username || url.password || url.pathname !== '/') {
    throw new Error('AICC_OLLAMA_HOST must be a plain http:// loopback origin such as http://127.0.0.1:11434');
  }
  return url.origin;
}

/** Let the caller close the HTTP request even before the SDK has returned a stream. */
function cancellableFetch(signal: AbortSignal): typeof fetch {
  return (input, init) => fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export async function checkOllama(host: string, timeoutMs = 3000): Promise<ProviderStatus> {
  const client = new Ollama({ host, fetch: cancellableFetch(AbortSignal.timeout(timeoutMs)) });
  const base = { id: 'ollama' as const, name: 'Ollama', demo: false, mode: 'HTTP · loopback', profile: 'P0 · bez narzędzi', checkedAt: new Date().toISOString() };
  try {
    const [{ version }, { models }] = await Promise.all([client.version(), client.list()]);
    const list: ProviderModel[] = models.map((model) => ({
      name: model.name,
      sizeBytes: count(model.size),
      family: model.details?.family || null,
      parameterSize: model.details?.parameter_size || null,
    }));
    return {
      ...base,
      state: 'available',
      version: typeof version === 'string' ? version : null,
      models: list,
      detail: list.length ? `Dostępne modele: ${list.length}.` : 'Ollama działa, ale nie ma zainstalowanych modeli. Pobierz model poleceniem `ollama pull`.',
    };
  } catch (error) {
    const unreachable = error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError');
    return {
      ...base,
      state: unreachable ? 'unavailable' : 'error',
      version: null,
      models: [],
      detail: unreachable
        ? `Brak połączenia z Ollama pod ${host}. Uruchom Ollama i sprawdź ponownie.`
        : `Ollama zwróciło błąd: ${error instanceof Error ? error.message : 'nieznany'}.`,
    };
  }
}

function usageFrom(part: Record<string, unknown>): RunUsage | null {
  const usage: RunUsage = {
    source: 'ollama',
    inputTokens: count(part.prompt_eval_count),
    outputTokens: count(part.eval_count),
    inferenceMs: count(part.total_duration) === null ? null : Math.round(Number(part.total_duration) / 1e6),
    estimatedCostUsd: null,
    billing: null,
  };
  return usage.inputTokens === null && usage.outputTokens === null && usage.inferenceMs === null ? null : usage;
}

/** Progress message while a reasoning model thinks; the chat shows it with a running timer. */
export const thinkingMessage = 'Model myśli…';

interface ChatInput {
  host: string;
  model: string;
  prompt: string;
  /** Earlier chat messages, sent as the conversation before the prompt. */
  history?: HistoryMessage[];
  /** The owner's settings for this model; null means the Ollama and model defaults. */
  settings?: Omit<ModelSettings, 'model'> | null;
}

/**
 * Streams one chat turn and reports it as worker outputs.
 * - failed: Ollama refused the request or was unreachable, so no inference ran.
 * - cancelled: the caller requested a stop and the local HTTP request was aborted.
 * - interrupted: the stream ended without `done` and the inference outcome is unknown.
 * A reasoning model streams `message.thinking` (or `<think>…</think>` at the start of the answer) before
 * the answer: it is reported as `thinking`, apart from the answer, with the stage and its length as steps.
 */
export async function runOllamaChat(input: ChatInput, emit: (output: WorkerOutput) => void, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    emit({ kind: 'cancelled', message: 'Anulowano przed wysłaniem żądania do Ollamy.' });
    return;
  }
  const client = new Ollama({ host: input.host, fetch: cancellableFetch(signal) });
  let stream: AsyncIterable<Record<string, unknown>>;
  try {
    const settings = input.settings ?? null;
    const options: Record<string, number> = {};
    if (settings?.numCtx != null) options.num_ctx = settings.numCtx;
    if (settings?.temperature != null) options.temperature = settings.temperature;
    stream = await client.chat({
      model: input.model,
      messages: [
        ...(settings?.system ? [{ role: 'system', content: settings.system }] : []),
        ...(input.history ?? []).map((message) => ({ role: message.role, content: historyNote(message) })),
        { role: 'user', content: input.prompt },
      ],
      stream: true,
      ...(Object.keys(options).length > 0 ? { options } : {}),
      ...(settings?.keepAlive != null ? {
        // Ollama interprets JSON numbers as seconds and strings as durations with units.
        keep_alive: /^-?\d+$/.test(settings.keepAlive) ? Number(settings.keepAlive) : settings.keepAlive,
      } : {}),
    }) as unknown as typeof stream;
  } catch (error) {
    if (signal.aborted && error === signal.reason) {
      emit({ kind: 'cancelled', message: 'Anulowano. AICC zamknęło połączenie z Ollama przed otrzymaniem odpowiedzi.' });
      return;
    }
    const status = (error as { status_code?: unknown }).status_code;
    if (status === 404) emit({ kind: 'failed', message: `Model ${input.model} nie jest zainstalowany w Ollama. Pobierz go poleceniem \`ollama pull ${input.model}\`.` });
    else if (typeof status === 'number') emit({ kind: 'failed', message: `Ollama odrzuciło żądanie (${status}): ${(error as Error).message}` });
    else emit({ kind: 'failed', message: `Nie można połączyć się z Ollama pod ${input.host}. Żądanie nie zostało wysłane.` });
    return;
  }

  emit({ kind: 'log', message: `Ollama przyjęło żądanie dla modelu ${input.model}.` });
  const summary = input.settings ? modelSettingsSummary(input.settings) : null;
  if (summary) emit({ kind: 'log', message: summary });

  let pending = '';
  let pendingThinking = '';
  let lastFlush = Date.now();
  const flush = () => {
    for (const message of pieces(pendingThinking)) emit({ kind: 'thinking', message });
    for (const message of pieces(pending)) emit({ kind: 'output', message });
    pending = '';
    pendingThinking = '';
    lastFlush = Date.now();
  };

  const split = thinkTagSplitter();
  let thinkingSince: number | null = null;
  let thought = false;
  try {
    for await (const part of stream) {
      const message = part.message as { content?: unknown; thinking?: unknown } | undefined;
      const tagged = split.push(typeof message?.content === 'string' ? message.content : '');
      const thinking = (typeof message?.thinking === 'string' ? message.thinking : '') + tagged.thinking;
      const content = tagged.output;
      if (!thought && thinking) {
        thought = true;
        thinkingSince = Date.now();
        emit({ kind: 'log', message: thinkingMessage });
      }
      if (content && thinkingSince !== null) {
        flush();
        const seconds = Math.max(1, Math.round((Date.now() - thinkingSince) / 1000));
        emit({ kind: 'log', message: `Model myślał ${seconds} s, teraz pisze odpowiedź.` });
        thinkingSince = null;
      }
      pendingThinking += thinking;
      pending += content;
      if (pending.length + pendingThinking.length >= flushChars || Date.now() - lastFlush >= flushMs) flush();
      if (part.done) {
        const rest = split.end();
        pendingThinking += rest.thinking;
        pending += rest.output;
        flush();
        const usage = usageFrom(part);
        if (usage) emit({ kind: 'usage', usage });
        const reason = typeof part.done_reason === 'string' && part.done_reason ? ` (${part.done_reason})` : '';
        emit({ kind: 'result', message: `Model ${input.model} zakończył odpowiedź${reason}.` });
        return;
      }
    }
    flush();
    emit({ kind: 'interrupted', message: 'Strumień Ollama zakończył się bez potwierdzenia końca odpowiedzi. Stan inferencji jest nieznany.' });
  } catch (error) {
    flush();
    // Ollama only generates text: closing the stream on request stops the answer and changes nothing else.
    emit(signal.aborted
      ? { kind: 'cancelled', message: 'Anulowano. AICC zamknęło połączenie z Ollama; serwer może jeszcze chwilę liczyć, ale nic nie zmienia.' }
      : { kind: 'interrupted', message: `Strumień Ollama został przerwany: ${error instanceof Error ? error.message : 'nieznany błąd'}. Stan inferencji jest nieznany.` });
  }
}

const openTag = '<think>';
const closeTag = '</think>';

/** Moves `<think>…</think>` at the start of a streamed answer into the reasoning, also when a tag is split across chunks. */
export function thinkTagSplitter() {
  let state: 'start' | 'inside' | 'answer' = 'start';
  let held = '';
  return {
    push(chunk: string): { thinking: string; output: string } {
      let text = held + chunk;
      held = '';
      if (state === 'start') {
        const trimmed = text.trimStart();
        if (openTag.startsWith(trimmed)) {
          held = text;
          return { thinking: '', output: '' };
        }
        if (trimmed.startsWith(openTag)) {
          state = 'inside';
          text = trimmed.slice(openTag.length);
        } else {
          state = 'answer';
        }
      }
      if (state === 'inside') {
        const end = text.indexOf(closeTag);
        if (end < 0) {
          let keep = 0;
          for (let size = Math.min(closeTag.length - 1, text.length); size > 0; size -= 1) {
            if (closeTag.startsWith(text.slice(-size))) { keep = size; break; }
          }
          held = text.slice(text.length - keep);
          return { thinking: text.slice(0, text.length - keep), output: '' };
        }
        state = 'answer';
        return { thinking: text.slice(0, end), output: text.slice(end + closeTag.length).trimStart() };
      }
      return { thinking: '', output: text };
    },
    /** Whatever is still held when the stream ends. */
    end(): { thinking: string; output: string } {
      const rest = held;
      held = '';
      return state === 'inside' ? { thinking: rest, output: '' } : { thinking: '', output: rest };
    },
  };
}

/** Starts an Ollama download; the stream reports progress per layer and can be aborted. */
export function pullOllamaModel(host: string, model: string, signal: AbortSignal) {
  return new Ollama({ host, fetch: cancellableFetch(signal) }).pull({ model, stream: true });
}

/** Removes an installed model. Returns false when Ollama does not have it. */
export async function deleteOllamaModel(host: string, model: string): Promise<boolean> {
  try {
    await new Ollama({ host, fetch: cancellableFetch(AbortSignal.timeout(30_000)) }).delete({ model });
    return true;
  } catch (error) {
    if (error instanceof Error && 'status_code' in error && (error as { status_code?: unknown }).status_code === 404) return false;
    throw error;
  }
}
