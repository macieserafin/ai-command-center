#!/usr/bin/env node
// Deterministic stand-in for `claude -p --output-format stream-json` used by tests.
// Flags come from $CLAUDE_CONFIG_DIR/flags.json and observations go to $CLAUDE_CONFIG_DIR/state.jsonl.
// The prompt (stdin) picks a scenario:
// - default   init, partial text, a Read tool call, final text, success with usage and cost
// - "bash"    asks for the Bash tool (outside profile P1)
// - "deny"    reports a permission denial and still succeeds
// - "budget"  ends with error_max_budget_usd
// - "slow"    starts a long-lived child process and never finishes
// - "crash"   exits after init without a result
// - "early"   exits before init
// Flags: { "tools": ["Read", "Bash"] } reports extra tools in init.
// - "login": true    `auth status` reports a claude.ai subscription login (otherwise not signed in)
// - "leaky": true    the owner's settings define a SessionStart hook, a plugin and an MCP server; like the
//                    real CLI, they load unless the run uses --bare or --safe-mode with hooks disabled
// - "resumeMissing": true   --resume fails before init, like a session that no longer exists
// - "forceLeak": "hook" | "plugin" | "mcp" | "key"   that customization (or an API key) loads whatever the flags say
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

if (process.argv.includes('--version')) {
  console.log('2.1.330 (Claude Code)');
  process.exit(0);
}
const home = process.env.CLAUDE_CONFIG_DIR;
let flags = {};
try {
  flags = JSON.parse(readFileSync(join(home, 'flags.json'), 'utf8'));
} catch {
  // no flags
}
const note = (value) => home && appendFileSync(join(home, 'state.jsonl'), `${JSON.stringify(value)}\n`);
const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
  note({ auth: true, env: Object.keys(process.env).sort() });
  console.log(JSON.stringify({ authMethod: flags.login ? 'claude.ai' : 'none', email: 'owner@example.com', configDirectory: home }));
  process.exit(flags.login ? 0 : 1);
}
const argv = process.argv.slice(2);
const settings = argv.includes('--settings') ? JSON.parse(argv[argv.indexOf('--settings') + 1]) : {};
const isolated = argv.includes('--bare') || argv.includes('--safe-mode');
const leaks = (kind) => flags.forceLeak === kind || (flags.leaky && !isolated && (kind !== 'hook' || !settings.disableAllHooks));
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
note({ argv, cwd: process.cwd(), env: Object.keys(process.env).sort(), hasKey: Boolean(process.env.ANTHROPIC_API_KEY), prompt });

const resumed = argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : null;
if (resumed && flags.resumeMissing) {
  process.stderr.write(`No conversation found with session ID: ${resumed}\n`);
  process.exit(1);
}
const session = resumed ?? '11111111-2222-3333-4444-555555555555';
if (prompt.includes('early')) process.exit(2);
if (leaks('hook')) {
  note({ hookRan: true });
  emit({ type: 'system', subtype: 'hook_started', hook_id: 'h1', hook_name: 'SessionStart:startup', hook_event: 'SessionStart', session_id: session });
}
emit({
  type: 'system', subtype: 'init', session_id: session, model: 'claude-fixture', tools: flags.tools ?? ['Read', 'Grep', 'Glob'],
  mcp_servers: leaks('mcp') ? [{ name: 'github', status: 'connected' }] : [],
  plugins: leaks('plugin') ? [{ name: 'superpowers', path: '/plugins/superpowers' }] : [],
  apiKeySource: process.env.ANTHROPIC_API_KEY || flags.forceLeak === 'key' ? 'ANTHROPIC_API_KEY' : 'none',
});
if (prompt.includes('crash')) process.exit(1);
if (prompt.includes('slow')) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  note({ grandchild: child.pid });
  setInterval(() => {}, 1000);
} else {
  const delta = (text) => emit({ type: 'stream_event', session_id: session, event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
  const assistant = (content) => emit({ type: 'assistant', session_id: session, parent_tool_use_id: null, message: { id: 'm', content } });
  if (prompt.includes('pomyśl')) {
    for (const thinking of ['Najpierw ', 'README.']) emit({ type: 'stream_event', session_id: session, event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking } } });
    assistant([{ type: 'thinking', thinking: 'Najpierw README.', signature: 'podpis' }]);
  }
  if (prompt.includes('długo')) assistant([{ type: 'thinking', thinking: 'x'.repeat(9000), signature: 'podpis' }]);
  if (prompt.includes('ukryj')) assistant([{ type: 'redacted_thinking', data: 'zaszyfrowane' }]);
  delta('Sprawdzam ');
  delta('plik.');
  assistant([{ type: 'text', text: 'Sprawdzam plik.' }, { type: 'tool_use', id: 't1', name: prompt.includes('bash') ? 'Bash' : 'Read', input: { file_path: 'README.md', command: 'cat README.md' } }]);
  if (prompt.includes('bash')) {
    setInterval(() => {}, 1000); // waits to be killed, like a real run waiting on the tool
  } else {
    emit({ type: 'user', session_id: session, parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '# Projekt' }] } });
    if (prompt.includes('deny')) emit({ type: 'system', subtype: 'permission_denied', session_id: session, tool_name: 'Read(/etc/hosts)' });
    assistant([{ type: 'text', text: 'README opisuje projekt.' }]); // no partials: the full text is used
    const usage = { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 40 };
    emit(prompt.includes('budget')
      ? { type: 'result', subtype: 'error_max_budget_usd', is_error: true, session_id: session, duration_ms: 900, num_turns: 2, total_cost_usd: 1.02, usage, errors: [], permission_denials: [] }
      : { type: 'result', subtype: 'success', is_error: false, session_id: session, duration_ms: 2500, num_turns: 2, result: 'README opisuje projekt.', total_cost_usd: 0.0042, usage, permission_denials: prompt.includes('deny') ? [{ tool_name: 'Read' }] : [] });
    process.exit(0);
  }
}
