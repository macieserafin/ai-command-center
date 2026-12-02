import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const APPLICATION_ID = 0x41494343;
const SCHEMA_VERSION = 2;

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
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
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
