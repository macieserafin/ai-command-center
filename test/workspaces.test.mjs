import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { SESSION_PATH, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';
import { copyDatabase, createWorkspaceStore, openDatabase } from '../packages/storage/dist/index.js';

const host = '127.0.0.1:4310';
const origin = `http://${host}`;

async function localSession(app) {
  const response = await app.inject({ method: 'POST', url: SESSION_PATH, headers: { host, origin } });
  assert.equal(response.statusCode, 204);
  const cookie = response.headers['set-cookie'];
  assert.match(cookie, /HttpOnly; SameSite=Strict; Path=\/api\/v1/);
  return cookie.split(';')[0];
}

test('workspace registration checks origin, session, and path and survives restart', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-workspaces-'));
  const databaseFile = join(directory, 'database.sqlite');
  const workspace = join(directory, 'workspace');
  const file = join(directory, 'file.txt');
  await mkdir(workspace);
  await writeFile(file, 'fixture');
  const app = createApp(databaseFile, { codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9' });
  let reopened;
  context.after(async () => {
    await app.close();
    await reopened?.close();
    await rm(directory, { recursive: true, force: true });
  });

  const deniedSession = await app.inject({ method: 'POST', url: SESSION_PATH, headers: { host, origin: 'https://example.invalid' } });
  assert.equal(deniedSession.statusCode, 403);
  const anonymousList = await app.inject({ url: WORKSPACES_PATH, headers: { host } });
  assert.equal(anonymousList.statusCode, 401);

  const cookie = await localSession(app);
  const input = { name: ' Test project ', directory: workspace };
  const post = (payload, headers = { host, origin, cookie }) => app.inject({
    method: 'POST', url: WORKSPACES_PATH, headers, payload,
  });
  assert.equal((await post(input, { host, origin: 'http://localhost:9000', cookie })).statusCode, 403);
  assert.equal((await post(input, { host, cookie })).statusCode, 403);
  assert.equal((await post(input, { host, origin })).statusCode, 401);

  for (const invalid of ['relative/path', join(directory, 'missing'), file, parse(workspace).root]) {
    assert.equal((await post({ ...input, directory: invalid })).statusCode, 400);
  }
  assert.equal((await post({ ...input, name: ' ' })).statusCode, 400);
  assert.equal((await post({ ...input, name: 7 })).statusCode, 400);

  const created = await post(input);
  assert.equal(created.statusCode, 201);
  const entry = created.json();
  assert.ok(entry.id);
  assert.equal(entry.name, 'Test project');
  assert.equal(entry.directory, await realpath(workspace));
  assert.equal((await post(input)).statusCode, 409);
  await app.close();

  reopened = createApp(databaseFile, { codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9' });
  assert.equal((await reopened.inject({ url: WORKSPACES_PATH, headers: { host, cookie } })).statusCode, 401);
  const newCookie = await localSession(reopened);
  const saved = await reopened.inject({ url: WORKSPACES_PATH, headers: { host, cookie: newCookie } });
  assert.deepEqual(saved.json(), [entry]);
});

test('migrates an empty SQLite database, then backs up and restores without overwriting', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-snapshot-'));
  const source = join(directory, 'source.sqlite');
  const snapshot = join(directory, 'backup.sqlite');
  const restored = join(directory, 'restored.sqlite');
  const unrelated = join(directory, 'other.sqlite');
  context.after(() => rm(directory, { recursive: true, force: true }));

  new DatabaseSync(source).close();
  const other = new DatabaseSync(unrelated);
  other.exec('CREATE TABLE other (id INTEGER NOT NULL)');
  other.close();
  assert.throws(() => openDatabase(unrelated), /unrelated database/);
  await assert.rejects(copyDatabase(unrelated, restored), /Unsupported AICC database/);

  const active = openDatabase(source);
  context.after(() => { if (active.isOpen) active.close(); });
  assert.equal(active.prepare('PRAGMA user_version').get().user_version, 10);
  const entry = createWorkspaceStore(active).add('Original', directory);
  await copyDatabase(source, snapshot);
  createWorkspaceStore(active).add('Created later', join(directory, 'another'));
  active.close();

  await copyDatabase(snapshot, restored);
  await assert.rejects(copyDatabase(snapshot, restored), { code: 'EEXIST' });
  const copy = openDatabase(restored);
  try {
    assert.deepEqual(createWorkspaceStore(copy).list(), [entry]);
  } finally {
    copy.close();
  }
});
