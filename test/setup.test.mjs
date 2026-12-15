import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { parseRegQuery, windowsEnvironment } from '../apps/control-plane/dist/environment.js';
import { SESSION_PATH, SETUP_PATH, TERMINAL_PATH, terminalCommandText } from '../packages/contracts/dist/index.js';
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

test('risky catalogue commands need confirmation; the shortcut command points at this AICC', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-setup-'));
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
  assert.equal(setup.checks['ollama-installed'].state, 'missing', 'nothing on the given PATH');
  assert.equal(setup.checks['ollama-running'].state, 'missing');
  assert.equal(setup.checks['codex-found'].state, 'missing');
  if (setup.platform !== 'win32') assert.equal(setup.checks['ollama-env'].state, 'unknown', 'other systems cannot read the variables');

  const risky = setup.platform === 'win32' ? 'claude-install' : 'ollama-install';
  assert.ok(terminalCommandText(risky, setup.platform));
  assert.equal((await post({ commandId: risky })).status, 400, 'a remote script needs confirmation');
  assert.equal((await post({ commandId: risky, confirmed: true })).status, 200);
  assert.equal(launched.at(-1), terminalCommandText(risky, setup.platform));

  if (setup.platform === 'win32') {
    assert.equal((await post({ commandId: 'desktop-shortcut' })).status, 200);
    assert.ok(launched.at(-1).includes(process.cwd()), 'the shortcut starts this AICC');
    assert.ok(launched.at(-1).includes(process.execPath), 'Node starts AICC: pnpm may not be on PATH');
    assert.ok(!/\{(aiccDir|node)\}/.test(launched.at(-1)));
  }
});
