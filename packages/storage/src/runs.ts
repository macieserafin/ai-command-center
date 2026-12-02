import type { FinishedRunStatus, Run, RunEvent, StartRun } from '@aicc/contracts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';

type Row = Record<string, SQLOutputValue>;

function runFrom(row: Row): Run {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    status: row.status as Run['status'],
    createdAt: String(row.created_at),
  };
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
      return transaction(() => {
        const existing = db.prepare('SELECT * FROM runs WHERE workspace_id = ? AND idempotency_key = ?')
          .get(input.workspaceId, key);
        if (existing) {
          return existing.prompt === input.prompt
            ? { outcome: 'existing' as const, run: runFrom(existing) }
            : { outcome: 'conflict' as const };
        }
        if (!db.prepare('SELECT 1 FROM workspaces WHERE id = ?').get(input.workspaceId)) {
          return { outcome: 'missing-workspace' as const };
        }
        const run: Run = { id: randomUUID(), workspaceId: input.workspaceId, status: 'queued', createdAt: new Date(now).toISOString() };
        db.prepare('INSERT INTO runs (id, workspace_id, idempotency_key, prompt, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(run.id, run.workspaceId, key, input.prompt, run.status, run.createdAt);
        db.prepare('INSERT INTO run_jobs (run_id) VALUES (?)').run(run.id);
        event(run.id, 'queued', 'Zadanie testowe dodano do kolejki.', now);
        return { outcome: 'created' as const, run };
      });
    },

    list(workspaceId: string): Run[] {
      return db.prepare('SELECT * FROM runs WHERE workspace_id = ? ORDER BY created_at DESC, id LIMIT 100')
        .all(workspaceId).map(runFrom);
    },

    get(runId: string): Run | null {
      const row = byId.get(runId);
      return row ? runFrom(row) : null;
    },

    claim(now: number, leaseMs: number) {
      return transaction(() => {
        const expired = db.prepare('SELECT run_id FROM run_jobs WHERE lease_until <= ? ORDER BY lease_until LIMIT 32').all(now);
        for (const row of expired) finish(String(row.run_id), 'interrupted', 'Wygasła dzierżawa workera.', now);

        const row = db.prepare(`
          SELECT runs.id, runs.prompt FROM run_jobs JOIN runs ON runs.id = run_jobs.run_id
          WHERE run_jobs.token IS NULL ORDER BY runs.created_at, runs.id LIMIT 1
        `).get();
        if (!row) return null;
        const runId = String(row.id);
        const token = randomUUID();
        db.prepare('UPDATE run_jobs SET token = ?, lease_until = ? WHERE run_id = ?').run(token, now + leaseMs, runId);
        setStatus.run('running', runId);
        event(runId, 'running', 'Worker odebrał zadanie testowe.', now);
        return { runId, token, prompt: String(row.prompt) };
      });
    },

    renew(runId: string, token: string, now: number, leaseMs: number): boolean {
      return Boolean(db.prepare('UPDATE run_jobs SET lease_until = ? WHERE run_id = ? AND token = ? AND lease_until > ?')
        .run(now + leaseMs, runId, token, now).changes);
    },

    append(runId: string, token: string, message: string, now: number): boolean {
      return transaction(() => {
        if (!jobOwned.get(runId, token, now)) return false;
        event(runId, 'log', message, now);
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
