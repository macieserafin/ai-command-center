import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { PROVIDERS_PATH, RUNS_PATH, SESSION_PATH, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';
import { checkOllama, ollamaHost, runOllamaChat } from '../packages/providers/dist/index.js';
import { startFakeOllama } from './fixtures/fake-ollama.mjs';

async function chat(host, model, signal = new AbortController().signal) {
  const outputs = [];
  await runOllamaChat({ host, model, prompt: 'hej' }, (output) => outputs.push(output), signal);
  return outputs;
}

test('only a loopback Ollama origin is accepted', () => {
  assert.equal(ollamaHost(undefined), 'http://127.0.0.1:11434');
  assert.equal(ollamaHost('http://localhost:11500'), 'http://localhost:11500');
  for (const value of ['http://ollama.example.com:11434', 'https://127.0.0.1:11434', 'http://192.168.1.5:11434', 'http://user:pw@127.0.0.1:11434', 'http://127.0.0.1:11434/proxy']) {
    assert.throws(() => ollamaHost(value), /loopback/, value);
  }
});

test('provider check lists models and explains an unreachable server', async (context) => {
  const fake = await startFakeOllama();
  context.after(fake.close);
  const status = await checkOllama(fake.host);
  assert.equal(status.state, 'available');
  assert.equal(status.version, '0.0.0-fixture');
  assert.deepEqual(status.models.map((model) => model.name), ['demo-model:latest', 'no-usage:latest', 'slow:latest', 'broken:latest', 'thinker:latest', 'tagged:latest']);

  const offline = await checkOllama('http://127.0.0.1:9', 1000);
  assert.equal(offline.state, 'unavailable');
  assert.match(offline.detail, /Brak połączenia z Ollama/);
});

test('a fragmented stream becomes model output with measured usage', async (context) => {
  const fake = await startFakeOllama();
  context.after(fake.close);
  const outputs = await chat(fake.host, 'demo-model:latest');
  const text = outputs.filter((output) => output.kind === 'output').map((output) => output.message).join('');
  assert.equal(text, 'Echo: hej.');
  assert.ok(!outputs.some((event) => event.kind === 'thinking' || (event.kind === 'log' && event.message.startsWith('Model myśl'))));
  assert.deepEqual(outputs.find((output) => output.kind === 'usage').usage, { source: 'ollama', inputTokens: 12, outputTokens: 3, inferenceMs: 42, estimatedCostUsd: null, billing: null });
  assert.equal(outputs.at(-1).kind, 'result');
});

test('a reasoning model reports the thinking stage, its length and the reasoning apart from the answer', async (context) => {
  const fake = await startFakeOllama();
  context.after(fake.close);
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  const outputs = [];
  await runOllamaChat({ host: fake.host, model: 'thinker:latest', prompt: 'hej' }, (event) => {
    outputs.push(event);
    if (event.kind === 'log' && event.message === 'Model myśli…') now += 3000;
  }, new AbortController().signal);
  const logs = outputs.filter((output) => output.kind === 'log').map((output) => output.message);
  assert.equal(logs[1], 'Model myśli…');
  assert.equal(logs[2], 'Model myślał 3 s, teraz pisze odpowiedź.');
  assert.equal(outputs.filter((output) => output.kind === 'output').map((output) => output.message).join(''), 'Echo: hej.');
  assert.equal(outputs.filter((output) => output.kind === 'thinking').map((output) => output.message).join(''), 'Użytkownik pyta, odpowiem.');
  assert.ok(!outputs.some((output) => output.kind === 'output' && output.message.includes('Użytkownik')), 'the reasoning is not part of the answer');
  assert.equal(outputs.at(-1).kind, 'result');
});

test('reasoning written as <think> tags in the answer goes to the reasoning, even split across chunks', async (context) => {
  const fake = await startFakeOllama();
  context.after(fake.close);
  const outputs = await chat(fake.host, 'tagged:latest');
  assert.equal(outputs.filter((output) => output.kind === 'thinking').map((output) => output.message).join(''), 'Rozważam pytanie.');
  assert.equal(outputs.filter((output) => output.kind === 'output').map((output) => output.message).join(''), 'Odpowiedź.');
});

test('missing usage stays unknown instead of zero', async (context) => {
  const fake = await startFakeOllama();
  context.after(fake.close);
  const outputs = await chat(fake.host, 'no-usage:latest');
  assert.equal(outputs.some((output) => output.kind === 'usage'), false);
  assert.equal(outputs.at(-1).kind, 'result');
});

test('a missing model or server fails without starting inference', async (context) => {
  const fake = await startFakeOllama();
  context.after(fake.close);
  const missing = await chat(fake.host, 'absent:latest');
  assert.deepEqual(missing.map((output) => output.kind), ['failed']);
  assert.match(missing[0].message, /nie jest zainstalowany/);
  assert.equal(fake.state.chats, 0);

  const offline = await chat('http://127.0.0.1:9', 'demo-model:latest');
  assert.deepEqual(offline.map((output) => output.kind), ['failed']);
  assert.match(offline[0].message, /Żądanie nie zostało wysłane/);
});

test('cancelling closes the transport and confirms the stop', async (context) => {
  const fake = await startFakeOllama();
  context.after(fake.close);
  const controller = new AbortController();
  const outputs = [];
  const running = runOllamaChat({ host: fake.host, model: 'slow:latest', prompt: 'hej' }, (event) => outputs.push(event), controller.signal);
  await context.waitFor(() => assert.ok(outputs.some((event) => event.kind === 'log'), 'missing initial Ollama log'));
  controller.abort();
  await running;
  assert.equal(outputs.at(-1).kind, 'cancelled');
  assert.match(outputs.at(-1).message, /zamknęło połączenie z Ollama/);
  await context.waitFor(() => assert.ok(fake.state.closedStreams === 1, 'Ollama stream still open'));
});

test('a stream that breaks before done is interrupted, not failed', async (context) => {
  const fake = await startFakeOllama();
  context.after(fake.close);
  const outputs = await chat(fake.host, 'broken:latest');
  assert.equal(outputs.at(-1).kind, 'interrupted');
  assert.match(outputs.at(-1).message, /Stan inferencji jest nieznany/);
});

test('control plane runs an Ollama task end to end and reports providers', { timeout: 30000 }, async (context) => {
  const fake = await startFakeOllama();
  const directory = await mkdtemp(join(tmpdir(), 'aicc-ollama-run-'));
  const app = createApp(join(directory, 'aicc.sqlite'), { ollamaHost: fake.host, ollamaTimeoutMs: 4000, codexExecutable: null, claudeExecutable: null });
  context.after(async () => {
    await app.close();
    await fake.close();
    await rm(directory, { recursive: true, force: true });
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const session = await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } });
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const headers = { origin, cookie, 'content-type': 'application/json' };

  const providers = await (await fetch(new URL(PROVIDERS_PATH, origin), { headers: { cookie } })).json();
  assert.deepEqual(providers.map((provider) => [provider.id, provider.state, provider.demo]), [['demo', 'available', true], ['ollama', 'available', false], ['codex', 'unavailable', false], ['claude', 'unavailable', false]]);

  const workspace = await (await fetch(new URL(WORKSPACES_PATH, origin), {
    method: 'POST', headers, body: JSON.stringify({ name: 'Ollama', directory }),
  })).json();
  const start = (body, key) => fetch(new URL(RUNS_PATH, origin), {
    method: 'POST', headers: { ...headers, 'idempotency-key': key }, body: JSON.stringify({ workspaceId: workspace.id, ...body }),
  });

  const noModel = await start({ prompt: 'x', provider: 'ollama' }, 'no-model');
  assert.equal(noModel.status, 400);
  await noModel.text();
  const badModel = await start({ prompt: 'x', provider: 'ollama', model: '../etc' }, 'bad-model');
  assert.equal(badModel.status, 400);
  await badModel.text();

  const run = await (await start({ prompt: 'test', provider: 'ollama', model: 'demo-model:latest' }, 'ollama-ok')).json();
  assert.equal(run.provider, 'ollama');
  assert.equal(run.model, 'demo-model:latest');
  const changed = await start({ prompt: 'test', provider: 'ollama', model: 'no-usage:latest' }, 'ollama-ok');
  assert.equal(changed.status, 409, 'the idempotency key covers the model');
  await changed.text();

  const slow = await (await start({ prompt: 'test', provider: 'ollama', model: 'slow:latest' }, 'ollama-slow')).json();

  async function settled(id) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = await (await fetch(new URL(`${RUNS_PATH}/${id}`, origin), { headers: { cookie } })).json();
      if (!['queued', 'running', 'cancelling'].includes(current.status)) return current;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('run did not settle');
  }

  const finished = await settled(run.id);
  assert.equal(finished.status, 'succeeded');
  assert.deepEqual(finished.usage, { source: 'ollama', inputTokens: 12, outputTokens: 3, inferenceMs: 42, estimatedCostUsd: null, billing: null });
  const stream = await (await fetch(new URL(`${RUNS_PATH}/${run.id}/events`, origin), { headers: { cookie } })).text();
  const events = stream.split('\n\n').filter((block) => block.startsWith('id: ')).map((block) => JSON.parse(block.split('\ndata: ')[1]));
  assert.equal(events.filter((event) => event.kind === 'output').map((event) => event.message).join(''), 'Echo: test.');

  const timedOut = await settled(slow.id);
  assert.equal(timedOut.status, 'interrupted');
  assert.equal(timedOut.usage, null);
});

test('cancelling while Ollama withholds headers closes the request and confirms cancellation', { timeout: 10000 }, async (context) => {
  const fake = await startFakeOllama(0, { holdHeaders: true });
  context.after(fake.close);
  const controller = new AbortController();
  const outputs = [];
  const running = runOllamaChat({ host: fake.host, model: 'slow:latest', prompt: 'x', history: [] }, (output) => {
    outputs.push(output);
  }, controller.signal);
  await context.waitFor(() => assert.ok(fake.state.chats === 1, 'Ollama request not observed'));
  controller.abort();
  await context.waitFor(() => assert.ok(fake.state.closedStreams === 1, 'Ollama stream still open'));
  await running;
  assert.deepEqual(outputs.map((output) => output.kind), ['cancelled']);
});

test('an already cancelled chat never reaches Ollama', async (context) => {
  const fake = await startFakeOllama();
  context.after(fake.close);
  const outputs = await chat(fake.host, 'demo-model:latest', AbortSignal.abort());
  assert.deepEqual(outputs.map((output) => output.kind), ['cancelled']);
  assert.equal(fake.state.chats, 0);
});
