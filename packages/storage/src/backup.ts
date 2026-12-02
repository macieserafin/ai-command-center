import { link, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { databaseVersion } from './database.js';

export async function copyDatabase(source: string, destination: string): Promise<void> {
  const target = resolve(destination);
  const directory = await mkdtemp(join(dirname(target), '.aicc-backup-'));
  const snapshot = join(directory, 'snapshot.sqlite');
  try {
    const database = new DatabaseSync(resolve(source), { readOnly: true, timeout: 5000 });
    try {
      databaseVersion(database);
      await backup(database, snapshot);
    } finally {
      database.close();
    }

    const copied = new DatabaseSync(snapshot, { readOnly: true });
    try {
      databaseVersion(copied);
      const integrity = copied.prepare('PRAGMA integrity_check').all();
      if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
        throw new Error('SQLite integrity check failed');
      }
    } finally {
      copied.close();
    }

    // Publishing the checked snapshot by link fails if the destination already exists.
    await link(snapshot, target);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
