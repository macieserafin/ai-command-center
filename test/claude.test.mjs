import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../apps/control-plane/dist/app.js';
import { PROVIDERS_PATH, RUNS_PATH, SESSION_PATH, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';
import { checkClaude, claudeArgs, runClaudeTurn } from '../packages/providers/dist/index.js';

const fakeClaude = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const key = 'sk-ant-test-fixture';

/** A fresh CLAUDE_CONFIG_DIR for the fake, a workspace, and a test API key in the environment. */
async function setup(context, flags = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aicc-claude-')));
  const config = join(root, 'claude-config');
  const workspace = join(root, 'workspace');
  await mkdir(config);
  await mkdir(workspace);
  await writeFile(join(config, 'flags.json'), JSON.stringify(flags));
  const previous = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  process.env.CLAUDE_CONFIG_DIR = config;
  process.env.ANTHROPIC_API_KEY = key;
  context.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const entries = async () => (await readFile(join(config, 'state.jsonl'), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  // Run invocations; `auth status` probes and hook markers are read through `entries`.
  const observed = async () => (await entries()).filter((entry) => entry.argv || entry.grandchild);
  return { root, workspace, observed, entries };
}

async function turn(workspace, prompt, signal = new AbortController().signal) {
  const outputs = [];
  await runClaudeTurn({ executable: fakeClaude, cwd: workspace, model: 'sonnet', prompt, budgetUsd: 0.5 }, (output) => outputs.push(output), signal);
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

test('the P1 command line allows read-only tools, no MCP and a spend cap; --bare only with an API key', () => {
  const args = claudeArgs('sonnet', 0.5);
  for (const expected of [['--tools', 'Read,Grep,Glob'], ['--disallowedTools', 'mcp__*'], ['--permission-mode', 'dontAsk'], ['--max-budget-usd', '0.5'], ['--model', 'sonnet']]) {
    assert.equal(args[args.indexOf(expected[0]) + 1], expected[1], expected[0]);
  }
  for (const flag of ['-p', '--bare', '--strict-mcp-config', '--verbose', '--include-partial-messages']) assert.ok(args.includes(flag), flag);
  assert.equal(claudeArgs(null, 1).includes('--model'), false);

  const subscription = claudeArgs('sonnet', 0.5, 'subscription');
  assert.equal(subscription.includes('--bare'), false, '--bare would skip the subscription login');
  for (const flag of ['--safe-mode', '--disable-slash-commands', '--include-hook-events', '--strict-mcp-config']) assert.ok(subscription.includes(flag), flag);
  assert.deepEqual(JSON.parse(subscription[subscription.indexOf('--settings') + 1]), { disableAllHooks: true });
  assert.equal(subscription[subscription.indexOf('--tools') + 1], 'Read,Grep,Glob');
});

test('provider check prefers the subscription login and reads no account details', { timeout: 15000 }, async (context) => {
  const { entries } = await setup(context, { login: true });
  const ready = await checkClaude(fakeClaude, 1);
  assert.equal(ready.state, 'available', ready.detail);
  assert.equal(ready.mode, 'Subskrypcja Claude');
  assert.match(ready.detail, /limit subskrypcji/);
  assert.match(ready.detail, /Logujesz się sam/);
  assert.match(ready.detail, /ANTHROPIC_API_KEY nie trafia do Claude Code/);
  assert.equal(JSON.stringify(ready).includes('owner@example.com'), false, 'account details from auth status stay out');
  const probe = (await entries()).find((entry) => entry.auth);
  assert.equal(probe.env.includes('ANTHROPIC_API_KEY'), false, 'auth status runs without the key');

  assert.equal((await checkClaude(fakeClaude, 1, { ...process.env, AICC_CLAUDE_AUTH: 'api-key' })).mode, 'Klucz API');
  const wrong = await checkClaude(fakeClaude, 1, { ...process.env, AICC_CLAUDE_AUTH: 'oauth' });
  assert.equal(wrong.state, 'error');
  assert.match(wrong.detail, /AICC_CLAUDE_AUTH/);
});

test('without a login or a key the card says how to sign in', { timeout: 15000 }, async (context) => {
  await setup(context);
  const nothing = await checkClaude(fakeClaude, 1, { ...process.env, ANTHROPIC_API_KEY: '' });
  assert.equal(nothing.state, 'unavailable');
  assert.match(nothing.detail, /claude auth login/);
  assert.match(nothing.detail, /nie widzi danych logowania/);
  const forced = await checkClaude(fakeClaude, 1, { ...process.env, AICC_CLAUDE_AUTH: 'subscription' });
  assert.equal(forced.state, 'unavailable', 'the key does not stand in for a missing login');
});

test('a subscription run keeps the API key away from Claude Code and marks the cost as a reference', { timeout: 15000 }, async (context) => {
  const { workspace, observed } = await setup(context, { login: true, leaky: true });
  const outputs = await turn(workspace, 'opisz projekt');
  assert.equal(outputs.at(-1).kind, 'result', JSON.stringify(outputs.at(-1)));
  assert.match(outputs[0].message, /Subskrypcja Claude/);
  assert.equal(outputs.find((output) => output.kind === 'usage').usage.billing, 'subscription');
  const [run] = await observed();
  assert.equal(run.hasKey, false, 'ANTHROPIC_API_KEY would win over the login in -p');
  for (const name of ['CLAUDE_CODE_SAFE_MODE', 'CLAUDE_CODE_DISABLE_CLAUDE_MDS', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY']) assert.ok(run.env.includes(name), name);
  assert.ok(run.argv.includes('--safe-mode'));
  assert.equal(JSON.stringify(outputs).includes('owner@example.com'), false);
});

test('leaking user settings: no hook, plugin or MCP server runs in P1, and any that loads stops the run', { timeout: 30000 }, async (context) => {
  const { workspace, entries } = await setup(context, { leaky: true });
  assert.equal((await turn(workspace, 'opisz projekt')).at(-1).kind, 'result', 'API key mode isolates through --bare');
  await writeFile(join(process.env.CLAUDE_CONFIG_DIR, 'flags.json'), JSON.stringify({ login: true, leaky: true }));
  assert.equal((await turn(workspace, 'opisz projekt')).at(-1).kind, 'result', 'subscription mode isolates through --safe-mode');
  assert.equal((await entries()).some((entry) => entry.hookRan), false, 'no hook ran');

  const expected = { hook: ['interrupted', /hook spoza profilu P1 \(SessionStart: SessionStart:startup\)/], plugin: ['failed', /wtyczki: superpowers/], mcp: ['failed', /serwery MCP: github/], key: ['failed', /źródło klucza ANTHROPIC_API_KEY/] };
  for (const [leak, [kind, message]] of Object.entries(expected)) {
    await writeFile(join(process.env.CLAUDE_CONFIG_DIR, 'flags.json'), JSON.stringify({ login: true, forceLeak: leak }));
    const outputs = await turn(workspace, 'opisz projekt');
    assert.equal(outputs.at(-1).kind, kind, leak);
    assert.match(outputs.at(-1).message, message, leak);
    assert.equal(outputs.some((output) => output.kind === 'output'), false, `${leak}: no model output reaches the run`);
  }
});

test('provider check needs the CLI, a recent version and an API key', { timeout: 15000 }, async (context) => {
  await setup(context);
  assert.equal((await checkClaude(null, 1)).state, 'unavailable');
  const ready = await checkClaude(fakeClaude, 1);
  assert.equal(ready.state, 'available', ready.detail);
  assert.equal(ready.version, '2.1.330');
  assert.equal(ready.mode, 'Klucz API');
  assert.deepEqual(ready.models.map((model) => model.name), ['sonnet', 'opus', 'haiku']);
  assert.equal(JSON.stringify(ready).includes(key), false, 'the key never leaves the environment');
  const noKey = await checkClaude(fakeClaude, 1, { ...process.env, ANTHROPIC_API_KEY: '' });
  assert.equal(noKey.state, 'unavailable');
  assert.match(noKey.detail, /ANTHROPIC_API_KEY/);
});

test('a turn streams the answer, logs read tools and reports usage with a cost estimate', { timeout: 15000 }, async (context) => {
  const { workspace, observed } = await setup(context);
  process.env.AICC_TEST_SECRET = 'must-not-leak';
  context.after(() => delete process.env.AICC_TEST_SECRET);
  const outputs = await turn(workspace, 'opisz projekt');
  assert.equal(answer(outputs), 'Sprawdzam plik.\n\nREADME opisuje projekt.');
  assert.ok(outputs.some((output) => output.kind === 'log' && output.message === 'Narzędzie Read: README.md'));
  assert.deepEqual(outputs.find((output) => output.kind === 'usage').usage, {
    source: 'claude', inputTokens: 150, outputTokens: 40, inferenceMs: 2500, estimatedCostUsd: 0.0042, billing: 'api-key',
  });
  assert.equal(outputs.at(-1).kind, 'result');
  assert.equal(JSON.stringify(outputs).includes(key), false);

  const [run] = await observed();
  assert.equal(run.cwd, workspace);
  assert.equal(run.prompt, 'opisz projekt', 'the prompt goes through stdin, not argv');
  assert.equal(run.hasKey, true);
  assert.equal(run.env.includes('AICC_TEST_SECRET'), false, 'only allowlisted variables reach Claude Code');
});

test('a tool outside the profile stops the run; denials and the budget are reported', { timeout: 15000 }, async (context) => {
  const { workspace } = await setup(context);
  const bash = await turn(workspace, 'bash');
  assert.equal(bash.at(-1).kind, 'interrupted');
  assert.match(bash.at(-1).message, /spoza profilu P1 \(Bash\)/);

  const denied = await turn(workspace, 'deny');
  assert.ok(denied.some((output) => /odmówił narzędzia poza profilem: Read\(\/etc\/hosts\)/.test(output.message ?? '')));
  assert.equal(denied.at(-1).kind, 'result');

  const budget = await turn(workspace, 'budget');
  assert.equal(budget.at(-1).kind, 'failed');
  assert.match(budget.at(-1).message, /limitu kosztu 0.5 USD \(estymacja\)/);
  assert.equal(budget.find((output) => output.kind === 'usage').usage.estimatedCostUsd, 1.02);
});

test('extra tools in init refuse the run before any work', { timeout: 15000 }, async (context) => {
  const { workspace } = await setup(context, { tools: ['Read', 'Grep', 'Glob', 'Bash'] });
  const outputs = await turn(workspace, 'opisz projekt');
  assert.deepEqual(outputs.map((output) => output.kind), ['log', 'failed']);
  assert.match(outputs[1].message, /nie potwierdził profilu P1 \(dodatkowe narzędzia: Bash\)/);
});

test('cancel ends every process; a lost process is interrupted, one that never started failed', { timeout: 20000 }, async (context) => {
  const { workspace, observed } = await setup(context);
  const controller = new AbortController();
  const running = turn(workspace, 'slow', controller.signal);
  let grandchild;
  for (let attempt = 0; attempt < 50 && !grandchild; attempt += 1) {
    await sleep(100);
    grandchild = (await observed()).find((entry) => entry.grandchild)?.grandchild;
  }
  assert.ok(grandchild, 'the fake started a child process');
  controller.abort();
  const cancelled = await running;
  assert.equal(cancelled.at(-1).kind, 'cancelled');
  assert.match(cancelled.at(-1).message, /Proces Claude Code zatrzymany/);
  await sleep(200);
  assert.equal(alive(grandchild), false, 'no process outlives the run');

  const crashed = await turn(workspace, 'crash');
  assert.equal(crashed.at(-1).kind, 'interrupted');
  assert.match(crashed.at(-1).message, /bez wyniku \(kod 1\)/);
  const early = await turn(workspace, 'early');
  assert.deepEqual(early.map((output) => output.kind), ['log', 'failed']);
  assert.match(early[1].message, /nie wystartował \(kod 2\)/);
});

test('control plane runs a Claude task with the key from its environment and never exposes it', { timeout: 30000 }, async (context) => {
  const { root, workspace, observed } = await setup(context);
  const app = createApp(join(root, 'aicc.sqlite'), {
    claudeExecutable: fakeClaude, claudeBudgetUsd: 0.25, codexExecutable: null, ollamaHost: 'http://127.0.0.1:9',
  });
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const session = await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } });
    const cookie = session.headers.get('set-cookie').split(';')[0];
    const headers = { origin, cookie, 'content-type': 'application/json' };
    const providers = await (await fetch(new URL(PROVIDERS_PATH, origin), { headers: { cookie } })).text();
    assert.equal(JSON.parse(providers).find((provider) => provider.id === 'claude').state, 'available');
    const project = await (await fetch(new URL(WORKSPACES_PATH, origin), {
      method: 'POST', headers, body: JSON.stringify({ name: 'Claude', directory: workspace }),
    })).json();
    const run = await (await fetch(new URL(RUNS_PATH, origin), {
      method: 'POST', headers: { ...headers, 'idempotency-key': 'claude-1' },
      body: JSON.stringify({ workspaceId: project.id, prompt: 'opisz projekt', provider: 'claude', model: 'sonnet' }),
    })).json();
    let current;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      current = await (await fetch(new URL(`${RUNS_PATH}/${run.id}`, origin), { headers: { cookie } })).json();
      if (!['queued', 'running', 'cancelling'].includes(current.status)) break;
      await sleep(100);
    }
    assert.equal(current.status, 'succeeded');
    assert.equal(current.usage.estimatedCostUsd, 0.0042);
    const stream = await (await fetch(new URL(`${RUNS_PATH}/${run.id}/events`, origin), { headers: { cookie } })).text();
    for (const body of [providers, JSON.stringify(current), stream]) assert.equal(body.includes(key), false);
    const { argv, hasKey } = (await observed()).at(-1);
    assert.equal(hasKey, true, 'the worker passed the key through to Claude Code');
    assert.equal(argv[argv.indexOf('--max-budget-usd') + 1], '0.25');
    assert.equal(current.usage.billing, 'api-key');

    // The owner signs in with the subscription: the next run uses it and the key stays in AICC.
    await writeFile(join(process.env.CLAUDE_CONFIG_DIR, 'flags.json'), JSON.stringify({ login: true }));
    const second = await (await fetch(new URL(RUNS_PATH, origin), {
      method: 'POST', headers: { ...headers, 'idempotency-key': 'claude-2' },
      body: JSON.stringify({ workspaceId: project.id, prompt: 'opisz projekt', provider: 'claude', model: 'sonnet' }),
    })).json();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      current = await (await fetch(new URL(`${RUNS_PATH}/${second.id}`, origin), { headers: { cookie } })).json();
      if (!['queued', 'running', 'cancelling'].includes(current.status)) break;
      await sleep(100);
    }
    assert.equal(current.status, 'succeeded');
    assert.equal(current.usage.billing, 'subscription');
    assert.equal((await observed()).at(-1).hasKey, false);
  } finally {
    await app.close();
  }
});

test('Claude Code thinking becomes the reasoning; hidden thinking leaves a note', { timeout: 15000 }, async (context) => {
  const { workspace } = await setup(context, { login: true });
  const reasoning = (outputs) => outputs.filter((output) => output.kind === 'thinking').map((output) => output.message).join('');
  const thought = await turn(workspace, 'pomyśl i opisz projekt');
  assert.equal(reasoning(thought), 'Najpierw README.');
  assert.ok(!answer(thought).includes('Najpierw'));
  const hidden = await turn(workspace, 'ukryj i opisz projekt');
  assert.equal(reasoning(hidden), '[rozumowanie niedostępne]');
});

test('a whole thinking block longer than one worker message arrives complete, in pieces the runner accepts', { timeout: 15000 }, async (context) => {
  const { workspace } = await setup(context, { login: true });
  const pieces = (await turn(workspace, 'długo opisz projekt')).filter((output) => output.kind === 'thinking');
  assert.equal(pieces.map((output) => output.message).join('').length, 9000);
  assert.ok(pieces.every((output) => output.message.length <= 4096), 'the runner drops messages over 4096 characters');
});
