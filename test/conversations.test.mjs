import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { CONVERSATIONS_PATH, RUNS_PATH, SESSION_PATH, SETTINGS_PATH, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';
import { chatPrompt } from '../packages/providers/dist/index.js';
import { chatTitle, createConversationStore, createRunStore, HISTORY_LIMIT, openDatabase } from '../packages/storage/dist/index.js';
import { fileURLToPath } from 'node:url';
import { startFakeOllama } from './fixtures/fake-ollama.mjs';

const fakeClaude = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(context, options = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'aicc-chat-')));
  const app = createApp(join(directory, 'aicc.sqlite'), { codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9', ...options });
  context.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const session = await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } });
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const headers = { origin, cookie, 'content-type': 'application/json' };
  const call = async (path, init = {}) => {
    const response = await fetch(new URL(path, origin), { ...init, headers: { ...headers, ...init.headers } });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };
  const workspace = (await call(WORKSPACES_PATH, { method: 'POST', body: JSON.stringify({ name: 'Chat', directory }) })).body;
  return { call, workspace, origin, directory };
}

async function settle(call, conversationId) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const detail = (await call(`${CONVERSATIONS_PATH}/${conversationId}`)).body;
    if (detail.messages.every((message) => !['queued', 'running', 'cancelling'].includes(message.run.status))) return detail;
    await sleep(50);
  }
  throw new Error('chat did not settle');
}

test('a chat collects its messages in order, names itself and keeps tasks apart', { timeout: 15000 }, async (context) => {
  const { call, workspace } = await start(context);
  const created = await call(CONVERSATIONS_PATH, { method: 'POST', body: JSON.stringify({ workspaceId: workspace.id }) });
  assert.equal(created.status, 201);
  assert.equal(created.body.title, '');
  const chat = created.body;

  const send = (prompt, key) => call(RUNS_PATH, {
    method: 'POST', headers: { 'idempotency-key': key },
    body: JSON.stringify({ workspaceId: workspace.id, conversationId: chat.id, prompt }),
  });
  const first = await send('Pierwsze pytanie o projekt', 'm1');
  assert.equal(first.status, 202);
  assert.equal(first.body.conversationId, chat.id);
  assert.equal((await send('Pierwsze pytanie o projekt', 'm1')).status, 200, 'the same message is accepted once');
  const task = await call(RUNS_PATH, { method: 'POST', headers: { 'idempotency-key': 't1' }, body: JSON.stringify({ workspaceId: workspace.id, prompt: 'zadanie' }) });
  assert.equal(task.body.conversationId, null);

  let detail;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    detail = (await call(`${CONVERSATIONS_PATH}/${chat.id}`)).body;
    if (detail.messages.every((message) => message.run.status === 'succeeded')) break;
    await sleep(50);
  }
  assert.equal(detail.conversation.title, 'Pierwsze pytanie o projekt');
  assert.deepEqual(detail.messages.map((message) => message.prompt), ['Pierwsze pytanie o projekt']);
  assert.equal(detail.messages[0].run.status, 'succeeded');
  await send('Drugie', 'm2');
  detail = (await call(`${CONVERSATIONS_PATH}/${chat.id}`)).body;
  assert.deepEqual(detail.messages.map((message) => message.prompt), ['Pierwsze pytanie o projekt', 'Drugie']);
  assert.equal(detail.conversation.title, 'Pierwsze pytanie o projekt', 'later messages keep the title');

  const tasks = (await call(`${RUNS_PATH}?workspaceId=${workspace.id}`)).body;
  assert.deepEqual(tasks.map((run) => run.id), [task.body.id], 'the task list shows standalone tasks only');
  const chats = (await call(`${CONVERSATIONS_PATH}?workspaceId=${workspace.id}`)).body;
  assert.deepEqual(chats.map((item) => item.id), [chat.id]);
  assert.equal((await call(CONVERSATIONS_PATH)).body.length, 1);

  const renamed = await call(`${CONVERSATIONS_PATH}/${chat.id}`, { method: 'PATCH', body: JSON.stringify({ title: '  Plan  ' }) });
  assert.equal(renamed.body.title, 'Plan');
});

