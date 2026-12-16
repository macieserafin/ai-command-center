import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { parseNvidiaSmi } from '../apps/control-plane/dist/hardware.js';
import { fitRating, MODEL_CATALOG, MODELS_PATH, PULL_EVENTS_PATH, PULL_PATH, SESSION_PATH, UNCENSORED_PATH } from '../packages/contracts/dist/index.js';
import { startFakeOllama } from './fixtures/fake-ollama.mjs';

const GB = 1024 ** 3;

test('the catalogue lists the eight checked models once each', () => {
  assert.equal(MODEL_CATALOG.length, 8);
  assert.equal(new Set(MODEL_CATALOG.map((entry) => entry.model)).size, 8);
  assert.ok(MODEL_CATALOG.some((entry) => entry.model === 'huihui_ai/mistral-small-abliterated:24b'));
  assert.ok(!MODEL_CATALOG.some((entry) => entry.model.includes('dolphin')), 'Dolphin 24B does not exist in the registry');
  for (const entry of MODEL_CATALOG) assert.ok(entry.name && entry.purpose && entry.sizeGb > 0, entry.model);
});

test('fit rating: VRAM with 1.5 GB to spare, then RAM leaving 8 GB to the system, else too big; unknown VRAM is unknown', () => {
  const hardware = { gpu: 'RTX 3080', vramGb: 12, ramGb: 32 };
  assert.equal(fitRating(10.5, hardware), 'vram');
  assert.equal(fitRating(10.6, hardware), 'ram');
  assert.equal(fitRating(36, hardware), 'ram');
  assert.equal(fitRating(36.1, hardware), 'too-big');
  assert.equal(fitRating(5, { gpu: null, vramGb: null, ramGb: 32 }), 'unknown');
});

test('nvidia-smi output gives the GPU name and VRAM; anything else is unknown', () => {
  assert.deepEqual(parseNvidiaSmi('NVIDIA GeForce RTX 3080, 12288\n'), { gpu: 'NVIDIA GeForce RTX 3080', vramGb: 12 });
  assert.deepEqual(parseNvidiaSmi(''), { gpu: null, vramGb: null });
  assert.deepEqual(parseNvidiaSmi('No devices were found'), { gpu: null, vramGb: null });
});

test('the Uncensored page data marks installed catalogue models and lists the other installed ones', { timeout: 15000 }, async (context) => {
  const fake = await startFakeOllama(0, { extraModels: [{ name: 'huihui_ai/qwen3.5-abliterated:9b', size: 7 * GB }] });
  const directory = await mkdtemp(join(tmpdir(), 'aicc-uncensored-'));
  const app = createApp(join(directory, 'aicc.sqlite'), {
    ollamaHost: fake.host, codexExecutable: null, claudeExecutable: null,
    hardware: async () => ({ gpu: 'RTX 3080', vramGb: 12, ramGb: 32 }),
  });
  context.after(async () => {
    await app.close();
    await fake.close();
    await rm(directory, { recursive: true, force: true });
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  assert.equal((await fetch(new URL(UNCENSORED_PATH, origin))).status, 401, 'needs the local session');
  const cookie = (await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } })).headers.get('set-cookie').split(';')[0];
  const body = await (await fetch(new URL(UNCENSORED_PATH, origin), { headers: { cookie } })).json();
  assert.deepEqual(body.hardware, { gpu: 'RTX 3080', vramGb: 12, ramGb: 32 });
  assert.equal(body.ollama, 'available');
  assert.equal(body.models.length, 8);
  const light = body.models.find((entry) => entry.model === 'huihui_ai/qwen3.5-abliterated:9b');
  assert.equal(light.installed, true);
  assert.equal(light.sizeBytes, 7 * GB, 'an installed model shows its real size');
  assert.equal(light.fit, 'vram');
  const big = body.models.find((entry) => entry.model === 'huihui_ai/qwen3.5-abliterated:35b-a3b');
  assert.equal(big.installed, false);
  assert.equal(big.fit, 'ram');
  assert.ok(body.others.some((entry) => entry.name === 'demo-model:latest'));
  assert.ok(!body.others.some((entry) => entry.name === 'huihui_ai/qwen3.5-abliterated:9b'), 'catalogue models are not listed twice');
});

