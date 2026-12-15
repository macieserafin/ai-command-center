import type { PullState } from '@aicc/contracts';
import { pullOllamaModel } from '@aicc/providers';

/** Runs one Ollama pull at a time and tells listeners about every change of its state. */
export function createModelPull(host: string) {
  let current: PullState | null = null;
  let abort: (() => void) | null = null;
  const listeners = new Set<(state: PullState) => void>();
  const publish = (next: PullState) => {
    current = next;
    for (const listener of listeners) listener(next);
  };

  async function run(model: string): Promise<void> {
    const layers = new Map<string, { total: number; completed: number }>();
    let state: PullState = { model, state: 'pulling', status: 'Łączenie z Ollama…', completedBytes: null, totalBytes: null, percent: null, error: null };
    publish(state);
    let cancelled = false;
    try {
      const stream = await pullOllamaModel(host, model);
      abort = () => { cancelled = true; stream.abort(); };
      for await (const part of stream) {
        if (part.digest && typeof part.total === 'number' && part.total > 0) {
          layers.set(part.digest, { total: part.total, completed: typeof part.completed === 'number' ? part.completed : 0 });
        }
        const totals = [...layers.values()];
        const totalBytes = totals.length > 0 ? totals.reduce((sum, layer) => sum + layer.total, 0) : null;
        const completedBytes = totals.length > 0 ? totals.reduce((sum, layer) => sum + layer.completed, 0) : null;
        const percent = totalBytes && completedBytes !== null ? Math.floor((completedBytes / totalBytes) * 100) : null;
        state = { ...state, status: part.status, totalBytes, completedBytes, percent };
        if (part.status === 'success') state = { ...state, state: 'done', percent: 100, completedBytes: totalBytes };
        publish(state);
      }
      if (state.state === 'pulling') publish({ ...state, state: cancelled ? 'cancelled' : 'failed', error: cancelled ? null : 'Ollama zakończyła pobieranie bez potwierdzenia.' });
    } catch (error) {
      if (cancelled || (error instanceof Error && error.name === 'AbortError')) publish({ ...state, state: 'cancelled' });
      else publish({ ...state, state: 'failed', error: error instanceof Error ? error.message.slice(0, 300) : 'Nieznany błąd Ollama.' });
    } finally {
      abort = null;
    }
  }

  return {
    get: () => current,
    /** False when another download is still running. */
    start(model: string): boolean {
      if (current?.state === 'pulling') return false;
      void run(model);
      return true;
    },
    /** False when nothing is downloading. */
    stop(): boolean {
      if (current?.state !== 'pulling') return false;
      if (abort) abort();
      else publish({ ...current, state: 'cancelled' });
      return true;
    },
    listen(listener: (state: PullState) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
