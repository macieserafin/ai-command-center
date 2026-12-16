import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../apps/control-plane/dist/app.js';
import { PROVIDERS_PATH, RUNS_PATH, SESSION_PATH, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';
import { checkCodex, CODEX_LOCKDOWN_ARGS, resolveCodexExecutable, runCodexTurn } from '../packages/providers/dist/index.js';

const fakeCodex = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A fresh CODEX_HOME for the fake (flags in, observations out) and a workspace directory. */
async function setup(context, flags = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aicc-codex-')));
  const home = join(root, 'codex-home');
  const workspace = join(root, 'workspace');
  await mkdir(home);
  await mkdir(workspace);
  await writeFile(join(home, 'flags.json'), JSON.stringify(flags));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  context.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  const observed = async () => (await readFile(join(home, 'state.jsonl'), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { root, workspace, observed };
}

async function turn(workspace, prompt, signal = new AbortController().signal) {
  const outputs = [];
  await runCodexTurn({ executable: fakeCodex, cwd: workspace, model: null, prompt }, (output) => outputs.push(output), signal);
  return outputs;
}

const answer = (outputs) => outputs.filter((output) => output.kind === 'output').map((output) => output.message).join('');
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('Codex is found through AICC_CODEX_PATH or PATH, and a bad override fails fast', { skip: process.platform === 'win32', timeout: 15000 }, async (context) => {
  const { root } = await setup(context);
  assert.equal(resolveCodexExecutable({ AICC_CODEX_PATH: fakeCodex }), fakeCodex);
  assert.throws(() => resolveCodexExecutable({ AICC_CODEX_PATH: 'codex' }), /absolute path/);
  assert.throws(() => resolveCodexExecutable({ AICC_CODEX_PATH: join(root, 'missing') }), /absolute path/);
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'codex'), '#!/bin/sh\n');
  await chmod(join(bin, 'codex'), 0o755);
  assert.equal(resolveCodexExecutable({ PATH: bin }), join(bin, 'codex'));
});

test('provider check reports login mode, models and the P1 profile with tools locked down', { timeout: 15000 }, async (context) => {
  const { observed } = await setup(context, { mcp: 'leaky' });
  process.env.AICC_TEST_SECRET = 'must-not-leak';
  context.after(() => delete process.env.AICC_TEST_SECRET);

  const status = await checkCodex(fakeCodex);
  assert.equal(status.state, 'available', status.detail);
  assert.equal(status.version, '0.0.0-fixture');
  assert.equal(status.mode, 'ChatGPT (plus)');
  assert.equal(status.profile, 'P1 · tylko odczyt');
  assert.deepEqual(status.models.map((model) => model.name), ['fixture-default', 'fixture-small'], 'default first, hidden excluded');
  assert.match(status.detail, /nie była testowana/);

  const launches = (await observed()).filter((entry) => entry.argv);
  assert.equal(launches.length, 2, 'restarted once to disable the MCP server that exposed tools');
  for (const launch of launches) {
    assert.deepEqual(launch.argv.slice(1, 1 + CODEX_LOCKDOWN_ARGS.length), CODEX_LOCKDOWN_ARGS);
    assert.equal(launch.env.includes('AICC_TEST_SECRET'), false, 'only allowlisted variables reach Codex');
  }
  assert.ok(launches[1].argv.includes('mcp_servers.leaky.enabled=false'));
});

test('provider check explains a missing install and a signed-out account', { timeout: 15000 }, async (context) => {
  await setup(context, { account: 'none' });
  const missing = await checkCodex(null);
  assert.equal(missing.state, 'unavailable');
  assert.match(missing.detail, /Nie znaleziono Codex/);
  const signedOut = await checkCodex(fakeCodex);
  assert.equal(signedOut.state, 'unavailable');
  assert.match(signedOut.detail, /nie jest zalogowany/);
});

test('a turn runs read-only in the workspace and reports output, commands and usage', { timeout: 15000 }, async (context) => {
  const { workspace, observed } = await setup(context);
  const outputs = await turn(workspace, 'opisz projekt');
  assert.equal(answer(outputs), 'Plik README zawiera opis projektu.\n\nGotowe.');
  assert.ok(outputs.some((output) => output.kind === 'log' && /Komenda w sandboxie: cat README.md · completed · kod 0/.test(output.message)));
  assert.deepEqual(outputs.find((output) => output.kind === 'usage').usage, { source: 'codex', inputTokens: 120, outputTokens: 20, inferenceMs: 1234, estimatedCostUsd: null, billing: null });
  assert.equal(outputs.at(-1).kind, 'result');

  const state = await observed();
  assert.equal(state[0].cwd, workspace);
  const { threadStart } = state.find((entry) => entry.threadStart);
  assert.equal(threadStart.cwd, workspace);
  assert.equal(threadStart.sandbox, 'read-only');
  assert.equal(threadStart.approvalPolicy, 'never');
});

test('approval requests are declined in profile P1', { timeout: 15000 }, async (context) => {
  const { workspace, observed } = await setup(context);
  const outputs = await turn(workspace, 'approval');
  assert.ok(outputs.some((output) => /Odrzucono prośbę Codex item\/commandExecution\/requestApproval/.test(output.message ?? '')));
  assert.deepEqual((await observed()).find((entry) => entry.approval).approval, { decision: 'decline' });
  assert.equal(outputs.at(-1).kind, 'result');
});

test('a tool outside the profile is interrupted', { timeout: 15000 }, async (context) => {
  const { workspace, observed } = await setup(context);
  const outputs = await turn(workspace, 'mcp');
  assert.equal(outputs.at(-1).kind, 'interrupted');
  assert.match(outputs.at(-1).message, /spoza profilu P1 \(mcpToolCall\)/);
  assert.ok((await observed()).some((entry) => entry.interrupt));
});

test('cancel interrupts the turn and ends every process it started', { timeout: 20000 }, async (context) => {
  for (const [prompt, kind, expected] of [['slow', 'cancelled', /Codex potwierdził przerwanie/], ['hang', 'interrupted', /bez potwierdzenia. Stan tury jest nieznany/]]) {
    const { workspace, observed } = await setup(context);
    const controller = new AbortController();
    const running = turn(workspace, prompt, controller.signal);
    let grandchild;
    for (let attempt = 0; attempt < 50 && !grandchild; attempt += 1) {
      await sleep(100);
      grandchild = (await observed()).find((entry) => entry.grandchild)?.grandchild;
    }
    assert.ok(grandchild, `${prompt}: the fake started a child process`);
    controller.abort();
    const outputs = await running;
    assert.equal(outputs.at(-1).kind, kind, prompt);
    assert.match(outputs.at(-1).message, expected);
    await context.waitFor(() => assert.ok(!alive(grandchild), 'provider child still running'), { timeout: 3000 });
  }
});

test('a lost process, a failed turn and a writable sandbox are reported honestly', { timeout: 15000 }, async (context) => {
  const { workspace } = await setup(context);
  const crashed = await turn(workspace, 'crash');
  assert.equal(crashed.at(-1).kind, 'interrupted');
  assert.match(crashed.at(-1).message, /przed końcem tury. Stan tury jest nieznany/);

  const failed = await turn(workspace, 'fail');
  assert.equal(failed.at(-1).kind, 'failed');
  assert.match(failed.at(-1).message, /Limit użycia wyczerpany/);

  const unsafe = await setup(context, { sandbox: 'wrong' });
  const refused = await turn(unsafe.workspace, 'opisz projekt');
  assert.deepEqual(refused.map((output) => output.kind), ['failed']);
  assert.match(refused[0].message, /nie potwierdził sandboxa/);
  assert.equal((await unsafe.observed()).some((entry) => entry.interrupt), false);
});

test('control plane runs a Codex task in the project directory', { timeout: 30000 }, async (context) => {
  const { root, workspace } = await setup(context);
  const app = createApp(join(root, 'aicc.sqlite'), { codexExecutable: fakeCodex, claudeExecutable: null, ollamaHost: 'http://127.0.0.1:9' });
  try {
    await controlPlaneRun(app, workspace);
  } finally {
    await app.close(); // before setup's cleanup removes the database (Windows keeps it locked while open)
  }
});

async function controlPlaneRun(app, workspace) {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const session = await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } });
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const headers = { origin, cookie, 'content-type': 'application/json' };

  const providers = await (await fetch(new URL(PROVIDERS_PATH, origin), { headers: { cookie } })).json();
  const codex = providers.find((provider) => provider.id === 'codex');
  assert.equal(codex.state, 'available', codex.detail);

  const project = await (await fetch(new URL(WORKSPACES_PATH, origin), {
    method: 'POST', headers, body: JSON.stringify({ name: 'Codex', directory: workspace }),
  })).json();
  const run = await (await fetch(new URL(RUNS_PATH, origin), {
    method: 'POST', headers: { ...headers, 'idempotency-key': 'codex-1' },
    body: JSON.stringify({ workspaceId: project.id, prompt: 'opisz projekt', provider: 'codex' }),
  })).json();
  assert.equal(run.provider, 'codex');
  assert.equal(run.model, null, 'Codex may use its default model');

  let current;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    current = await (await fetch(new URL(`${RUNS_PATH}/${run.id}`, origin), { headers: { cookie } })).json();
    if (!['queued', 'running', 'cancelling'].includes(current.status)) break;
    await sleep(100);
  }
  assert.equal(current.status, 'succeeded');
  assert.deepEqual(current.usage, { source: 'codex', inputTokens: 120, outputTokens: 20, inferenceMs: 1234, estimatedCostUsd: null, billing: null });
  const stream = await (await fetch(new URL(`${RUNS_PATH}/${run.id}/events`, origin), { headers: { cookie } })).text();
  const events = stream.split('\n\n').filter((block) => block.startsWith('id: ')).map((block) => JSON.parse(block.split('\ndata: ')[1]));
  assert.equal(events[0].message, 'Zadanie dla codex (model domyślny) dodano do kolejki.');
  assert.match(events.filter((event) => event.kind === 'output').map((event) => event.message).join(''), /Plik README zawiera opis projektu/);
}

test('Codex reasoning summaries become the reasoning, streamed or sent whole, apart from the answer', { timeout: 15000 }, async (context) => {
  const { workspace, observed } = await setup(context);
  const outputs = await turn(workspace, 'pomyśl i opisz projekt');
  assert.equal(outputs.filter((output) => output.kind === 'thinking').map((output) => output.message).join(''), 'Czytam README.\n\nPotem odpowiem.');
  assert.equal(answer(outputs), 'Plik README zawiera opis projektu.\n\nGotowe.');
  const { turnStart } = (await observed()).find((entry) => entry.turnStart);
  assert.equal(turnStart.summary, 'auto', 'AICC asks for reasoning summaries even when the user turned them off');
});