async function open(context, options) {
  const fake = await startFakeOllama(0, options);
  const directory = await mkdtemp(join(tmpdir(), 'aicc-pull-'));
  const app = createApp(join(directory, 'aicc.sqlite'), {
    ollamaHost: fake.host, codexExecutable: null, claudeExecutable: null,
    hardware: async () => ({ gpu: null, vramGb: null, ramGb: 32 }),
  });
  context.after(async () => {
    await app.close();
    await fake.close();
    await rm(directory, { recursive: true, force: true });
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const cookie = (await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } })).headers.get('set-cookie').split(';')[0];
  const call = async (path, init = {}) => {
    const response = await fetch(new URL(path, origin), { ...init, headers: { origin, cookie, 'content-type': 'application/json', ...init.headers } });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const until = async (predicate) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const current = (await call(PULL_PATH)).body;
      if (predicate(current)) return current;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('pull did not reach the expected state');
  };
  return { fake, origin, cookie, call, until };
}

test('pulling a catalogue model reports progress over SSE and installs it', { timeout: 20000 }, async (context) => {
  const { fake, origin, cookie, call, until } = await open(context);
  const model = 'huihui_ai/qwen3-abliterated:14b';
  assert.equal((await call(PULL_PATH)).body, null, 'nothing pulls at first');
  const started = await call(PULL_PATH, { method: 'POST', body: JSON.stringify({ model }) });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(started.body.model, model);
  const events = await fetch(new URL(PULL_EVENTS_PATH, origin), { headers: { cookie } });
  assert.match(events.headers.get('content-type'), /text\/event-stream/);
  const done = await until((current) => current?.state === 'done');
  assert.equal(done.percent, 100);
  assert.equal(done.totalBytes, 4000, 'progress adds up every layer');
  const frames = await events.text();
  assert.match(frames, /"state":"pulling"/);
  assert.match(frames, /"state":"done"/);
  assert.deepEqual(fake.state.pulls, [model]);
  const listed = (await call(UNCENSORED_PATH)).body.models.find((entry) => entry.model === model);
  assert.equal(listed.installed, true);
});

test('only catalogue models are pulled, one at a time, from the AICC page only', { timeout: 20000 }, async (context) => {
  const { origin, cookie, call } = await open(context);
  assert.equal((await call(PULL_PATH, { method: 'POST', body: JSON.stringify({ model: 'llama3.2:latest' }) })).status, 400);
  const foreign = await fetch(new URL(PULL_PATH, origin), { method: 'POST', headers: { origin: 'http://evil.example', cookie, 'content-type': 'application/json' }, body: JSON.stringify({ model: MODEL_CATALOG[0].model }) });
  assert.equal(foreign.status, 403);
  assert.equal((await call(PULL_PATH, { method: 'POST', body: JSON.stringify({ model: 'huihui_ai/mistral-small-abliterated:24b' }) })).status, 202);
  assert.equal((await call(PULL_PATH, { method: 'POST', body: JSON.stringify({ model: MODEL_CATALOG[0].model }) })).status, 409);
});

test('a pull can be stopped, and closes the download', { timeout: 20000 }, async (context) => {
  const { fake, call, until } = await open(context);
  await call(PULL_PATH, { method: 'POST', body: JSON.stringify({ model: 'huihui_ai/mistral-small-abliterated:24b' }) });
  await until((current) => current?.percent > 0);
  assert.equal((await call(PULL_PATH, { method: 'DELETE', body: '{}' })).status, 202);
  const stopped = await until((current) => current?.state === 'cancelled');
  assert.equal(stopped.model, 'huihui_ai/mistral-small-abliterated:24b');
  await context.waitFor(() => assert.ok(fake.state.abandonedPulls === 1, 'Ollama download still open'));
  assert.equal(fake.state.abandonedPulls, 1);
  assert.equal((await call(PULL_PATH, { method: 'POST', body: JSON.stringify({ model: MODEL_CATALOG[0].model }) })).status, 202, 'a new pull may start after a stop');
});

