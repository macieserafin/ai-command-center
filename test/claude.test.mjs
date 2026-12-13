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
  const observed = async () => (await readFile(join(config, 'state.jsonl'), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { root, workspace, observed };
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

test('the P1 command line allows read-only tools, no MCP, API key only and a spend cap', () => {
  const args = claudeArgs('sonnet', 0.5);
  for (const expected of [['--tools', 'Read,Grep,Glob'], ['--disallowedTools', 'mcp__*'], ['--permission-mode', 'dontAsk'], ['--max-budget-usd', '0.5'], ['--model', 'sonnet']]) {
    assert.equal(args[args.indexOf(expected[0]) + 1], expected[1], expected[0]);
  }
  for (const flag of ['-p', '--bare', '--strict-mcp-config', '--verbose', '--include-partial-messages']) assert.ok(args.includes(flag), flag);
  assert.equal(claudeArgs(null, 1).includes('--model'), false);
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
  assert.deepEqual(outputs.map((output) => output.kind), ['failed']);
  assert.match(outputs[0].message, /nie potwierdził profilu P1 \(dodatkowe narzędzia: Bash\)/);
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
  assert.equal(cancelled.at(-1).kind, 'interrupted');
  assert.match(cancelled.at(-1).message, /Stan tury jest nieznany/);
  await sleep(200);
  assert.equal(alive(grandchild), false, 'no process outlives the run');

  const crashed = await turn(workspace, 'crash');
  assert.equal(crashed.at(-1).kind, 'interrupted');
  assert.match(crashed.at(-1).message, /bez wyniku \(kod 1\)/);
  const early = await turn(workspace, 'early');
  assert.deepEqual(early.map((output) => output.kind), ['failed']);
  assert.match(early[0].message, /nie wystartował \(kod 2\)/);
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
      if (!['queued', 'running'].includes(current.status)) break;
      await sleep(100);
    }
    assert.equal(current.status, 'succeeded');
    assert.equal(current.usage.estimatedCostUsd, 0.0042);
    const stream = await (await fetch(new URL(`${RUNS_PATH}/${run.id}/events`, origin), { headers: { cookie } })).text();
    for (const body of [providers, JSON.stringify(current), stream]) assert.equal(body.includes(key), false);
    const { argv, hasKey } = (await observed()).at(-1);
    assert.equal(hasKey, true, 'the worker passed the key through to Claude Code');
    assert.equal(argv[argv.indexOf('--max-budget-usd') + 1], '0.25');
  } finally {
    await app.close();
  }
});
