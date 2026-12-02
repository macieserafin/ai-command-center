import { copyDatabase } from '@aicc/storage';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { getDatabaseFile } from './config.js';

const [action, file, ...extra] = process.argv.slice(2);

try {
  if ((action !== 'backup' && action !== 'restore') || !file || extra.length) {
    throw new Error('Usage: pnpm database <backup|restore> <snapshot-file>');
  }
  const database = getDatabaseFile();
  if (action === 'restore') await mkdir(dirname(database), { recursive: true, mode: 0o700 });
  const [source, target] = action === 'backup' ? [database, file] : [file, database];
  await copyDatabase(source, target);
  process.stdout.write(`${target}\n`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