test('chat requests are checked: unknown chat, chat of another project, origin and limits', { timeout: 15000 }, async (context) => {
  const { call, workspace, origin } = await start(context);
  const other = await mkdtemp(join(tmpdir(), 'aicc-chat-other-'));
  context.after(() => rm(other, { recursive: true, force: true }));
  const second = (await call(WORKSPACES_PATH, { method: 'POST', body: JSON.stringify({ name: 'Inny', directory: other }) })).body;
  const chat = (await call(CONVERSATIONS_PATH, { method: 'POST', body: JSON.stringify({ workspaceId: second.id }) })).body;

  const message = (conversationId, key, prompt = 'x') => call(RUNS_PATH, {
    method: 'POST', headers: { 'idempotency-key': key }, body: JSON.stringify({ workspaceId: workspace.id, conversationId, prompt }),
  });
  assert.equal((await message(chat.id, 'a')).status, 404, 'a chat of another project is refused');
  assert.equal((await message('00000000-0000-0000-0000-000000000000', 'b')).status, 404);
  assert.equal((await message(chat.id, 'c', 'x'.repeat(16_001))).status, 400);
  assert.equal((await call(CONVERSATIONS_PATH, { method: 'POST', body: JSON.stringify({ workspaceId: '00000000-0000-0000-0000-000000000000' }) })).status, 404);
  assert.equal((await call(`${CONVERSATIONS_PATH}/nope`)).status, 404);
  const foreign = await fetch(new URL(CONVERSATIONS_PATH, origin), {
    method: 'POST', headers: { origin: 'http://evil.test', 'content-type': 'application/json' }, body: JSON.stringify({ workspaceId: workspace.id }),
  });
  assert.equal(foreign.status, 403);
});

test('chat titles are one line of at most 60 characters', () => {
  assert.equal(chatTitle('  Opisz\n  projekt  '), 'Opisz projekt');
  const long = chatTitle('a'.repeat(100));
  assert.equal(long.length, 60);
  assert.ok(long.endsWith('…'));
});

