import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const APPLICATION_ID = 0x41494343;
const SCHEMA_VERSION = 11;

function pragmaInteger(db: DatabaseSync, pragma: 'application_id' | 'user_version'): number {
  return Number(db.prepare(`PRAGMA ${pragma}`).get()?.[pragma]);
}

export function databaseVersion(db: DatabaseSync): number {
  const version = pragmaInteger(db, 'user_version');
  if (
    pragmaInteger(db, 'application_id') !== APPLICATION_ID ||
    !Number.isInteger(version) ||
    version < 1 ||
    version > SCHEMA_VERSION
  ) {
    throw new Error('Unsupported AICC database');
  }
  return version;
}

function migrate(db: DatabaseSync): void {
  // Rebuilding a referenced table (v4) needs foreign keys off; the pragma has no effect inside a transaction.
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    const applicationId = pragmaInteger(db, 'application_id');
    const version = pragmaInteger(db, 'user_version');
    if (applicationId === 0 && version === 0) {
      const object = db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get();
      if (object) throw new Error('AICC will not initialize an unrelated database');
      db.exec(`
        CREATE TABLE workspaces (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          directory TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL
        ) STRICT;
        PRAGMA application_id = ${APPLICATION_ID};
        PRAGMA user_version = 1;
      `);
    }
    if (databaseVersion(db) === 1) {
      db.exec(`
        CREATE TABLE runs (
          id TEXT PRIMARY KEY NOT NULL,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          idempotency_key TEXT NOT NULL,
          prompt TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'interrupted')),
          created_at TEXT NOT NULL,
          UNIQUE (workspace_id, idempotency_key)
        ) STRICT;
        CREATE TABLE run_jobs (
          run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
          token TEXT,
          lease_until INTEGER,
          CHECK ((token IS NULL) = (lease_until IS NULL))
        ) STRICT;
        CREATE TABLE run_events (
          id INTEGER PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id),
          kind TEXT NOT NULL CHECK (kind IN ('queued', 'running', 'log', 'succeeded', 'failed', 'interrupted')),
          message TEXT NOT NULL,
          at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX run_events_by_run ON run_events (run_id, id);
        CREATE INDEX run_jobs_by_lease ON run_jobs (lease_until);
        PRAGMA user_version = 2;
      `);
    }
    if (databaseVersion(db) === 2) {
      db.exec(`
        ALTER TABLE runs ADD COLUMN provider TEXT NOT NULL DEFAULT 'demo' CHECK (provider IN ('demo', 'ollama'));
        ALTER TABLE runs ADD COLUMN model TEXT;
        ALTER TABLE runs ADD COLUMN usage_source TEXT CHECK (usage_source IS NULL OR usage_source = 'ollama');
        ALTER TABLE runs ADD COLUMN usage_input_tokens INTEGER;
        ALTER TABLE runs ADD COLUMN usage_output_tokens INTEGER;
        ALTER TABLE runs ADD COLUMN usage_inference_ms INTEGER;
        CREATE TABLE run_events_v3 (
          id INTEGER PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id),
          kind TEXT NOT NULL CHECK (kind IN ('queued', 'running', 'log', 'output', 'succeeded', 'failed', 'interrupted')),
          message TEXT NOT NULL,
          at TEXT NOT NULL
        ) STRICT;
        INSERT INTO run_events_v3 (id, run_id, kind, message, at) SELECT id, run_id, kind, message, at FROM run_events;
        DROP TABLE run_events;
        ALTER TABLE run_events_v3 RENAME TO run_events;
        CREATE INDEX run_events_by_run ON run_events (run_id, id);
        PRAGMA user_version = 3;
      `);
    }
    if (databaseVersion(db) === 3) {
      db.exec(`
        CREATE TABLE runs_v4 (
          id TEXT PRIMARY KEY NOT NULL,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          idempotency_key TEXT NOT NULL,
          prompt TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'interrupted')),
          created_at TEXT NOT NULL,
          provider TEXT NOT NULL DEFAULT 'demo' CHECK (provider IN ('demo', 'ollama', 'codex')),
          model TEXT,
          usage_source TEXT CHECK (usage_source IS NULL OR usage_source IN ('ollama', 'codex')),
          usage_input_tokens INTEGER,
          usage_output_tokens INTEGER,
          usage_inference_ms INTEGER,
          UNIQUE (workspace_id, idempotency_key)
        ) STRICT;
        INSERT INTO runs_v4 (id, workspace_id, idempotency_key, prompt, status, created_at, provider, model,
          usage_source, usage_input_tokens, usage_output_tokens, usage_inference_ms)
        SELECT id, workspace_id, idempotency_key, prompt, status, created_at, provider, model,
          usage_source, usage_input_tokens, usage_output_tokens, usage_inference_ms FROM runs;
        DROP TABLE runs;
        ALTER TABLE runs_v4 RENAME TO runs;
        PRAGMA user_version = 4;
      `);
    }
    if (databaseVersion(db) === 4) {
      db.exec(`
        CREATE TABLE runs_v5 (
          id TEXT PRIMARY KEY NOT NULL,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          idempotency_key TEXT NOT NULL,
          prompt TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'interrupted')),
          created_at TEXT NOT NULL,
          provider TEXT NOT NULL DEFAULT 'demo' CHECK (provider IN ('demo', 'ollama', 'codex', 'claude')),
          model TEXT,
          usage_source TEXT CHECK (usage_source IS NULL OR usage_source IN ('ollama', 'codex', 'claude')),
          usage_input_tokens INTEGER,
          usage_output_tokens INTEGER,
          usage_inference_ms INTEGER,
          usage_estimated_cost_usd REAL CHECK (usage_estimated_cost_usd IS NULL OR usage_estimated_cost_usd >= 0),
          UNIQUE (workspace_id, idempotency_key)
        ) STRICT;
        INSERT INTO runs_v5 (id, workspace_id, idempotency_key, prompt, status, created_at, provider, model,
          usage_source, usage_input_tokens, usage_output_tokens, usage_inference_ms)
        SELECT id, workspace_id, idempotency_key, prompt, status, created_at, provider, model,
          usage_source, usage_input_tokens, usage_output_tokens, usage_inference_ms FROM runs;
        DROP TABLE runs;
        ALTER TABLE runs_v5 RENAME TO runs;
        PRAGMA user_version = 5;
      `);
    }
    if (databaseVersion(db) === 5) {
      db.exec(`
        ALTER TABLE runs ADD COLUMN usage_billing TEXT CHECK (usage_billing IS NULL OR usage_billing IN ('api-key', 'subscription'));
        PRAGMA user_version = 6;
      `);
    }
    if (databaseVersion(db) === 6) {
      db.exec(`
        CREATE TABLE conversations (
          id TEXT PRIMARY KEY NOT NULL,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          title TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX conversations_by_workspace ON conversations (workspace_id, updated_at);
        ALTER TABLE runs ADD COLUMN conversation_id TEXT REFERENCES conversations(id);
        CREATE INDEX runs_by_conversation ON runs (conversation_id, created_at);
        PRAGMA user_version = 7;
      `);
    }
    if (databaseVersion(db) === 7) {
      db.exec(`
        ALTER TABLE runs ADD COLUMN provider_session TEXT;
        PRAGMA user_version = 8;
      `);
    }
    if (databaseVersion(db) === 8) {
      // Cancellation statuses; SQLite cannot change a CHECK constraint in place.
      db.exec(`
        CREATE TABLE runs_v9 (
          id TEXT PRIMARY KEY NOT NULL,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          idempotency_key TEXT NOT NULL,
          prompt TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted')),
          created_at TEXT NOT NULL,
          provider TEXT NOT NULL DEFAULT 'demo' CHECK (provider IN ('demo', 'ollama', 'codex', 'claude')),
          model TEXT,
          usage_source TEXT CHECK (usage_source IS NULL OR usage_source IN ('ollama', 'codex', 'claude')),
          usage_input_tokens INTEGER,
          usage_output_tokens INTEGER,
          usage_inference_ms INTEGER,
          usage_estimated_cost_usd REAL CHECK (usage_estimated_cost_usd IS NULL OR usage_estimated_cost_usd >= 0),
          usage_billing TEXT CHECK (usage_billing IS NULL OR usage_billing IN ('api-key', 'subscription')),
          conversation_id TEXT REFERENCES conversations(id),
          provider_session TEXT,
          UNIQUE (workspace_id, idempotency_key)
        ) STRICT;
        INSERT INTO runs_v9 SELECT id, workspace_id, idempotency_key, prompt, status, created_at, provider, model,
          usage_source, usage_input_tokens, usage_output_tokens, usage_inference_ms, usage_estimated_cost_usd, usage_billing,
          conversation_id, provider_session FROM runs;
        DROP TABLE runs;
        ALTER TABLE runs_v9 RENAME TO runs;
        CREATE INDEX runs_by_conversation ON runs (conversation_id, created_at);
        CREATE TABLE run_events_v9 (
          id INTEGER PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id),
          kind TEXT NOT NULL CHECK (kind IN ('queued', 'running', 'cancelling', 'log', 'output', 'succeeded', 'failed', 'cancelled', 'interrupted')),
          message TEXT NOT NULL,
          at TEXT NOT NULL
        ) STRICT;
        INSERT INTO run_events_v9 (id, run_id, kind, message, at) SELECT id, run_id, kind, message, at FROM run_events;
        DROP TABLE run_events;
        ALTER TABLE run_events_v9 RENAME TO run_events;
        CREATE INDEX run_events_by_run ON run_events (run_id, id);
        PRAGMA user_version = 9;
      `);
    }
    if (pragmaInteger(db, 'user_version') === 9) {
      // v10: the agent's reasoning is stored as its own event kind.
      db.exec(`
        CREATE TABLE run_events_v10 (
          id INTEGER PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id),
          kind TEXT NOT NULL CHECK (kind IN ('queued', 'running', 'cancelling', 'log', 'output', 'thinking', 'succeeded', 'failed', 'cancelled', 'interrupted')),
          message TEXT NOT NULL,
          at TEXT NOT NULL
        ) STRICT;
        INSERT INTO run_events_v10 (id, run_id, kind, message, at) SELECT id, run_id, kind, message, at FROM run_events;
        DROP TABLE run_events;
        ALTER TABLE run_events_v10 RENAME TO run_events;
        CREATE INDEX run_events_by_run ON run_events (run_id, id);
        PRAGMA user_version = 10;
      `);
    }
    if (databaseVersion(db) === 10) {
      // v11: the owner's settings per Ollama model; a missing value means the Ollama or model default.
      db.exec(`
        CREATE TABLE model_settings (
          model TEXT PRIMARY KEY NOT NULL,
          num_ctx INTEGER CHECK (num_ctx IS NULL OR num_ctx BETWEEN 512 AND 131072),
          temperature REAL CHECK (temperature IS NULL OR temperature BETWEEN 0 AND 2),
          keep_alive TEXT,
          system TEXT,
          updated_at TEXT NOT NULL
        ) STRICT;
        PRAGMA user_version = 11;
      `);
    }
    if (db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error('AICC database has broken references');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

export function openDatabase(filename: string): DatabaseSync {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filename, { timeout: 5000 });
  try {
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
