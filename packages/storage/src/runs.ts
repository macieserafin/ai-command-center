import { RUN_BILLING, USAGE_SOURCES } from '@aicc/contracts';
import type { FinishedRunStatus, HistoryMessage, ProviderId, Run, RunEvent, RunUsage, StartRun } from '@aicc/contracts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';

type Row = Record<string, SQLOutputValue>;

const nullableNumber = (value: SQLOutputValue) => (value === null ? null : Number(value));

export function runFrom(row: Row): Run {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    conversationId: row.conversation_id === null || row.conversation_id === undefined ? null : String(row.conversation_id),
    provider: row.provider as ProviderId,
    model: row.model === null ? null : String(row.model),
    status: row.status as Run['status'],
    createdAt: String(row.created_at),
    usage: (USAGE_SOURCES as readonly SQLOutputValue[]).includes(row.usage_source)
      ? {
          source: row.usage_source as RunUsage['source'],
          inputTokens: nullableNumber(row.usage_input_tokens),
          outputTokens: nullableNumber(row.usage_output_tokens),
          inferenceMs: nullableNumber(row.usage_inference_ms),
          estimatedCostUsd: nullableNumber(row.usage_estimated_cost_usd),
          billing: (RUN_BILLING as readonly SQLOutputValue[]).includes(row.usage_billing) ? row.usage_billing as RunUsage['billing'] : null,
        }
      : null,
  };
}

/** A chat title from its first message: one line, at most 60 characters. */
export function chatTitle(prompt: string): string {
  const line = prompt.replace(/\s+/g, ' ').trim();
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
}

/** Characters of chat history handed to the next agent; the oldest exchanges go first. */
export const HISTORY_LIMIT = 60_000;
const agentNames: Record<ProviderId, string> = { demo: 'Provider testowy', ollama: 'Ollama', codex: 'Codex', claude: 'Claude Code' };

function historyFrom(rows: Row[]): HistoryMessage[] {
  const exchanges = rows.map((row): HistoryMessage[] => {
    const provider = row.provider as ProviderId;
    const status = String(row.status);
    const answer: HistoryMessage = {
      role: 'assistant', text: row.reply === null ? '' : String(row.reply),
      agent: `${agentNames[provider] ?? provider}${row.model === null ? '' : ` · ${String(row.model)}`}`,
      ...(status === 'failed' || status === 'cancelled' || status === 'interrupted' ? { status } : {}),
    };
    return [{ role: 'user', text: String(row.prompt) }, answer];
  });
  let size = exchanges.flat().reduce((sum, message) => sum + message.text.length, 0);
  let dropped = 0;
  while (size > HISTORY_LIMIT && exchanges.length > 1) {
    size -= exchanges.shift()!.reduce((sum, message) => sum + message.text.length, 0);
    dropped += 1;
  }
  const note: HistoryMessage[] = dropped > 0
    ? [{ role: 'user', text: `[AICC: pominięto ${dropped} najstarszych wymian tej rozmowy, aby zmieścić się w limicie historii.]` }]
    : [];
  return [...note, ...exchanges.flat()];
}

