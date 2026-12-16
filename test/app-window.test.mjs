import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import {
  browserCandidates,
  launchDetached,
  pickBrowser,
  probe,
  windowLaunch,
  windowProfileDir,
  windowUrl,
} from '../apps/control-plane/dist/app-window.js';

test('Windows prefers Edge, then Chrome', () => {
  const env = { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\Jan Kowalski\\AppData\\Local' };
  const list = browserCandidates('win32', env);
  assert.equal(list[0], 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.ok(list.findIndex((p) => p.endsWith('chrome.exe')) > list.findIndex((p) => p.endsWith('msedge.exe')));
  assert.ok(list.includes('C:\\Users\\Jan Kowalski\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'));
});

test('macOS order is Chrome, Edge, Chromium', () => {
  assert.deepEqual(browserCandidates('darwin', {}), [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ]);
});

test('Linux looks up each browser name on PATH in order', () => {
  assert.deepEqual(browserCandidates('linux', { PATH: '/usr/bin:/snap/bin' }), [
    '/usr/bin/google-chrome', '/snap/bin/google-chrome', '/usr/bin/chromium', '/snap/bin/chromium',
    '/usr/bin/microsoft-edge', '/snap/bin/microsoft-edge',
  ]);
});

test('pickBrowser returns the first existing candidate or null', () => {
  assert.equal(pickBrowser(['a', 'b', 'c'], (p) => p !== 'a'), 'b');
  assert.equal(pickBrowser(['a'], () => false), null);
});

test('window profile sits next to the database', () => {
  assert.equal(windowProfileDir(join('D:', 'aicc data', 'aicc.sqlite')), join('D:', 'aicc data', 'window-profile'));
});

test('app window launch keeps paths with spaces as single arguments', () => {
  const browser = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const launch = windowLaunch(browser, 'http://127.0.0.1:4310/', 'C:\\Users\\Jan Kowalski\\aicc\\window-profile', 'win32');
  assert.equal(launch.command, browser);
  assert.deepEqual(launch.args, [
    '--app=http://127.0.0.1:4310/', '--user-data-dir=C:\\Users\\Jan Kowalski\\aicc\\window-profile',
    '--window-size=1400,900', '--no-first-run', '--no-default-browser-check',
  ]);
});

test('no browser falls back to the system default per platform', () => {
  const url = 'http://127.0.0.1:4310/';
  assert.deepEqual(windowLaunch(null, url, 'p', 'win32'), { command: 'explorer.exe', args: [url] });
  assert.deepEqual(windowLaunch(null, url, 'p', 'darwin'), { command: 'open', args: [url] });
  assert.deepEqual(windowLaunch(null, url, 'p', 'linux'), { command: 'xdg-open', args: [url] });
});

test('probe tells AICC, another server and a free port apart', async (context) => {
  const app = createApp(':memory:', { codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9' });
  context.after(() => app.close());
  const aicc = await app.listen({ host: '127.0.0.1', port: 0 });
  assert.equal(await probe(aicc), 'aicc');

  const other = http.createServer((_request, response) => response.end('hello'));
  context.after(() => other.close());
  await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
  assert.equal(await probe(`http://127.0.0.1:${other.address().port}`), 'other');

  const spare = http.createServer();
  await new Promise((resolve) => spare.listen(0, '127.0.0.1', resolve));
  const freePort = spare.address().port;
  await new Promise((resolve) => spare.close(resolve));
  assert.equal(await probe(`http://127.0.0.1:${freePort}`), 'free');
});

test('window URL uses the configured port on loopback', () => {
  assert.equal(windowUrl(4311), 'http://127.0.0.1:4311/');
});

test('a port that accepts and drops the connection counts as another program', async (context) => {
  const dropper = net.createServer((socket) => socket.destroy());
  context.after(() => dropper.close());
  await new Promise((resolve) => dropper.listen(0, '127.0.0.1', resolve));
  assert.equal(await probe(`http://127.0.0.1:${dropper.address().port}`), 'other');
});

test('a launch that cannot start reports the error instead of failing silently', async () => {
  const error = await new Promise((resolve) => launchDetached({ command: 'aicc-no-such-browser-xyz', args: [] }, resolve));
  assert.match(error.message, /ENOENT|aicc-no-such-browser-xyz/);
});
