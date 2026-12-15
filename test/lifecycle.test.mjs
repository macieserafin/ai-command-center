import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { cancelPath, runEventsPath, runPath, RUNS_PATH, SESSION_PATH, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';
import { chatPrompt } from '../packages/providers/dist/index.js';
import { createRunStore, openDatabase } from '../packages/storage/dist/index.js';
import { fileURLToPath } from 'node:url';
import { CONVERSATIONS_PATH } from '../packages/contracts/dist/index.js';
import { startFakeOllama } from './fixtures/fake-ollama.mjs';

const fakeCodex = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(context, options = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'aicc-life-')));
  const app = createApp(join(directory, 'aicc.sqlite'), { codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9', ...options });
  context.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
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
  const addWorkspace = async (name) => {
    const path = join(directory, name);
    await mkdir(path);
    return (await call(WORKSPACES_PATH, { method: 'POST', body: JSON.stringify({ name, directory: path }) })).body;
  };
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
  return { call, run, until, kinds, origin, cookie, workspace, addWorkspace, directory };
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
  await context.waitFor(() => ollama.state.chats === 1);
  await call(cancelPath(slow.id), { method: 'POST', body: '{}' });
  const done = await until(slow.id, (current) => !['running', 'cancelling'].includes(current.status));
  assert.equal(done.status, 'cancelled');
  await context.waitFor(() => ollama.state.closedStreams === 1);
});

test('the next agent learns that an answer was cancelled', () => {
  const prompt = chatPrompt([{ role: 'user', text: 'Pytanie' }, { role: 'assistant', text: 'Począt', agent: 'Ollama', status: 'cancelled' }], 'Dalej');
  assert.match(prompt, /Począt\n\[AICC: odpowiedź anulowana przez użytkownika, mogła być niepełna\]/);
});

const active = (status) => ['queued', 'running', 'cancelling'].includes(status);

test('runs of different agents work side by side, each agent within its parallel limit', { timeout: 30000 }, async (context) => {
  const ollama = await startFakeOllama();
  context.after(() => ollama.close());
  const { call, run, until } = await start(context, { ollamaHost: ollama.host, parallel: { demo: 2, ollama: 1 } });
  const first = await run('pierwsze wolno');
  const second = await run('drugie wolno');
  const third = await run('trzecie wolno');
  const model = await run('pisz', { provider: 'ollama', model: 'slow:latest' });
  const waiting = await run('czekaj', { provider: 'ollama', model: 'slow:latest' });
  await until(first.id, (current) => current.status === 'running');
  await until(second.id, (current) => current.status === 'running');
  await until(model.id, (current) => current.status === 'running');
  await context.waitFor(() => ollama.state.chats === 1);
  assert.equal((await call(runPath(third.id))).body.status, 'queued', 'a third demo run waits for a free slot');
  assert.equal((await call(runPath(waiting.id))).body.status, 'queued', 'the second Ollama run waits for the first');

  await call(cancelPath(first.id), { method: 'POST', body: '{}' });
  await until(third.id, (current) => current.status === 'running');
  await call(cancelPath(model.id), { method: 'POST', body: '{}' });
  await until(waiting.id, (current) => current.status === 'running');
  for (const id of [second.id, third.id, waiting.id]) await call(cancelPath(id), { method: 'POST', body: '{}' });
  for (const [label, job] of Object.entries({ first, second, third, model, waiting })) {
    const finished = await until(job.id, (current) => !active(current.status));
    assert.equal(finished.status, 'cancelled', `${label} ended as ${finished.status}`);
  }
});