test('any installed model can be deleted from the AICC page; an unknown one is not found', { timeout: 20000 }, async (context) => {
  const { origin, cookie, call } = await open(context);
  const foreign = await fetch(new URL(MODELS_PATH, origin), { method: 'DELETE', headers: { origin: 'http://evil.example', cookie, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'demo-model:latest' }) });
  assert.equal(foreign.status, 403);
  assert.equal((await call(MODELS_PATH, { method: 'DELETE', body: JSON.stringify({ model: 'demo-model:latest' }) })).status, 200);
  assert.ok(!(await call(UNCENSORED_PATH)).body.others.some((entry) => entry.name === 'demo-model:latest'));
  assert.equal((await call(MODELS_PATH, { method: 'DELETE', body: JSON.stringify({ model: 'demo-model:latest' }) })).status, 404);
});

test('a download awaiting HTTP headers owns its slot until stopped and releases its connection', { timeout: 10000 }, async (context) => {
  const { fake, call, until } = await open(context, { holdHeaders: true });
  const model = 'huihui_ai/deepseek-r1-abliterated:14b';
  assert.equal((await call(PULL_PATH, { method: 'POST', body: JSON.stringify({ model }) })).status, 202);
  await context.waitFor(() => assert.ok(fake.state.pulls.includes(model), 'Ollama request not observed'));
  assert.equal((await call(PULL_PATH, { method: 'POST', body: JSON.stringify({ model: MODEL_CATALOG[0].model }) })).status, 409);
  assert.equal((await call(PULL_PATH, { method: 'DELETE', body: '{}' })).status, 202);
  await context.waitFor(() => assert.ok(fake.state.abandonedPulls === 1, 'Ollama download still open'));
  assert.equal((await until((current) => current.state === 'cancelled')).model, model);
  assert.ok(!(await call(UNCENSORED_PATH)).body.models.find((entry) => entry.model === model).installed, 'the model was not downloaded');
  assert.deepEqual(fake.state.pulls, [model]);
});

test('the download events end at once when nothing is downloading', { timeout: 20000 }, async (context) => {
  const { origin, cookie } = await open(context);
  const events = await fetch(new URL(PULL_EVENTS_PATH, origin), { headers: { cookie }, signal: AbortSignal.timeout(3000) });
  assert.equal(await events.text(), 'data: null\n\n');
});

test('closing AICC during a download stops it and does not hang', { timeout: 20000 }, async (context) => {
  const fake = await startFakeOllama();
  const directory = await mkdtemp(join(tmpdir(), 'aicc-pull-close-'));
  context.after(async () => {
    await fake.close();
    await rm(directory, { recursive: true, force: true });
  });
  const app = createApp(join(directory, 'aicc.sqlite'), { ollamaHost: fake.host, codexExecutable: null, claudeExecutable: null, hardware: async () => ({ gpu: null, vramGb: null, ramGb: null }) });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const cookie = (await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } })).headers.get('set-cookie').split(';')[0];
  await fetch(new URL(PULL_PATH, origin), { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'huihui_ai/mistral-small-abliterated:24b' }) });
  const response = await fetch(new URL(PULL_EVENTS_PATH, origin), { headers: { cookie } });
  assert.equal(response.status, 200);
  const events = response.text().catch(() => '');
  await context.waitFor(() => assert.ok(fake.state.pulls.length === 1, 'Ollama request not observed'));
  const started = Date.now();
  await app.close();
  await events;
  assert.ok(Date.now() - started < 3000, 'close waited for the download');
  await context.waitFor(() => assert.ok(fake.state.abandonedPulls === 1, 'Ollama download still open'));
  assert.equal(fake.state.abandonedPulls, 1, 'the download from Ollama was closed');
});
