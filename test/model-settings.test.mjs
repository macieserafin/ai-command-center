import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { MODEL_SETTINGS_PATH, runEventsPath, runPath, RUNS_PATH, SESSION_PATH, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';
import { runOllamaChat } from '../packages/providers/dist/index.js';
import { startFakeOllama } from './fixtures/fake-ollama.mjs';
import { createModelSettingsStore, openDatabase } from '../packages/storage/dist/index.js';

async function open(context) {
  const ollama = await startFakeOllama();
  const directory = await mkdtemp(join(tmpdir(), 'aicc-model-settings-'));
  const app = createApp(join(directory, 'aicc.sqlite'), { ollamaHost: ollama.host, codexExecutable: null, claudeExecutable: null });
  context.after(async () => {
    await app.close();
    await ollama.close();
    await rm(directory, { recursive: true, force: true });
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const cookie = (await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } })).headers.get('set-cookie').split(';')[0];
  const call = async (path, init = {}) => {
    const response = await fetch(new URL(path, origin), { ...init, headers: { origin, cookie, 'content-type': 'application/json', ...init.headers } });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const events = async (runId) => (await fetch(new URL(runEventsPath(runId), origin), { headers: { cookie } })).text();
  return { ollama, call, directory, events };
}

const settings = { model: 'demo-model:latest', numCtx: 8192, temperature: 0.7, keepAlive: '10m', system: 'Odpowiadaj po polsku.' };

test('upgrading a v10 database preserves existing projects and keeps separate settings across restarts', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-v10-'));
  const filename = join(directory, 'aicc.sqlite');
  context.after(() => rm(directory, { recursive: true, force: true }));
  const second = { ...settings, model: 'second:latest', temperature: 0, keepAlive: '-1' };
  const previous = openDatabase(filename);
  try {
    previous.exec("DROP TABLE model_settings; PRAGMA user_version = 10;");
    previous.prepare("INSERT INTO workspaces (id, name, directory, created_at) VALUES ('w', 'Old', ?, '2026-01-01T00:00:00.000Z')").run(directory);
  } finally {
    previous.close();
  }
  const upgraded = openDatabase(filename);
  try {
    assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 11);
    assert.equal(upgraded.prepare("SELECT directory FROM workspaces WHERE id = 'w'").get().directory, directory);
    const store = createModelSettingsStore(upgraded);
    store.put(settings);
    store.put(second);
  } finally {
    upgraded.close();
  }
  const reopened = openDatabase(filename);
  try {
    const store = createModelSettingsStore(reopened);
    assert.deepEqual(store.get(settings.model), settings);
    assert.deepEqual(store.get(second.model), second);
    assert.equal(store.get('unknown'), null);
  } finally {
    reopened.close();
  }
});

test('model settings are saved per model name and checked against their ranges', { timeout: 15000 }, async (context) => {
  const { call } = await open(context);
  assert.deepEqual((await call(MODEL_SETTINGS_PATH)).body, []);
  assert.equal((await call(MODEL_SETTINGS_PATH, { method: 'PUT', body: JSON.stringify(settings) })).status, 200);
  assert.deepEqual((await call(MODEL_SETTINGS_PATH)).body, [settings]);
  for (const wrong of [{ numCtx: 256 }, { numCtx: 200_000 }, { numCtx: 1000.5 }, { temperature: -0.1 }, { temperature: 2.1 }, { keepAlive: 'jutro' }, { system: 'x'.repeat(4001) }]) {
    assert.equal((await call(MODEL_SETTINGS_PATH, { method: 'PUT', body: JSON.stringify({ ...settings, ...wrong }) })).status, 400, JSON.stringify(wrong));
  }
  const cleared = { model: 'demo-model:latest', numCtx: null, temperature: null, keepAlive: null, system: null };
  assert.equal((await call(MODEL_SETTINGS_PATH, { method: 'PUT', body: JSON.stringify(cleared) })).status, 200);
  assert.deepEqual((await call(MODEL_SETTINGS_PATH)).body, [], 'all empty means the Ollama defaults, nothing stored');
  assert.equal((await call(MODEL_SETTINGS_PATH, { method: 'PUT', headers: { origin: 'http://evil.example' }, body: JSON.stringify(settings) })).status, 403);
});

test('Ollama receives durations as strings and keep-alive seconds as numbers', async (context) => {
  const ollama = await startFakeOllama();
  context.after(() => ollama.close());
  for (const [keepAlive, expected] of [['10m', '10m'], ['-1', -1], ['0', 0], ['300', 300]]) {
    const outputs = [];
    await runOllamaChat({ host: ollama.host, model: settings.model, prompt: 'hej', settings: { keepAlive } },
      (event) => outputs.push(event), context.signal);
    assert.equal(outputs.at(-1).kind, 'result', keepAlive);
    assert.equal(ollama.state.lastKeepAlive, expected, keepAlive);
  }
});

test('an Ollama run uses stored model settings and records them in the event stream', { timeout: 20000 }, async (context) => {
  const { ollama, call, directory, events } = await open(context);
  const workspace = (await call(WORKSPACES_PATH, { method: 'POST', body: JSON.stringify({ name: 'P', directory }) })).body;
  assert.equal((await call(MODEL_SETTINGS_PATH, { method: 'PUT', body: JSON.stringify({ ...settings, keepAlive: '300' }) })).status, 200);
  const run = await call(RUNS_PATH, { method: 'POST', headers: { 'idempotency-key': 'settings' },
    body: JSON.stringify({ workspaceId: workspace.id, prompt: 'cześć', provider: 'ollama', model: settings.model }) });
  assert.equal(run.status, 202);
  const history = await events(run.body.id);
  assert.equal((await call(runPath(run.body.id))).body.status, 'succeeded');
  assert.match(history, /Ustawienia modelu: kontekst 8192, temperatura 0\.7, w pamięci 300, prompt systemowy/);
  assert.equal(ollama.state.lastKeepAlive, 300);
  assert.deepEqual(ollama.state.lastOptions, { num_ctx: 8192, temperature: 0.7 });
  assert.deepEqual(ollama.state.lastMessages[0], { role: 'system', content: 'Odpowiadaj po polsku.' });
});
