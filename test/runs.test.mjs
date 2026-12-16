import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { RUNS_PATH, SESSION_PATH, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';
import { createRunStore, openDatabase } from '../packages/storage/dist/index.js';
import { keepThinking, THINKING_LIMIT } from '../apps/control-plane/dist/thinking.js';

function parseEvents(stream) {
  return stream.split('\n\n').filter((block) => block.startsWith('id: ')).map((block) => JSON.parse(block.split('\ndata: ')[1]));
}

test('fake run is idempotent and SSE can replay a durable cursor after a restart', { timeout: 10000 }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-demo-run-'));
  const filename = join(directory, 'database.sqlite');
  const app = createApp(filename, { codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9' });
  let reopened;
  context.after(async () => {
    await app.close();
    await reopened?.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function connect(instance) {
    const origin = await instance.listen({ host: '127.0.0.1', port: 0 });
    const session = await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } });
    assert.equal(session.status, 204);
    return { origin, cookie: session.headers.get('set-cookie').split(';')[0] };
  }

  const { origin, cookie } = await connect(app);
  const posted = await fetch(new URL(WORKSPACES_PATH, origin), {
    method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Test', directory }),
  });
  assert.equal(posted.status, 201);
  const { id: workspaceId } = await posted.json();

  const start = (prompt) => fetch(new URL(RUNS_PATH, origin), {
    method: 'POST', headers: { origin, cookie, 'content-type': 'application/json', 'idempotency-key': 'test-run-key' },
    body: JSON.stringify({ workspaceId, prompt }),
  });
  const responses = await Promise.all([start('demo'), start('demo')]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 202]);
  const [first, repeated] = await Promise.all(responses.map((response) => response.json()));
  assert.equal(first.id, repeated.id);
  const conflict = await start('changed prompt');
  assert.equal(conflict.status, 409);
  await conflict.text();

  const url = `${RUNS_PATH}/${first.id}/events`;
  const response = await fetch(new URL(url, origin), { headers: { cookie }, signal: AbortSignal.timeout(6000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const events = parseEvents(await response.text());
  assert.deepEqual(events.map((event) => event.kind), ['queued', 'running', 'log', 'output', 'succeeded']);
  assert.ok(events.every((event, index) => !index || event.id > events[index - 1].id));

  await app.close();
  reopened = createApp(filename, { codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9' });
  const restored = await connect(reopened);
  const replay = await fetch(new URL(url, restored.origin), {
    headers: { cookie: restored.cookie, 'last-event-id': String(events[1].id) },
    signal: AbortSignal.timeout(6000),
  });
  assert.deepEqual(parseEvents(await replay.text()), events.slice(2));

  const finished = await fetch(new URL(url, restored.origin), {
    headers: { cookie: restored.cookie, 'last-event-id': String(events.at(-1).id) },
  });
  assert.equal(finished.status, 204);
  const stale = await fetch(new URL(url, restored.origin), {
    headers: { cookie: restored.cookie, 'last-event-id': '99999' },
  });
  assert.equal(stale.status, 409);
  await stale.text();

  const detail = await fetch(new URL(`${RUNS_PATH}/${first.id}`, restored.origin), { headers: { cookie: restored.cookie } });
  assert.equal(detail.status, 200);
  assert.deepEqual(await detail.json(), { ...first, status: 'succeeded' });
  const missing = await fetch(new URL(`${RUNS_PATH}/not-a-run-id`, restored.origin), { headers: { cookie: restored.cookie } });
  assert.equal(missing.status, 404);
  await missing.text();
  const anonymous = await fetch(new URL(`${RUNS_PATH}/${first.id}`, restored.origin));
  assert.equal(anonymous.status, 401);
  await anonymous.text();

  const list = await fetch(new URL(`${RUNS_PATH}?workspaceId=${workspaceId}`, restored.origin), { headers: { cookie: restored.cookie } });
  assert.deepEqual((await list.json()).map(({ id, status }) => [id, status]), [[first.id, 'succeeded']]);
});

test('v1 workspace survives migration and only the active lease holder can finish a job', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-run-lease-'));
  const filename = join(directory, 'database.sqlite');
  let first;
  let second;
  context.after(async () => {
    first?.close();
    second?.close();
    await rm(directory, { recursive: true, force: true });
  });

  const previous = new DatabaseSync(filename);
  previous.exec(`
    PRAGMA application_id = 1095320387;
    PRAGMA user_version = 1;
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, directory TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO workspaces VALUES ('saved', 'Previous project', '/test', '2026-01-01T00:00:00.000Z');
  `);
  previous.close();

  first = openDatabase(filename);
  second = openDatabase(filename);
  const owner = createRunStore(first);
  const rival = createRunStore(second);
  assert.equal(first.prepare('PRAGMA user_version').get().user_version, 10);
  const queued = owner.enqueue({ workspaceId: 'saved', prompt: 'demo' }, 'persisted', 1000);
  assert.equal(queued.outcome, 'created');

  const claim = owner.claim(1000, 100);
  assert.equal(claim.runId, queued.run.id);
  assert.equal(rival.claim(1001, 100), null);
  assert.equal(rival.complete(claim.runId, 'wrong-token', 'succeeded', 'invalid', 1002), false);
  assert.equal(owner.renew(claim.runId, claim.token, 1050, 100), true);
  assert.equal(rival.claim(1101, 100), null);
  assert.equal(rival.claim(1150, 100), null);
  assert.equal(owner.append(claim.runId, claim.token, 'late log', 1151), false);
  assert.equal(owner.complete(claim.runId, claim.token, 'succeeded', 'late result', 1151), false);
  assert.equal(rival.get(claim.runId).status, 'interrupted');
  assert.deepEqual(rival.events(claim.runId).map((event) => event.kind), ['queued', 'running', 'interrupted']);
});

test('a Claude run keeps the provider cost estimate apart from measured usage', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-claude-usage-'));
  const db = openDatabase(join(directory, 'database.sqlite'));
  context.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });
  db.prepare("INSERT INTO workspaces (id, name, directory, created_at) VALUES ('w', 'W', ?, '2026-12-04T00:00:00Z')").run(directory);
  const store = createRunStore(db);
  const queued = store.enqueue({ workspaceId: 'w', prompt: 'x', provider: 'claude', model: 'sonnet' }, 'k', 0);
  const claim = store.claim(1, 10_000);
  assert.equal(claim.provider, 'claude');
  assert.equal(claim.directory, directory);
  const usage = { source: 'claude', inputTokens: 900, outputTokens: 120, inferenceMs: 3100, estimatedCostUsd: 0.0123, billing: 'subscription' };
  assert.ok(store.recordUsage(claim.runId, claim.token, usage, 2));
  assert.deepEqual(store.get(claim.runId).usage, usage);
  assert.throws(
    () => db.prepare('UPDATE runs SET usage_estimated_cost_usd = -1 WHERE id = ?').run(claim.runId),
    /CHECK constraint failed/,
    'a negative estimate is rejected',
  );
  assert.throws(
    () => db.prepare("UPDATE runs SET usage_billing = 'free' WHERE id = ?").run(claim.runId),
    /CHECK constraint failed/,
    'an unknown billing mode is rejected',
  );
  assert.equal(queued.outcome === undefined || queued.outcome === 'created', true);
});

test('reasoning is stored as its own event kind after the v10 migration', (context) => {
  const db = openDatabase(':memory:');
  context.after(() => db.close());
  db.prepare("INSERT INTO workspaces (id, name, directory, created_at) VALUES ('w', 'W', '/w', '2026-01-01T00:00:00.000Z')").run();
  const store = createRunStore(db);
  const queued = store.enqueue({ workspaceId: 'w', prompt: 'demo' }, 'thinking', 1000);
  const claim = store.claim(1000, 100);
  assert.equal(store.append(claim.runId, claim.token, 'Rozważam.', 1001, 'thinking'), true);
  assert.deepEqual(store.events(queued.run.id).map((event) => event.kind), ['queued', 'running', 'thinking']);
});

test('reasoning is kept up to the limit per run, then cut once with a note', () => {
  assert.equal(THINKING_LIMIT, 200_000);
  assert.deepEqual(keepThinking(0, 'abc'), { keep: 'abc', cut: false });
  assert.deepEqual(keepThinking(THINKING_LIMIT - 2, 'abcd'), { keep: 'ab', cut: true });
  assert.deepEqual(keepThinking(THINKING_LIMIT, 'more'), { keep: '', cut: false });
});

test('the v10 migration keeps the events of a v9 database, their ids and the index', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-v9-'));
  const filename = join(directory, 'aicc.sqlite');
  let migrated;
  context.after(async () => {
    migrated?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const current = openDatabase(filename);
  current.prepare("INSERT INTO workspaces (id, name, directory, created_at) VALUES ('w', 'W', '/w', '2026-01-01T00:00:00.000Z')").run();
  const store = createRunStore(current);
  const { run } = store.enqueue({ workspaceId: 'w', prompt: 'stary' }, 'v9', 1000);
  const claim = store.claim(1000, 60_000);
  store.append(claim.runId, claim.token, 'stary log', 1001);
  store.append(claim.runId, claim.token, 'stara odpowiedź', 1002, 'output');
  const before = store.events(run.id).map((event) => [event.id, event.kind, event.message]);
  // Back to the v9 shape: the same table without the reasoning kind.
  current.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE run_events_v9 (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
      kind TEXT NOT NULL CHECK (kind IN ('queued', 'running', 'cancelling', 'log', 'output', 'succeeded', 'failed', 'cancelled', 'interrupted')),
      message TEXT NOT NULL, at TEXT NOT NULL
    ) STRICT;
    INSERT INTO run_events_v9 SELECT * FROM run_events;
    DROP TABLE run_events;
    ALTER TABLE run_events_v9 RENAME TO run_events;
    CREATE INDEX run_events_by_run ON run_events (run_id, id);
    PRAGMA user_version = 9;
  `);
  current.close();

  migrated = openDatabase(filename);
  assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 10);
  const again = createRunStore(migrated);
  assert.deepEqual(again.events(run.id).map((event) => [event.id, event.kind, event.message]), before);
  assert.ok(migrated.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'run_events_by_run'").get());
  assert.equal(again.append(claim.runId, claim.token, 'Rozważam.', 1003, 'thinking'), true);
});