export function createRunStore(db: DatabaseSync) {
  const writeEvent = db.prepare('INSERT INTO run_events (run_id, kind, message, at) VALUES (?, ?, ?, ?)');
  const setStatus = db.prepare('UPDATE runs SET status = ? WHERE id = ?');
  const dropJob = db.prepare('DELETE FROM run_jobs WHERE run_id = ?');
  const byId = db.prepare('SELECT * FROM runs WHERE id = ?');
  const jobOwned = db.prepare('SELECT 1 FROM run_jobs WHERE run_id = ? AND token = ? AND lease_until > ?');

  function transaction<T>(operation: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function event(runId: string, kind: RunEvent['kind'], message: string, now: number): void {
    writeEvent.run(runId, kind, message, new Date(now).toISOString());
  }

  function finish(runId: string, status: FinishedRunStatus, message: string, now: number): void {
    setStatus.run(status, runId);
    dropJob.run(runId);
    event(runId, status, message, now);
  }

  return {
    enqueue(input: StartRun, key: string, now: number) {
      const provider = input.provider ?? 'demo';
      const model = input.model ?? null;
      return transaction(() => {
        const existing = db.prepare('SELECT * FROM runs WHERE workspace_id = ? AND idempotency_key = ?')
          .get(input.workspaceId, key);
        const conversationId = input.conversationId ?? null;
        if (existing) {
          return existing.prompt === input.prompt && existing.provider === provider && existing.model === model
            && (existing.conversation_id ?? null) === conversationId
            ? { outcome: 'existing' as const, run: runFrom(existing) }
            : { outcome: 'conflict' as const };
        }
        if (!db.prepare('SELECT 1 FROM workspaces WHERE id = ?').get(input.workspaceId)) {
          return { outcome: 'missing-workspace' as const };
        }
        const chat = conversationId === null ? null : db.prepare('SELECT title FROM conversations WHERE id = ? AND workspace_id = ?')
          .get(conversationId, input.workspaceId);
        if (conversationId !== null && !chat) return { outcome: 'missing-conversation' as const };
        const run: Run = {
          id: randomUUID(), workspaceId: input.workspaceId, conversationId, provider, model, status: 'queued',
          createdAt: new Date(now).toISOString(), usage: null,
        };
        db.prepare('INSERT INTO runs (id, workspace_id, idempotency_key, prompt, status, created_at, provider, model, conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(run.id, run.workspaceId, key, input.prompt, run.status, run.createdAt, provider, model, conversationId);
        if (chat) {
          // The first message names an untitled chat.
          const title = chat.title === '' ? chatTitle(input.prompt) : String(chat.title);
          db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(title, run.createdAt, conversationId);
        }
        db.prepare('INSERT INTO run_jobs (run_id) VALUES (?)').run(run.id);
        const target = provider === 'demo' ? 'testowe' : `dla ${model ?? `${provider} (model domyślny)`}`;
        event(run.id, 'queued', `Zadanie ${target} dodano do kolejki.`, now);
        return { outcome: 'created' as const, run };
      });
    },

    /** Standalone tasks of a workspace; chat messages are read through their conversation. */
    list(workspaceId: string): Run[] {
      return db.prepare('SELECT * FROM runs WHERE workspace_id = ? AND conversation_id IS NULL ORDER BY created_at DESC, id LIMIT 100')
        .all(workspaceId).map(runFrom);
    },

    get(runId: string): Run | null {
      const row = byId.get(runId);
      return row ? runFrom(row) : null;
    },

    /**
     * Takes the oldest queued run of an agent that has a free slot. A chat message waits until every
     * earlier message of its chat has finished, because it needs their answers as history.
     */
    claim(now: number, leaseMs: number, providers: readonly ProviderId[] = ['demo', 'ollama', 'codex', 'claude']) {
      return transaction(() => {
        const expired = db.prepare('SELECT run_id FROM run_jobs WHERE lease_until <= ? ORDER BY lease_until LIMIT 32').all(now);
        for (const row of expired) finish(String(row.run_id), 'interrupted', 'Wygasła dzierżawa workera.', now);

        const row = db.prepare(`
          SELECT runs.id, runs.prompt, runs.provider, runs.model, runs.conversation_id, runs.created_at, workspaces.directory FROM run_jobs
          JOIN runs ON runs.id = run_jobs.run_id JOIN workspaces ON workspaces.id = runs.workspace_id
          WHERE run_jobs.token IS NULL AND runs.provider IN (SELECT value FROM json_each(?))
            AND NOT EXISTS (
              SELECT 1 FROM runs AS prior WHERE runs.conversation_id IS NOT NULL AND prior.conversation_id = runs.conversation_id
                AND prior.status IN ('queued', 'running', 'cancelling')
                AND (prior.created_at < runs.created_at OR (prior.created_at = runs.created_at AND prior.id < runs.id))
            )
          ORDER BY runs.created_at, runs.id LIMIT 1
        `).get(JSON.stringify(providers));
        if (!row) return null;
        const runId = String(row.id);
        const token = randomUUID();
        db.prepare('UPDATE run_jobs SET token = ?, lease_until = ? WHERE run_id = ?').run(token, now + leaseMs, runId);
        setStatus.run('running', runId);
        const provider = row.provider as ProviderId;
        event(runId, 'running', provider === 'demo' ? 'Worker odebrał zadanie testowe.' : 'Worker odebrał zadanie.', now);
        const earlier = row.conversation_id === null ? [] : db.prepare(`
          SELECT runs.prompt, runs.provider, runs.model, runs.status, runs.provider_session,
            (SELECT group_concat(message, '' ORDER BY id) FROM run_events WHERE run_id = runs.id AND kind = 'output') AS reply
          FROM runs WHERE conversation_id = ? AND id != ? AND (created_at < ? OR (created_at = ? AND id < ?))
          ORDER BY created_at, id
        `).all(row.conversation_id, runId, row.created_at, row.created_at, runId);
        // The agent's own session continues only right after its own successful answer in this chat.
        const previous = earlier.at(-1);
        const resume = previous && previous.provider === provider && previous.status === 'succeeded'
          && typeof previous.provider_session === 'string' && (provider === 'claude' || provider === 'codex')
          ? previous.provider_session : null;
        return {
          runId, token, prompt: String(row.prompt), provider, model: row.model === null ? null : String(row.model),
          directory: String(row.directory), history: historyFrom(earlier), resume,
        };
      });
    },

    /**
     * The owner's request to stop a run. A queued run is cancelled at once; a running one waits for the
     * agent's confirmation in `cancelling`.
     */
    cancel(runId: string, now: number) {
      return transaction(() => {
        const row = byId.get(runId);
        if (!row) return { outcome: 'missing' as const };
        const status = String(row.status);
        if (status === 'queued') {
          finish(runId, 'cancelled', 'Anulowano przed startem. Agent nie dostał zadania.', now);
        } else if (status === 'running') {
          setStatus.run('cancelling', runId);
          event(runId, 'cancelling', 'Anulowanie: AICC prosi agenta o zatrzymanie i czeka na potwierdzenie.', now);
        } else if (status !== 'cancelling') {
          return { outcome: 'finished' as const, run: runFrom(row) };
        }
        return { outcome: 'accepted' as const, run: runFrom(byId.get(runId)!) };
      });
    },

    /** Whether the owner asked to stop this run. */
    cancelRequested(runId: string): boolean {
      return byId.get(runId)?.status === 'cancelling';
    },

    renew(runId: string, token: string, now: number, leaseMs: number): boolean {
      return Boolean(db.prepare('UPDATE run_jobs SET lease_until = ? WHERE run_id = ? AND token = ? AND lease_until > ?')
        .run(now + leaseMs, runId, token, now).changes);
    },

    append(runId: string, token: string, message: string, now: number, kind: 'log' | 'output' | 'thinking' = 'log'): boolean {
      return transaction(() => {
        if (!jobOwned.get(runId, token, now)) return false;
        event(runId, kind, message, now);
        return true;
      });
    },

    recordSession(runId: string, token: string, session: string, now: number): boolean {
      return transaction(() => {
        if (!jobOwned.get(runId, token, now)) return false;
        db.prepare('UPDATE runs SET provider_session = ? WHERE id = ?').run(session, runId);
        return true;
      });
    },

    recordUsage(runId: string, token: string, usage: RunUsage, now: number): boolean {
      return transaction(() => {
        if (!jobOwned.get(runId, token, now)) return false;
        db.prepare(`UPDATE runs SET usage_source = ?, usage_input_tokens = ?, usage_output_tokens = ?, usage_inference_ms = ?,
          usage_estimated_cost_usd = ?, usage_billing = ? WHERE id = ?`)
          .run(usage.source, usage.inputTokens, usage.outputTokens, usage.inferenceMs, usage.estimatedCostUsd, usage.billing, runId);
        return true;
      });
    },

    complete(runId: string, token: string, status: FinishedRunStatus, message: string, now: number): boolean {
      return transaction(() => {
        if (!jobOwned.get(runId, token, now)) return false;
        finish(runId, status, message, now);
        return true;
      });
    },

    hasCursor(runId: string, id: number): boolean {
      return Boolean(db.prepare('SELECT 1 FROM run_events WHERE run_id = ? AND id = ?').get(runId, id));
    },

    events(runId: string, after = 0): RunEvent[] {
      return db.prepare('SELECT id, kind, message, at FROM run_events WHERE run_id = ? AND id > ? ORDER BY id LIMIT 100')
        .all(runId, after).map((row) => ({
          id: Number(row.id), runId, kind: row.kind as RunEvent['kind'], message: String(row.message), at: String(row.at),
        }));
    },
  };
}
