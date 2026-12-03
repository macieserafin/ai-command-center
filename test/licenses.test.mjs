import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectNotices, evaluate, renderNotices } from '../scripts/licenses.mjs';

const entry = (name, version, path = '/missing') => ({ name, versions: [version], paths: [path] });

test('license gate allows the policy and rejects copyleft, unknown and unreviewed licenses', () => {
  const groups = {
    MIT: [entry('allowed', '1.0.0')],
    'GPL-3.0-only': [entry('copyleft', '2.0.0')],
    Unknown: [entry('transitive-without-license', '0.1.0')],
    'MPL-2.0': [entry('build-tool', '3.0.0')],
  };
  assert.deepEqual(evaluate(groups, 'runtime'), [
    'copyleft@2.0.0: GPL-3.0-only is not allowed for runtime dependencies',
    'transitive-without-license@0.1.0: Unknown is not allowed for runtime dependencies',
    'build-tool@3.0.0: MPL-2.0 is not allowed for runtime dependencies',
  ]);
  assert.equal(evaluate(groups, 'development').length, 2, 'MPL-2.0 is accepted only for tooling');

  const reviewed = { runtime: ['MIT'], development: [], exceptions: { 'copyleft@2.0.0': 'GPL-3.0-only' } };
  assert.deepEqual(evaluate({ 'GPL-3.0-only': [entry('copyleft', '2.0.0')] }, 'runtime', reviewed), []);
  assert.equal(evaluate({ 'GPL-3.0-only': [entry('copyleft', '2.0.1')] }, 'runtime', reviewed).length, 1,
    'an exception covers one exact version');
});

test('notices include vendor files and report packages without a license text', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'aicc-notices-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const vendored = join(root, 'vendored');
  const bare = join(root, 'bare');
  await mkdir(vendored);
  await mkdir(bare);
  await writeFile(join(vendored, 'LICENSE'), 'MIT License text');
  await writeFile(join(vendored, 'NOTICE.md'), 'Vendored component under a different license');
  await writeFile(join(bare, 'index.js'), '');

  const { notices, missing } = collectNotices({ MIT: [entry('vendored', '1.0.0', vendored), entry('bare', '1.0.0', bare)] });
  assert.deepEqual(missing, ['bare@1.0.0: no license or notice file']);
  const reviewed = collectNotices({ MIT: [entry('bare', '1.0.0', bare)] }, { 'bare@1.0.0': { source: 'reviewed', text: 'MIT text' } });
  assert.deepEqual(reviewed.missing, []);
  const text = renderNotices(notices);
  assert.match(text, /## vendored 1\.0\.0/);
  assert.match(text, /Vendored component under a different license/);
});
