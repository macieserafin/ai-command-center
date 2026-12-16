import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createApp } from '../apps/control-plane/dist/app.js';
import { isControlPlaneHealth } from '../packages/contracts/dist/index.js';

test('serves the built web app and health endpoint on loopback', async (context) => {
  const app = createApp(':memory:', { codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9' });
  context.after(() => app.close());
  const address = await app.listen({ host: '127.0.0.1', port: 0 });

  const health = await fetch(new URL('/api/health', address));
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.ok(isControlPlaneHealth(await health.json()));

  const page = await fetch(address);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const html = await page.text();
  assert.match(html, /<title>AI Command Center<\/title>/);
  assert.match(html, /<link rel="icon" href="\/icon\.svg"/);
  const icon = await fetch(new URL('/icon.svg', address));
  assert.equal(icon.status, 200);
  assert.match(icon.headers.get('content-type'), /image\/svg\+xml/);
  const asset = html.match(/<script[^>]+src="(\/assets\/[^"\s]+\.js)"/);
  assert.ok(asset, 'built index references its JavaScript');
  const bundle = await fetch(new URL(asset[1], address));
  assert.equal(bundle.status, 200);
  assert.ok((await bundle.arrayBuffer()).byteLength > 0);
});

test('rejects requests with a nonlocal Host header', async (context) => {
  const app = createApp(':memory:', { codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9' });
  context.after(() => app.close());
  const response = await app.inject({ url: '/api/health', headers: { host: 'example.invalid' } });
  assert.equal(response.statusCode, 403);
});

test('worker readiness runs in its own Node process', async () => {
  const worker = fileURLToPath(new URL('../apps/worker/dist/readiness.js', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [worker], { timeout: 5000 });
  assert.deepEqual(JSON.parse(stdout), { service: 'worker', status: 'ready' });
});