test('switching agents mid-chat hands the whole conversation to the next agent', { timeout: 30000 }, async (context) => {
  const ollama = await startFakeOllama();
  context.after(() => ollama.close());
  const { call, workspace, directory } = await start(context, { ollamaHost: ollama.host, claudeExecutable: fakeClaude, claudeBudgetUsd: 0.5 });
  const config = join(directory, 'claude-config');
  await mkdir(config);
  await writeFile(join(config, 'flags.json'), '{}');
  const previous = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  process.env.CLAUDE_CONFIG_DIR = config;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-chat-fixture';
  context.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const chat = (await call(CONVERSATIONS_PATH, { method: 'POST', body: JSON.stringify({ workspaceId: workspace.id }) })).body;
  const send = async (key, prompt, provider, model) => {
    await call(RUNS_PATH, {
      method: 'POST', headers: { 'idempotency-key': key },
      body: JSON.stringify({ workspaceId: workspace.id, conversationId: chat.id, prompt, provider, model }),
    });
    return settle(call, chat.id);
  };

  await send('1', 'Jak się nazywa projekt?', 'ollama', 'demo-model:latest');
  assert.deepEqual(ollama.state.lastMessages, [{ role: 'user', content: 'Jak się nazywa projekt?' }], 'the first message has no history');

  const second = await send('2', 'Przeczytaj README', 'claude', 'sonnet');
  assert.equal(second.messages[1].run.status, 'succeeded');
  assert.equal(second.messages[1].reply, 'Sprawdzam plik.\n\nREADME opisuje projekt.');
  const runs = (await readFile(join(config, 'state.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.argv);
  const claudePrompt = runs.at(-1).prompt;
  assert.match(claudePrompt, /### Użytkownik\nJak się nazywa projekt\?/);
  assert.match(claudePrompt, /### Ollama · demo-model:latest\nEcho: Jak się nazywa projekt\?\./);
  assert.ok(claudePrompt.endsWith('### Nowa wiadomość użytkownika\nPrzeczytaj README'));

  await send('3', 'Podsumuj', 'ollama', 'demo-model:latest');
  assert.deepEqual(ollama.state.lastMessages.map((message) => message.role), ['user', 'assistant', 'user', 'assistant', 'user']);
  assert.equal(ollama.state.lastMessages[3].content, 'Sprawdzam plik.\n\nREADME opisuje projekt.', 'the Claude answer reaches Ollama');

  await send('4', 'Zepsuty model', 'ollama', 'broken:latest');
  await send('5', 'Dalej', 'ollama', 'demo-model:latest');
  assert.match(ollama.state.lastMessages[7].content, /\[AICC: odpowiedź przerwana, mogła być niepełna\]/, 'an interrupted answer is marked');
});

test('tasks omit history and a failed chat answer is marked explicitly', () => {
  assert.equal(chatPrompt([], 'zadanie'), 'zadanie');
  const prompt = chatPrompt([
    { role: 'user', text: 'a' },
    { role: 'assistant', text: '', agent: 'Codex', status: 'failed' },
  ], 'b');
  assert.match(prompt, /### Codex\n\(brak treści\)\n\[AICC: odpowiedź nie powstała\]/);
  assert.equal(HISTORY_LIMIT, 60_000);
});

test('the oldest exchanges are dropped, with a note, when the history is over the limit', (context) => {
  const db = openDatabase(':memory:');
  context.after(() => db.close());
  db.prepare("INSERT INTO workspaces (id, name, directory, created_at) VALUES ('w', 'W', '/w', '2026-12-13T00:00:00Z')").run();
  const chat = createConversationStore(db).create('w', '', 0);
  const runs = createRunStore(db);
  const answer = 'x'.repeat(HISTORY_LIMIT / 2);
  for (const [index, prompt] of ['pierwsze', 'drugie'].entries()) {
    runs.enqueue({ workspaceId: 'w', conversationId: chat.id, prompt }, `k${index}`, index + 1);
    const claim = runs.claim(10 + index, 10_000);
    runs.append(claim.runId, claim.token, answer, 11 + index, 'output');
    runs.complete(claim.runId, claim.token, 'succeeded', 'ok', 12 + index);
  }
  runs.enqueue({ workspaceId: 'w', conversationId: chat.id, prompt: 'trzecie' }, 'k2', 20);
  const { history } = runs.claim(30, 10_000);
  assert.equal(history.length, 3);
  assert.match(history[0].text, /pominięto 1 najstarszych wymian/);
  assert.deepEqual(history.slice(1).map((message) => message.role === 'user' ? message.text : message.text.length), ['drugie', HISTORY_LIMIT / 2]);
});

test('settings report the configuration without secrets', { timeout: 15000 }, async (context) => {
  const previous = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-settings-fixture';
  context.after(() => {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
  });
  const { call, directory } = await start(context, { claudeBudgetUsd: 0.75, environment: async () => ({ ...process.env }) });
  const settings = await call(SETTINGS_PATH);
  assert.equal(settings.status, 200);
  assert.equal(settings.body.databaseFile, join(directory, 'aicc.sqlite'));
  assert.equal(settings.body.claudeBudgetUsd, 0.75);
  assert.equal(settings.body.codexPath, null);
  assert.equal(JSON.stringify(settings.body).includes('sk-ant'), false);
});

const fakeCodex = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));

async function withHome(context, name, value) {
  const previous = process.env[name];
  process.env[name] = value;
  context.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

async function resumeFixture(context) {
  const ollama = await startFakeOllama();
  context.after(() => ollama.close());
  const { call, workspace, directory } = await start(context, {
    ollamaHost: ollama.host, claudeExecutable: fakeClaude, codexExecutable: fakeCodex, claudeBudgetUsd: 0.5,
  });
  const claudeHome = join(directory, 'claude-home');
  const codexHome = join(directory, 'codex-home');
  await mkdir(claudeHome);
  await mkdir(codexHome);
  await writeFile(join(claudeHome, 'flags.json'), '{}');
  await withHome(context, 'CLAUDE_CONFIG_DIR', claudeHome);
  await withHome(context, 'ANTHROPIC_API_KEY', 'sk-ant-resume-fixture');
  await withHome(context, 'CODEX_HOME', codexHome);
  const observed = async (home) => (await readFile(join(home, 'state.jsonl'), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const claudeRuns = async () => (await observed(claudeHome)).filter((entry) => entry.argv);

  const chat = (await call(CONVERSATIONS_PATH, { method: 'POST', body: JSON.stringify({ workspaceId: workspace.id }) })).body;
  let key = 0;
  const send = async (prompt, provider, model) => {
    const posted = await call(RUNS_PATH, {
      method: 'POST', headers: { 'idempotency-key': `r${key += 1}` },
      body: JSON.stringify({ workspaceId: workspace.id, conversationId: chat.id, prompt, provider, model }),
    });
    assert.equal(posted.status, 202, `${provider}: ${prompt}`);
    const detail = await settle(call, chat.id);
    assert.equal(detail.messages.at(-1).run.status, 'succeeded', `${provider}: ${prompt}`);
    return detail;
  };

  return { send, claudeRuns, claudeHome, codexHome, observed };
}

test('Claude resumes a session and falls back to history after switching agents or losing it', { timeout: 30000 }, async (context) => {
  const { send, claudeRuns, claudeHome } = await resumeFixture(context);
  await send('Pierwsze', 'claude', 'sonnet');
  assert.equal((await claudeRuns()).at(-1).argv.includes('--resume'), false);
  await send('Drugie', 'claude', 'sonnet');
  let last = (await claudeRuns()).at(-1);
  assert.equal(last.argv[last.argv.indexOf('--resume') + 1], '11111111-2222-3333-4444-555555555555', 'Claude continues its session');
  assert.equal(last.prompt, 'Drugie', 'a resumed session gets the new message alone');

  await send('Trzecie', 'ollama', 'demo-model:latest');
  await send('Czwarte', 'claude', 'sonnet');
  last = (await claudeRuns()).at(-1);
  assert.equal(last.argv.includes('--resume'), false, 'after another agent the session is not resumed');
  assert.match(last.prompt, /### Ollama · demo-model:latest\nEcho: Trzecie\./);

  await writeFile(join(claudeHome, 'flags.json'), JSON.stringify({ resumeMissing: true }));
  const fallback = await send('Piąte', 'claude', 'sonnet');
  const [refused, fresh] = (await claudeRuns()).slice(-2);
  assert.ok(refused.argv.includes('--resume'));
  assert.equal(fresh.argv.includes('--resume'), false);
  assert.match(fresh.prompt, /### Nowa wiadomość użytkownika\nPiąte$/);
  assert.equal(fallback.messages.at(-1).reply, 'Sprawdzam plik.\n\nREADME opisuje projekt.');

});

test('Codex resumes read-only and starts over if its thread is lost', { timeout: 20000 }, async (context) => {
  const { send, codexHome, observed } = await resumeFixture(context);
  await send('Codex raz', 'codex');
  await send('Codex dwa', 'codex');
  const codex = await observed(codexHome);
  assert.deepEqual(codex.filter((entry) => entry.threadResume).map((entry) => entry.threadResume.threadId), ['thread-1'], 'Codex resumes its thread');
  assert.equal(codex.filter((entry) => entry.threadResume)[0].threadResume.sandbox, 'read-only', 'with the same read-only profile');

  await writeFile(join(codexHome, 'flags.json'), JSON.stringify({ resume: 'missing' }));
  await send('Codex trzy', 'codex');
  assert.equal((await observed(codexHome)).filter((entry) => entry.threadStart).length, 2, 'a lost thread starts over with the history');
});

test('a reasoning model keeps its reasoning with the message, out of the history sent to agents', { timeout: 20000 }, async (context) => {
  const ollama = await startFakeOllama();
  context.after(() => ollama.close());
  const { call, workspace } = await start(context, { ollamaHost: ollama.host });
  const chat = (await call(CONVERSATIONS_PATH, { method: 'POST', body: JSON.stringify({ workspaceId: workspace.id }) })).body;
  const send = (key, prompt, model) => call(RUNS_PATH, {
    method: 'POST', headers: { 'idempotency-key': key },
    body: JSON.stringify({ workspaceId: workspace.id, conversationId: chat.id, prompt, provider: 'ollama', model }),
  }).then(() => settle(call, chat.id));
  const first = (await send('r1', 'Pytanie', 'thinker:latest')).messages[0];
  assert.equal(first.thinking, 'Użytkownik pyta, odpowiem.');
  assert.equal(first.reply, 'Echo: Pytanie.');
  await send('r2', 'Dalej', 'demo-model:latest');
  assert.deepEqual(ollama.state.lastMessages, [
    { role: 'user', content: 'Pytanie' },
    { role: 'assistant', content: 'Echo: Pytanie.' },
    { role: 'user', content: 'Dalej' },
  ], 'only the answer reaches the next turn');
  const plain = (await settle(call, chat.id)).messages[1];
  assert.equal(plain.thinking, '');
  assert.equal(plain.thinkingSeconds, null);
});

test('thinking time runs from the first reasoning to the first answer text; one burst has none', (context) => {
  const db = openDatabase(':memory:');
  context.after(() => db.close());
  db.prepare("INSERT INTO workspaces (id, name, directory, created_at) VALUES ('w', 'W', '/w', '2026-01-01T00:00:00.000Z')").run();
  const chat = createConversationStore(db).create('w', 'Czat', 1000);
  const runs = createRunStore(db);
  const answer = (key, events, now) => {
    runs.enqueue({ workspaceId: 'w', conversationId: chat.id, prompt: key, provider: 'demo' }, key, now);
    const claim = runs.claim(now, 60_000);
    for (const [kind, message, at] of events) runs.append(claim.runId, claim.token, message, at, kind);
    runs.complete(claim.runId, claim.token, 'succeeded', 'ok', 9000);
  };
  answer('burst', [['thinking', 'Całe naraz.', 2000], ['output', 'Odpowiedź.', 2000]], 1000);
  answer('measured', [['thinking', 'Najpierw ', 2000], ['thinking', 'potem.', 5000], ['output', 'Odp', 6000], ['output', 'owiedź.', 8000]], 1500);
  const [burst, measured] = createConversationStore(db).get(chat.id).messages;
  assert.equal(burst.thinking, 'Całe naraz.');
  assert.equal(burst.thinkingSeconds, null, 'one burst of reasoning gives no duration, not a made-up "1 s"');
  assert.equal(measured.thinking, 'Najpierw potem.');
  assert.equal(measured.thinkingSeconds, 4, 'from the first reasoning to the first answer text');
});
