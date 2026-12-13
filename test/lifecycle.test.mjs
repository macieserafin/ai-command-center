import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { cancelPath, runEventsPath, runPath, RUNS_PATH, SESSION_PATH, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';
import { chatPrompt } from '../packages/providers/dist/index.js';
import { createRunStore, openDatabase } from '../packages/storage/dist/index.js';
import { startFakeOllama } from './fixtures/fake-ollama.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(context, options = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'aicc-life-')));
  const app = createApp(join(directory, 'aicc.sqlite'), { codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9', ...options });
  context.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const session = await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } });
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const call = async (path, init = {}) => {
    const response = await fetch(new URL(path, origin), { ...init, headers: { origin, cookie, 'content-type': 'application/json', ...init.headers } });
    return { status: response.status, body: response.status === 204 ? null : await response.json().catch(() => null) };
  };
  const workspace = (await call(WORKSPACES_PATH, { method: 'POST', body: JSON.stringify({ name: 'Life', directory }) })).body;
  let key = 0;
  const run = async (prompt, extra = {}) => (await call(RUNS_PATH, {
    method: 'POST', headers: { 'idempotency-key': `k${key += 1}` }, body: JSON.stringify({ workspaceId: workspace.id, prompt, ...extra }),
  })).body;
  const until = async (runId, predicate) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const current = (await call(runPath(runId))).body;
      if (predicate(current)) return current;
      await sleep(50);
    }
    throw new Error(`run ${runId} did not reach the expected state`);
  };
  const kinds = async (runId) => {
    const response = await fetch(new URL(runEventsPath(runId), origin), { headers: { cookie } });
    const text = await response.text();
    return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)).kind);
  };
  return { call, run, until, kinds, origin, cookie };
}

test('the store cancels a queued run at once and waits for confirmation of a running one', async () => {
  const db = openDatabase(':memory:');
  const store = createRunStore(db);
  db.prepare('INSERT INTO workspaces (id, name, directory, created_at) VALUES (?, ?, ?, ?)').run('w', 'W', '/tmp', new Date(0).toISOString());
  const queued = store.enqueue({ workspaceId: 'w', prompt: 'a' }, 'a', 1).run;
  const running = store.enqueue({ workspaceId: 'w', prompt: 'b' }, 'b', 2).run;

  assert.equal(store.cancel(queued.id, 3).run.status, 'cancelled');
  const claim = store.claim(4, 10_000);
  assert.equal(claim.runId, running.id, 'a cancelled run is never claimed');
  assert.equal(store.cancelRequested(running.id), false);
  assert.equal(store.cancel(running.id, 5).run.status, 'cancelling');
  assert.equal(store.cancel(running.id, 6).outcome, 'accepted', 'a second request is harmless');
  assert.equal(store.cancelRequested(running.id), true);
  assert.equal(store.complete(running.id, claim.token, 'cancelled', 'ok', 7), true);
  assert.equal(store.cancel(running.id, 8).outcome, 'finished');
  assert.equal(store.cancel('nope', 9).outcome, 'missing');
  assert.deepEqual(store.events(queued.id).map((event) => event.kind), ['queued', 'cancelled']);
  assert.deepEqual(store.events(running.id).map((event) => event.kind), ['queued', 'running', 'cancelling', 'cancelled']);
  db.close();
});

test('cancel through the API: a running demo run stops, finished and unknown runs are refused', { timeout: 20000 }, async (context) => {
  const { call, run, until, kinds, origin, cookie } = await start(context);
  const slow = await run('odpowiadaj wolno');
  await until(slow.id, (current) => current.status === 'running');
  const accepted = await call(cancelPath(slow.id), { method: 'POST', body: '{}' });
  assert.equal(accepted.status, 202);
  assert.ok(['cancelling', 'cancelled'].includes(accepted.body.status));
  const done = await until(slow.id, (current) => current.status === 'cancelled');
  assert.equal(done.status, 'cancelled');
  const seen = await kinds(slow.id);
  assert.deepEqual(seen.filter((kind) => kind !== 'log'), ['queued', 'running', 'cancelling', 'cancelled']);

  assert.equal((await call(cancelPath(slow.id), { method: 'POST', body: '{}' })).status, 409, 'a finished run cannot be cancelled');
  assert.equal((await call(cancelPath('00000000-0000-0000-0000-000000000000'), { method: 'POST', body: '{}' })).status, 404);
  const foreign = await fetch(new URL(cancelPath(slow.id), origin), { method: 'POST', body: '{}', headers: { cookie, origin: 'http://evil.example', 'content-type': 'application/json' } });
  assert.equal(foreign.status, 403, 'another origin cannot cancel');

  const next = await run('szybko');
  assert.equal((await until(next.id, (current) => current.status === 'succeeded')).status, 'succeeded', 'the queue keeps working');
});

test('cancelling an Ollama answer closes the stream', { timeout: 20000 }, async (context) => {
  const ollama = await startFakeOllama();
  context.after(() => ollama.close());
  const { call, run, until } = await start(context, { ollamaHost: ollama.host });
  const slow = await run('pisz', { provider: 'ollama', model: 'slow:latest' });
  await until(slow.id, (current) => current.status === 'running');
  await sleep(200);
  await call(cancelPath(slow.id), { method: 'POST', body: '{}' });
  const done = await until(slow.id, (current) => !['running', 'cancelling'].includes(current.status));
  assert.equal(done.status, 'cancelled');
  await sleep(100);
  assert.equal(ollama.state.closedStreams, 1);
});

test('the next agent learns that an answer was cancelled', () => {
  const prompt = chatPrompt([{ role: 'user', text: 'Pytanie' }, { role: 'assistant', text: 'Począt', agent: 'Ollama', status: 'cancelled' }], 'Dalej');
  assert.match(prompt, /Począt\n\[AICC: odpowiedź anulowana przez użytkownika, mogła być niepełna\]/);
});