test('a chat message waits for the earlier one even when its agent is free', { timeout: 20000 }, async (context) => {
  const { call, run, until, workspace } = await start(context, { parallel: { demo: 4 } });
  const chat = (await call(CONVERSATIONS_PATH, { method: 'POST', body: JSON.stringify({ workspaceId: workspace.id }) })).body;
  const first = await run('najpierw wolno', { conversationId: chat.id });
  const second = await run('potem', { conversationId: chat.id });
  const other = await run('osobne zadanie');
  await until(first.id, (current) => current.status === 'running');
  assert.equal((await until(other.id, (current) => current.status === 'succeeded')).status, 'succeeded', 'a standalone task does not wait');
  assert.equal((await call(runPath(second.id))).body.status, 'queued');
  await call(cancelPath(first.id), { method: 'POST', body: '{}' });
  assert.equal((await until(second.id, (current) => !active(current.status))).status, 'succeeded', 'the next message runs after the first ends');
});

test('two Codex runs in two projects run at once, each in its own directory', { timeout: 30000 }, async (context) => {
  const { call, run, until, workspace, addWorkspace, directory } = await start(context, { codexExecutable: fakeCodex, parallel: { codex: 2 } });
  const home = join(directory, 'codex-home');
  await mkdir(home);
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  context.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  const other = await addWorkspace('drugi');
  const a = await run('slow', { provider: 'codex' });
  const b = (await call(RUNS_PATH, {
    method: 'POST', headers: { 'idempotency-key': 'other' }, body: JSON.stringify({ workspaceId: other.id, prompt: 'slow', provider: 'codex' }),
  })).body;
  await until(a.id, (current) => current.status === 'running');
  await until(b.id, (current) => current.status === 'running');
  let starts = [];
  for (let attempt = 0; attempt < 100 && starts.length < 2; attempt += 1) {
    await sleep(100);
    starts = (await readFile(join(home, 'state.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
      .map((line) => JSON.parse(line)).filter((entry) => entry.threadStart);
  }
  assert.deepEqual(starts.map((entry) => entry.threadStart.cwd).sort(), [workspace.directory, other.directory].sort());
  for (const id of [a.id, b.id]) await call(cancelPath(id), { method: 'POST', body: '{}' });
  for (const id of [a.id, b.id]) assert.equal((await until(id, (current) => !active(current.status))).status, 'cancelled');
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a run over its time limit is interrupted and no agent process outlives it', { timeout: 45000 }, async (context) => {
  const { run, until, directory } = await start(context, { codexExecutable: fakeCodex, codexTimeoutMs: 2000 });
  const home = join(directory, 'codex-home');
  await mkdir(home);
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  context.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  const stuck = await run('hang', { provider: 'codex' });
  let grandchild;
  for (let attempt = 0; attempt < 100 && !grandchild; attempt += 1) {
    await sleep(100);
    grandchild = (await readFile(join(home, 'state.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
      .map((line) => JSON.parse(line)).find((entry) => entry.grandchild)?.grandchild;
  }
  assert.ok(grandchild, 'the fake started a child process');
  const done = await until(stuck.id, (current) => !active(current.status));
  assert.equal(done.status, 'interrupted');
  let gone = false;
  // The worker gives Codex up to 5 s to confirm the interrupt before it kills the process group.
  for (let attempt = 0; attempt < 150 && !gone; attempt += 1) {
    await sleep(100);
    gone = !alive(grandchild);
  }
  assert.ok(gone, 'the agent and its children are gone after the time limit');
});

test('a stop that arrives before the slow demo starts waiting still ends the run at once', { timeout: 40000 }, async () => {
  const { fork } = await import('node:child_process');
  const worker = fork(fileURLToPath(new URL('../apps/worker/dist/run.js', import.meta.url)), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const outputs = [];
  worker.on('message', (message) => outputs.push(message));
  const started = Date.now();
  worker.send({ provider: 'demo', prompt: 'odpowiadaj wolno', history: [{ role: 'user', text: 'wcześniej' }], model: null, host: null, executable: null, cwd: null, budgetUsd: null });
  worker.send({ kind: 'cancel' });
  await new Promise((resolve) => worker.once('exit', resolve));
  assert.ok(Date.now() - started < 5000, `the worker waited ${Date.now() - started} ms`);
  assert.equal(outputs.at(-1)?.kind, 'cancelled');
});
