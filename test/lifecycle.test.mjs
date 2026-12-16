import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { cancelPath, runEventsPath, runPath, RUNS_PATH, SESSION_PATH, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';
import { chatPrompt } from '../packages/providers/dist/index.js';
import { createConversationStore, createRunStore, openDatabase } from '../packages/storage/dist/index.js';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { createRunner } from '../apps/control-plane/dist/runner.js';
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
    let lastStatus;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const current = (await call(runPath(runId))).body;
      lastStatus = current.status;
      if (predicate(current)) return current;
      await sleep(50);
    }
    throw new Error(`run ${runId} did not reach the expected state, last status: ${lastStatus}`);
  };
  const events = async (runId) => {
    const response = await fetch(new URL(runEventsPath(runId), origin), { headers: { cookie } });
    const text = await response.text();
    return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  };
  const cancel = async (job, label) => {
    const response = await call(cancelPath(job.id), { method: 'POST', body: '{}' });
    const describe = (status) => `${label}: cancel HTTP ${response.status}, status ${status}, ${Date.now() - Date.parse(job.createdAt)} ms since enqueue`;
    assert.equal(response.status, 202, describe(response.body?.run?.status));
    assert.ok(['cancelling', 'cancelled'].includes(response.body.status), describe(response.body.status));
    const done = await until(job.id, (current) => !active(current.status));
    const history = await events(job.id);
    const reason = done.status === 'interrupted' ? history.at(-1)?.message : '';
    assert.equal(done.status, 'cancelled', `${describe(done.status)}: ${history.map((event) => event.kind).join(' → ')} ${reason}`);
    return history.map((event) => event.kind);
  };
  return { call, run, until, cancel, origin, cookie, workspace, addWorkspace, directory };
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
  const { call, run, until, cancel, origin, cookie } = await start(context);
  const slow = await run('odpowiadaj wolno');
  await until(slow.id, (current) => current.status === 'running');
  const seen = await cancel(slow, 'demo');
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
  const { cancel, run, until } = await start(context, { ollamaHost: ollama.host });
  const slow = await run('pisz', { provider: 'ollama', model: 'slow:latest' });
  await until(slow.id, (current) => current.status === 'running');
  await context.waitFor(() => assert.ok(ollama.state.chats === 1, 'Ollama request not observed'));
  await cancel(slow, 'Ollama stream');
  await context.waitFor(() => assert.ok(ollama.state.closedStreams === 1, 'Ollama stream still open'));
});

test('the next agent learns that an answer was cancelled', () => {
  const prompt = chatPrompt([{ role: 'user', text: 'Pytanie' }, { role: 'assistant', text: 'Począt', agent: 'Ollama', status: 'cancelled' }], 'Dalej');
  assert.match(prompt, /Począt\n\[AICC: odpowiedź anulowana przez użytkownika, mogła być niepełna\]/);
});

const active = (status) => ['queued', 'running', 'cancelling'].includes(status);

function controlledQueue(context) {
  const db = openDatabase(':memory:');
  context.after(() => db.close());
  db.prepare("INSERT INTO workspaces (id, name, directory, created_at) VALUES ('w', 'W', '/w', '2026-01-01T00:00:00.000Z')").run();
  const store = createRunStore(db);
  const workers = new Map();
  const runner = createRunner(store, {
    parallel: { demo: 2, ollama: 1 },
    maximumRunMs: { demo: 15000, ollama: 15000 },
    ollamaHost: 'http://127.0.0.1:9',
  }, () => {
    const child = new EventEmitter();
    child.kill = () => true;
    child.send = (input, callback) => {
      if (input.kind === 'cancel') child.cancelRequested = true;
      else workers.set(input.prompt, child);
      callback(null);
    };
    return child;
  });
  let sequence = 0;
  function enqueue(prompt, provider = 'demo', conversationId = null) {
    const { run } = store.enqueue({ workspaceId: 'w', prompt, provider, conversationId }, prompt, ++sequence);
    return run.id;
  }
  function finish(prompt) {
    const child = workers.get(prompt);
    assert.ok(child, `missing worker for ${prompt}`);
    child.emit('message', { kind: 'result', message: 'done' });
    child.emit('close');
  }
  return { db, store, workers, enqueue, finish, tick: runner.tick };
}

test('the queue fills two demo slots and one Ollama slot independently', (context) => {
  const { enqueue, workers, tick, store, finish } = controlledQueue(context);
  enqueue('first');
  enqueue('second');
  const third = enqueue('third');
  enqueue('model', 'ollama');
  const waiting = enqueue('waiting', 'ollama');
  tick();
  assert.deepEqual([...workers.keys()], ['first', 'second', 'model']);
  assert.equal(store.get(third).status, 'queued');
  assert.equal(store.get(waiting).status, 'queued');
  finish('first');
  tick();
  assert.equal(store.get(third).status, 'running');
  assert.equal(store.get(waiting).status, 'queued');
  finish('model');
  tick();
  assert.equal(store.get(waiting).status, 'running');
});

test('a cancellation holds the slot until the worker confirms and exits', (context) => {
  const { enqueue, workers, tick, store } = controlledQueue(context);
  const current = enqueue('active', 'ollama');
  const next = enqueue('waiting', 'ollama');
  tick();
  assert.equal(store.cancel(current, Date.now()).outcome, 'accepted');
  tick();
  const worker = workers.get('active');
  assert.equal(worker.cancelRequested, true);
  assert.equal(store.get(current).status, 'cancelling');
  assert.equal(store.get(next).status, 'queued');
  worker.emit('message', { kind: 'cancelled', message: 'confirmed' });
  tick();
  assert.equal(store.get(current).status, 'cancelled');
  assert.equal(store.get(next).status, 'queued', 'a worker still exiting occupies its slot');
  worker.emit('close');
  tick();
  assert.equal(store.get(next).status, 'running');
});

test('a chat waits for the previous message while a standalone task starts', (context) => {
  const { enqueue, tick, store, db, finish } = controlledQueue(context);
  const chat = createConversationStore(db).create('w', 'Chat', 0);
  const first = enqueue('first', 'demo', chat.id);
  const second = enqueue('second', 'demo', chat.id);
  const other = enqueue('independent');
  tick();
  assert.equal(store.get(first).status, 'running');
  assert.equal(store.get(second).status, 'queued');
  assert.equal(store.get(other).status, 'running');
  finish('first');
  tick();
  assert.equal(store.get(second).status, 'running');
});

test('two Codex runs in two projects run at once, each in its own directory', { timeout: 30000 }, async (context) => {
  const { call, run, until, cancel, workspace, addWorkspace, directory } = await start(context, { codexExecutable: fakeCodex, parallel: { codex: 2 } });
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
  await Promise.all([cancel(a, 'Codex first workspace'), cancel(b, 'Codex second workspace')]);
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
