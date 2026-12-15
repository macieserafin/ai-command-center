import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { writeLinuxShortcut } from '../apps/control-plane/dist/desktop-shortcut.js';
import { parseRegQuery, windowsEnvironment } from '../apps/control-plane/dist/environment.js';
import { PROVIDERS_PATH, runPath, RUNS_PATH, SESSION_PATH, SETUP_PATH, TERMINAL_PATH, terminalCommandText, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';
import { findExecutable } from '../packages/providers/dist/index.js';

test('an npm shim on Windows resolves to the package script, which runs on Node', async (context) => {
  const npm = await mkdtemp(join(tmpdir(), 'aicc-npm-'));
  context.after(() => rm(npm, { recursive: true, force: true }));
  await writeFile(join(npm, 'codex.cmd'), '@echo off');
  await mkdir(join(npm, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
  await writeFile(join(npm, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), '');
  const found = findExecutable('AICC_TEST_UNSET', 'codex', [], { PATH: npm }, '@openai/codex/bin/codex.js', 'win32');
  assert.equal(found, join(npm, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
  assert.equal(findExecutable('AICC_TEST_UNSET', 'codex', [], { PATH: npm }, undefined, 'win32'), null, 'no script, no match');
});

test('reg query output becomes variables; PATH joins machine and user parts and expands %VAR%', () => {
  const user = parseRegQuery([
    '',
    'HKEY_CURRENT_USER\\Environment',
    '    Path    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Local\\Programs\\Ollama;C:\\Tools',
    '    OLLAMA_FLASH_ATTENTION    REG_SZ    1',
    '    TEMP    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Local\\Temp',
    '',
  ].join('\r\n'));
  assert.deepEqual(user, { Path: '%USERPROFILE%\\AppData\\Local\\Programs\\Ollama;C:\\Tools', OLLAMA_FLASH_ATTENTION: '1', TEMP: '%USERPROFILE%\\AppData\\Local\\Temp' });
  const machine = { Path: 'C:\\Windows\\system32;%SystemRoot%', SystemRoot: 'C:\\Windows' };
  const env = windowsEnvironment({ USERPROFILE: 'C:\\Users\\jan', Path: 'C:\\stale', SystemRoot: 'C:\\Windows' }, machine, user);
  assert.equal(env.Path, 'C:\\Windows\\system32;C:\\Windows;C:\\Users\\jan\\AppData\\Local\\Programs\\Ollama;C:\\Tools');
  assert.equal(env.PATH, undefined, 'one PATH entry, as Windows has');
  assert.equal(env.OLLAMA_FLASH_ATTENTION, '1');
  assert.equal(env.TEMP, 'C:\\Users\\jan\\AppData\\Local\\Temp');
});

test('Windows refresh preserves explicit provider configuration and retains PATH if the registry has none', () => {
  const env = windowsEnvironment(
    { PATH: 'C:\\local-bin', AICC_CODEX_PATH: 'C:\\local-bin\\codex.exe', CODEX_HOME: 'C:\\test-profile' },
    { Codex_Home: 'C:\\other-profile' },
    { AICC_CODEX_PATH: 'C:\\another-bin\\codex.exe', OLLAMA_FLASH_ATTENTION: '1' },
  );
  assert.deepEqual(env, {
    PATH: 'C:\\local-bin', AICC_CODEX_PATH: 'C:\\local-bin\\codex.exe', CODEX_HOME: 'C:\\test-profile', OLLAMA_FLASH_ATTENTION: '1',
  });
});

test('a provider found after startup can be checked and used without restarting AICC', { timeout: 15000 }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-setup-run-'));
  const env = { ...process.env, PATH: directory, Path: directory, AICC_CODEX_PATH: undefined, CODEX_HOME: directory };
  const app = createApp(join(directory, 'aicc.sqlite'), {
    environment: async () => ({ ...env }), claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9',
  });
  context.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const origin = { host: 'localhost', origin: 'http://localhost' };
  const session = await app.inject({ method: 'POST', url: SESSION_PATH, headers: origin });
  assert.equal(session.statusCode, 204, session.body);
  const headers = { ...origin, cookie: session.headers['set-cookie'].split(';')[0] };
  const get = async (url) => (await app.inject({ url, headers })).json();
  assert.equal((await get(SETUP_PATH)).checks['codex-found'].state, 'missing');

  const bin = join(directory, 'new installation');
  await mkdir(bin);
  const fixture = new URL('./fixtures/fake-codex.mjs', import.meta.url);
  let executable;
  if (process.platform === 'win32') {
    const packageBin = join(bin, 'node_modules', '@openai', 'codex', 'bin');
    await mkdir(packageBin, { recursive: true });
    await writeFile(join(bin, 'codex.cmd'), '@exit /b 1');
    executable = join(packageBin, 'codex.js');
    await writeFile(executable, `import(${JSON.stringify(fixture.href)});`);
    delete env.PATH;
    env.Path = bin;
  } else {
    executable = join(bin, 'codex');
    await writeFile(executable, `#!${process.execPath}\nimport(${JSON.stringify(fixture.href)});\n`, { mode: 0o755 });
    env.PATH = bin;
  }
  assert.equal((await get(SETUP_PATH)).checks['codex-found'].detail, executable);
  assert.equal((await get(PROVIDERS_PATH)).find((provider) => provider.id === 'codex').state, 'available');
  const workspace = (await app.inject({ method: 'POST', url: WORKSPACES_PATH, headers, payload: { name: 'P', directory } })).json();
  const run = (await app.inject({ method: 'POST', url: RUNS_PATH, headers: { ...headers, 'idempotency-key': 'post-install' }, payload: { workspaceId: workspace.id, provider: 'codex', model: 'gpt-test', prompt: 'cześć' } })).json();
  const url = runPath(run.id);
  let state = await get(url);
  for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(state.status); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    state = await get(url);
  }
  assert.equal(state.status, 'succeeded', JSON.stringify(state));
  const observations = (await readFile(join(directory, 'state.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(observations.some((event) => event.threadStart?.cwd === workspace.directory));
});

test('the Linux launcher preserves paths with spaces and does not replace an existing shortcut', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-linux-shortcut-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const node = '/usr/bin/node';
  const launcher = '/home/Jan Kowalski/AICC/apps/control-plane/dist/app-launcher.js';
  const shortcut = await writeLinuxShortcut(directory, node, launcher);
  assert.match(await readFile(shortcut, 'utf8'), /^Exec="\/usr\/bin\/node" "\/home\/Jan Kowalski\/AICC\/apps\/control-plane\/dist\/app-launcher\.js"$/m);
  await assert.rejects(() => writeLinuxShortcut(directory, node, launcher), { code: 'EEXIST' });
  assert.equal(terminalCommandText('desktop-shortcut', 'linux', undefined, "/home/Jan's AICC", node), "'/usr/bin/node' '/home/Jan'\\''s AICC/apps/control-plane/dist/desktop-shortcut.js'");
});

test('risky catalogue commands need confirmation; the shortcut command points at this AICC', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-setup-'));
  const installed = join(directory, process.platform === 'win32' ? 'ollama.exe' : 'ollama');
  await writeFile(installed, '', { mode: 0o755 });
  const launched = [];
  const app = createApp(join(directory, 'aicc.sqlite'), {
    codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9',
    openTerminal: async (where, command) => { launched.push(command); return { state: 'opened', terminal: 'test' }; },
    environment: async () => ({ PATH: directory, Path: directory }),
  });
  context.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const cookie = (await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } })).headers.get('set-cookie').split(';')[0];
  const post = (body) => fetch(new URL(TERMINAL_PATH, origin), { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const setup = await (await fetch(new URL(SETUP_PATH, origin), { headers: { cookie } })).json();
  assert.ok(['win32', 'darwin', 'linux'].includes(setup.platform));
  assert.deepEqual(setup.checks['ollama-installed'], { state: 'ok', detail: installed });
  assert.equal(setup.checks['ollama-running'].state, 'missing');
  assert.equal(setup.checks['codex-found'].state, 'missing');
  if (setup.platform !== 'win32') assert.equal(setup.checks['ollama-env'].state, 'unknown', 'other systems cannot read the variables');

  const risky = 'claude-install';
  assert.ok(terminalCommandText(risky, setup.platform));
  assert.equal((await post({ commandId: risky })).status, 400, 'a remote script needs confirmation');
  assert.equal((await post({ commandId: risky, confirmed: true })).status, 200);
  assert.equal(launched.at(-1), terminalCommandText(risky, setup.platform));

  if (setup.platform !== 'darwin') {
    assert.equal((await post({ commandId: 'desktop-shortcut' })).status, 200);
    assert.ok(launched.at(-1).includes(process.cwd()), 'the shortcut starts this AICC');
    assert.ok(launched.at(-1).includes(process.execPath), 'Node starts AICC: pnpm may not be on PATH');
    assert.ok(!/\{(aiccDir|node)\}/.test(launched.at(-1)));
  }
});
