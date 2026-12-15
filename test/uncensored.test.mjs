import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { parseNvidiaSmi } from '../apps/control-plane/dist/hardware.js';
import { fitRating, MODEL_CATALOG, SESSION_PATH, UNCENSORED_PATH } from '../packages/contracts/dist/index.js';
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
