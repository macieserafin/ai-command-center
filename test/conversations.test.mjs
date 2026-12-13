import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { CONVERSATIONS_PATH, RUNS_PATH, SESSION_PATH, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';
import { chatTitle } from '../packages/storage/dist/index.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(context) {
  const directory = await mkdtemp(join(tmpdir(), 'aicc-chat-'));
  const app = createApp(join(directory, 'aicc.sqlite'), { codexExecutable: null, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9' });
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
  return { call, workspace, origin };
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
