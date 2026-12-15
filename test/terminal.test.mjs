import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { present, terminalLaunches } from '../apps/control-plane/dist/terminal.js';
import { SESSION_PATH, TERMINAL_PATH, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';

const exists = (present) => (path) => present.includes(path);

test('Windows Terminal and the PowerShell fallback preserve an entire catalogue command', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\Jan Kowalski\\AppData\\Local', SystemRoot: 'C:\\Windows' };
  const wt = 'C:\\Users\\Jan Kowalski\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe';
  const directory = 'C:\\Projekty\\Moja app';
  const command = 'setx OLLAMA_FLASH_ATTENTION 1; setx OLLAMA_KV_CACHE_TYPE q8_0; Write-Output "Skrót"';
  const [first, fallback] = terminalLaunches('win32', directory, command, env, exists([wt]));
  const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const encoded = first.args.at(-1);
  assert.match(encoded, /^[A-Za-z0-9+/]+=*$/);
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), command);
  assert.deepEqual(first, { command: wt, args: ['-d', directory, powershell, '-NoExit', '-EncodedCommand', encoded], cwd: directory });
  assert.deepEqual(fallback, { command: powershell, args: ['-NoExit', '-EncodedCommand', encoded], cwd: directory });
  assert.equal(terminalLaunches('win32', 'C:\\p;q', null, env, exists([wt]))[0].command, powershell);
  const [plain] = terminalLaunches('win32', 'C:\\p', null, env, exists([wt]));
  assert.deepEqual(plain.args, ['-d', 'C:\\p']);
  const [noWt] = terminalLaunches('win32', 'C:\\p', null, env, exists([]));
  assert.deepEqual(noWt.args, ['-NoExit']);
});

test('macOS opens Terminal in the folder, or runs the command there through AppleScript', () => {
  const [plain] = terminalLaunches('darwin', '/Users/jan/my app', null, {}, exists([]));
  assert.deepEqual(plain, { command: 'open', args: ['-a', 'Terminal', '/Users/jan/my app'], cwd: '/Users/jan/my app' });
  const [run] = terminalLaunches('darwin', `/Users/jan/it's "x"`, 'ollama list', {}, exists([]));
  assert.equal(run.command, 'osascript');
  assert.deepEqual(run.args, ['-e', `tell application "Terminal" to do script "cd '/Users/jan/it'\\\\''s \\"x\\"' && ollama list"`, '-e', 'tell application "Terminal" to activate']);
});

test('Linux tries the usual terminals in order and keeps the shell open after the command', () => {
  const env = { PATH: '/usr/local/bin:/usr/bin' };
  const launches = terminalLaunches('linux', '/home/jan/app', 'ollama ps', env, exists(['/usr/bin/gnome-terminal', '/usr/bin/xterm']));
  assert.deepEqual(launches.map((launch) => launch.command), ['/usr/bin/gnome-terminal', '/usr/bin/xterm']);
  assert.deepEqual(launches[0].args, ['--', 'bash', '-c', 'ollama ps; exec bash']);
  assert.deepEqual(launches[1].args, ['-e', 'bash', '-c', 'ollama ps; exec bash']);
  assert.deepEqual(terminalLaunches('linux', '/home/jan/app', null, env, exists([])), []);
});

async function open(context, launched) {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-terminal-'));
  const app = createApp(join(directory, 'aicc.sqlite'), {
    codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9',
    openTerminal: async (directory, command) => { launched.push({ directory, command }); return { state: 'opened', terminal: 'test' }; },
  });
  context.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const cookie = (await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } })).headers.get('set-cookie').split(';')[0];
  const call = async (path, body, headers = {}) => {
    const response = await fetch(new URL(path, origin), { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  return { call, directory };
}

test('the terminal opens in the project or the home folder and runs only catalogue commands', { timeout: 15000 }, async (context) => {
  const launched = [];
  const { call, directory } = await open(context, launched);
  const workspace = (await call(WORKSPACES_PATH, { name: 'P', directory })).body;
  assert.equal((await call(TERMINAL_PATH, { workspaceId: workspace.id })).status, 200);
  assert.equal((await call(TERMINAL_PATH, {})).status, 200);
  assert.equal((await call(TERMINAL_PATH, { commandId: 'ollama-run', model: 'huihui_ai/qwen3.5-abliterated:9b' })).status, 200);
  assert.deepEqual(launched, [
    { directory: await realpath(directory), command: null },
    { directory: homedir(), command: null },
    { directory: homedir(), command: 'ollama run huihui_ai/qwen3.5-abliterated:9b' },
  ]);

  assert.equal((await call(TERMINAL_PATH, { commandId: 'rm -rf /' })).status, 400, 'raw text is never a command');
  assert.equal((await call(TERMINAL_PATH, { commandId: 'ollama-run', model: 'llama3.2:latest' })).status, 400, 'only catalogue models');
  assert.equal((await call(TERMINAL_PATH, { commandId: 'ollama-run' })).status, 400);
  assert.equal((await call(TERMINAL_PATH, { commandId: 'ollama-list', model: 'huihui_ai/qwen3.5-abliterated:9b' })).status, 400, 'no argument where none is taken');
  assert.equal((await call(TERMINAL_PATH, { workspaceId: '00000000-0000-4000-8000-000000000000' })).status, 404);
  assert.equal((await call(TERMINAL_PATH, {}, { origin: 'http://evil.example' })).status, 403);
  assert.equal(launched.length, 3, 'refused requests open nothing');
});

test('Windows app aliases such as wt.exe count as present', { skip: process.platform !== 'win32' || !process.env.LOCALAPPDATA }, async (context) => {
  const { readdir } = await import('node:fs/promises');
  const folder = join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps');
  const entries = await readdir(folder).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const alias = entries.includes('wt.exe') ? 'wt.exe' : entries.find((name) => name.endsWith('.exe'));
  if (!alias) return context.skip('No Windows app execution aliases on this host');
  assert.equal(present(join(folder, alias)), true);
  assert.equal(present(join(folder, 'aicc-missing.exe')), false);
});
