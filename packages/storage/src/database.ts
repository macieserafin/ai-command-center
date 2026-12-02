import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const APPLICATION_ID = 0x41494343;
const SCHEMA_VERSION = 1;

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
    databaseVersion(db);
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
