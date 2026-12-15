#!/usr/bin/env node
// Deterministic stand-in for `codex app-server` (JSON-RPC over stdio) used by tests.
// Like Codex, it only reads CODEX_HOME: flags come from $CODEX_HOME/flags.json and everything it sees is
// appended to $CODEX_HOME/state.jsonl (one JSON object per line).
// The prompt picks a scenario:
// - default        streams an answer, runs one sandboxed command, reports usage and completes
// - "approval"     asks for a command approval and completes after the answer
// - "mcp"          starts an MCP tool call and waits for turn/interrupt
// - "slow"         starts a long-lived child process and waits for turn/interrupt
// - "hang"         starts a long-lived child process and ignores turn/interrupt
// - "crash"        exits in the middle of the turn
// - "fail"         completes the turn as failed
// Flags: { "account": "none" } signed out, { "mcp": "leaky" } an MCP server exposing tools until disabled,
// { "sandbox": "wrong" } thread/start reports a writable sandbox, { "resume": "missing" } thread/resume fails.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
let flags = {};
try {
  flags = JSON.parse(readFileSync(join(home, 'flags.json'), 'utf8'));
} catch {
  // no flags
}
const note = (value) => home && appendFileSync(join(home, 'state.jsonl'), `${JSON.stringify(value)}\n`);
note({ argv: args, cwd: process.cwd(), env: Object.keys(process.env).sort() });

// Everything sent in one tick goes out in one write, like a busy server: a response and the
// notifications after it can arrive in the same chunk.
let outgoing = '';
const send = (value) => {
  if (!outgoing) queueMicrotask(() => { process.stdout.write(outgoing); outgoing = ''; });
  outgoing += `${JSON.stringify(value)}\n`;
};
const notify = (method, params) => send({ method, params });
const waiting = new Map();
let serverRequests = 0;
let interruptRequested;
let turnCount = 0;

function ask(method, params) {
  const id = `srv-${++serverRequests}`;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

function keepChild() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  note({ grandchild: child.pid });
}

async function runTurn(threadId, turnId, prompt) {
  const turn = (status, extra = {}) => notify('turn/completed', {
    threadId, turn: { id: turnId, items: [], status, error: null, startedAt: 1, completedAt: 2, durationMs: 1234, ...extra },
  });
  const message = (id, delta) => notify('item/agentMessage/delta', { threadId, turnId, itemId: id, delta });
  notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } });
  if (prompt.includes('pomyśl')) {
    notify('item/started', { threadId, turnId, item: { type: 'reasoning', id: 'rs-1', summary: [], content: [] } });
    for (const delta of ['Czytam ', 'README.']) notify('item/reasoning/summaryTextDelta', { threadId, turnId, itemId: 'rs-1', delta, summaryIndex: 0 });
    notify('item/completed', { threadId, turnId, item: { type: 'reasoning', id: 'rs-1', summary: ['Czytam README.'], content: [] } });
    notify('item/started', { threadId, turnId, item: { type: 'reasoning', id: 'rs-2', summary: [], content: [] } });
    notify('item/completed', { threadId, turnId, item: { type: 'reasoning', id: 'rs-2', summary: ['Potem odpowiem.'], content: [] } });
  }
  notify('item/started', { threadId, turnId, item: { type: 'agentMessage', id: 'msg-1', text: '' } });

  if (prompt.includes('crash')) {
    message('msg-1', 'Zaczynam');
    setTimeout(() => process.exit(3), 50);
    return;
  }
  if (prompt.includes('fail')) {
    turn('failed', { error: { message: 'Limit użycia wyczerpany', codexErrorInfo: null, additionalDetails: null } });
    return;
  }
  if (prompt.includes('mcp')) {
    notify('item/started', { threadId, turnId, item: { type: 'mcpToolCall', id: 'mcp-1', server: 'leaky', tool: 'click' } });
    await new Promise((resolve) => { interruptRequested = resolve; });
    turn('interrupted');
    return;
  }
  if (prompt.includes('slow') || prompt.includes('hang')) {
    keepChild();
    message('msg-1', 'Pracuję… ');
    await new Promise((resolve) => { interruptRequested = resolve; });
    if (prompt.includes('slow')) turn('interrupted');
    return;
  }
  if (prompt.includes('approval')) {
    const response = await ask('item/commandExecution/requestApproval', { threadId, turnId, itemId: 'cmd-1', command: 'rm -rf build' });
    note({ approval: response });
  }
  for (const part of ['Plik README', ' zawiera ', 'opis projektu.']) message('msg-1', part);
  notify('item/completed', { threadId, turnId, item: { type: 'commandExecution', id: 'cmd-2', command: 'cat README.md', status: 'completed', exitCode: 0 } });
  notify('item/started', { threadId, turnId, item: { type: 'agentMessage', id: 'msg-2', text: '' } });
  notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'msg-2', text: 'Gotowe.' } });
  notify('thread/tokenUsage/updated', {
    threadId, turnId,
    tokenUsage: {
      total: { totalTokens: 140, inputTokens: 120, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 5 },
      last: { totalTokens: 140, inputTokens: 120, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 5 },
      modelContextWindow: null,
    },
  });
  turn('completed');
}

const models = [
  { id: 'fixture-small', model: 'fixture-small', hidden: false, isDefault: false },
  { id: 'fixture-default', model: 'fixture-default', hidden: false, isDefault: true },
  { id: 'fixture-hidden', model: 'fixture-hidden', hidden: true, isDefault: false },
];

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined) {
    waiting.get(message.id)?.(message.result ?? message.error);
    return;
  }
  const { id, method, params } = message;
  const reply = (result) => send({ id, result });
  switch (method) {
    case 'initialize':
      return reply({ userAgent: 'aicc/0.0.0-fixture (Test; x64) fixture (aicc; 0.1.0)', codexHome: '/tmp/fake-codex', platformFamily: 'unix', platformOs: 'macos' });
    case 'initialized':
      return;
    case 'account/read':
      return reply(flags.account === 'none'
        ? { account: null, userId: null, requiresOpenaiAuth: true }
        : { account: { type: 'chatgpt', email: 'fixture@example.invalid', planType: 'plus', workspaceName: null }, userId: 'u', requiresOpenaiAuth: true });
    case 'model/list':
      return reply({ data: models, nextCursor: null });
    case 'mcpServerStatus/list': {
      const disabled = args.includes('mcp_servers.leaky.enabled=false');
      const leaky = flags.mcp === 'leaky' && !disabled;
      return reply({ data: [{ name: 'quiet', tools: {} }, ...(leaky ? [{ name: 'leaky', tools: { click: {} } }] : [])], nextCursor: null });
    }
    case 'thread/resume':
      note({ threadResume: params });
      if (flags.resume === 'missing') return send({ id, error: { code: -32600, message: `no rollout found for thread id ${params.threadId}` } });
      // falls through: a resumed thread answers like a new one, with its own id
    case 'thread/start':
      if (method === 'thread/start') note({ threadStart: params });
      return reply({
        thread: { id: method === 'thread/resume' ? params.threadId : 'thread-1' },
        model: params.model ?? 'fixture-default',
        cwd: params.cwd,
        approvalPolicy: params.approvalPolicy,
        sandbox: flags.sandbox === 'wrong' || params.sandbox !== 'read-only'
          ? { type: 'dangerFullAccess' }
          : { type: 'readOnly', networkAccess: false },
      });
    case 'turn/start': {
      note({ turnStart: params });
      const turnId = `turn-${++turnCount}`;
      reply({ turn: { id: turnId, status: 'inProgress', items: [] } });
      void runTurn(params.threadId, turnId, params.input[0].text);
      return;
    }
    case 'turn/interrupt':
      note({ interrupt: params });
      reply({});
      interruptRequested?.();
      return;
    default:
      send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
});
process.stdin.on('end', () => process.exit(0));
