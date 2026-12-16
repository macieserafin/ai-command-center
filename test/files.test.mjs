import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/control-plane/dist/app.js';
import { withProjectGit } from '../apps/control-plane/dist/project-git.js';
import { isLockedPath, SESSION_PATH, workspaceChangesPath, workspaceFilePath, workspaceFilesPath, WORKSPACES_PATH } from '../packages/contracts/dist/index.js';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=AICC test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe' });

async function open(context, prepare) {
  const root = await mkdtemp(join(tmpdir(), 'aicc-files-'));
  const project = join(root, 'projekt');
  await mkdir(project);
  await prepare(project, root);
  const app = createApp(join(root, 'aicc.sqlite'), { ollamaHost: 'http://127.0.0.1:9', codexExecutable: null, claudeExecutable: null });
  context.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const cookie = (await fetch(new URL(SESSION_PATH, origin), { method: 'POST', headers: { origin } })).headers.get('set-cookie').split(';')[0];
  const call = async (path, init = {}) => {
    const response = await fetch(new URL(path, origin), { ...init, headers: { origin, cookie, 'content-type': 'application/json', ...init.headers } });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const workspace = (await call(WORKSPACES_PATH, { method: 'POST', body: JSON.stringify({ name: 'P', directory: project }) })).body;
  const preview = (path) => call(`${workspaceFilePath(workspace.id)}?path=${encodeURIComponent(path)}`);
  return { call, workspace, preview, project, root };
}

async function repository(project) {
  git(project, 'init', '-q');
  await writeFile(join(project, '.gitignore'), 'ignored/\n*.log\n');
  await writeFile(join(project, 'README.md'), 'pierwsza\ndruga\ntrzecia\n');
  await mkdir(join(project, 'src'));
  await writeFile(join(project, 'src', 'app.ts'), 'export const a = 1;\n');
  await writeFile(join(project, 'stary.txt'), 'do usunięcia\n');
  await writeFile(join(project, '.env'), 'TOKEN=tajne\n');
  await writeFile(join(project, 'dane.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
  await writeFile(join(project, 'duzy.txt'), 'x'.repeat(1024 * 1024 + 1));
  git(project, 'add', '-A');
  git(project, 'commit', '-q', '-m', 'start');
  await mkdir(join(project, 'ignored'));
  await writeFile(join(project, 'ignored', 'ukryty.txt'), 'nie pokazywać\n');
  await writeFile(join(project, 'debug.log'), 'log\n');
}

test('secrets are recognised by name wherever they sit', () => {
  for (const path of ['.env', '.env.local', 'config/.env.production', '.git/config', 'certs/server.pem', 'a.key', '.ssh/id_rsa', 'id_rsa.pub', 'id_ed25519', 'id_ed25519_sk', '.ssh/id_ecdsa', 'ID_DSA', 'cert.p12', 'cert.pfx', 'aws/credentials', 'my-secret.json', 'Secrets.yaml', 'CREDENTIALS.md']) {
    assert.equal(isLockedPath(path), true, path);
  }
  for (const path of ['README.md', 'src/environment.ts', 'keyboard.ts', 'docs/env.md', 'monkey.txt']) {
    assert.equal(isLockedPath(path), false, path);
  }
});

test('the file tree lists what Git tracks or would track, with secrets locked', { timeout: 30000 }, async (context) => {
  const { call, workspace, project } = await open(context, repository);
  await writeFile(join(project, 'nowy.txt'), 'nowy plik\n');
  const tree = (await call(workspaceFilesPath(workspace.id))).body;
  assert.equal(tree.git, true);
  const paths = tree.files.map((file) => file.path);
  for (const expected of ['.gitignore', 'README.md', 'src/app.ts', '.env', 'nowy.txt']) assert.ok(paths.includes(expected), expected);
  assert.ok(!paths.includes('ignored/ukryty.txt') && !paths.includes('debug.log'), 'ignored files stay out');
  assert.equal(tree.files.find((file) => file.path === '.env').locked, true);
  assert.equal(tree.files.find((file) => file.path === 'README.md').locked, false);
});

test('a preview shows text up to 1 MB and never a secret, an ignored file or a path outside', { timeout: 30000 }, async (context) => {
  const { preview, root } = await open(context, repository);
  const readme = await preview('README.md');
  assert.equal(readme.status, 200);
  assert.deepEqual({ kind: readme.body.kind, content: readme.body.content }, { kind: 'text', content: 'pierwsza\ndruga\ntrzecia\n' });
  assert.equal((await preview('src/app.ts')).body.content, 'export const a = 1;\n');
  for (const [file, kind] of [['dane.bin', 'binary'], ['duzy.txt', 'too-large']]) {
    const { status, body } = await preview(file);
    assert.equal(status, 200, file);
    assert.equal(body.kind, kind, file);
    assert.equal(body.content, null, file);
  }
  const secret = await preview('.env');
  assert.equal(secret.status, 403);
  assert.ok(!JSON.stringify(secret.body).includes('tajne'));
  assert.equal((await preview('ignored/ukryty.txt')).status, 404);
  assert.equal((await preview('../aicc.sqlite')).status, 403);
  assert.equal((await preview(join(root, 'aicc.sqlite'))).status, 403);
  assert.equal((await preview('brak.txt')).status, 404);
});

test('a preview follows only links to listed, non-secret files in this project', { timeout: 30000 }, async (context) => {
  const { preview, project, root } = await open(context, repository);
  await writeFile(join(root, 'poza.txt'), 'poza projektem\n');
  try {
    await symlink(join(root, 'poza.txt'), join(project, 'link.txt'), 'file');
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    return context.skip('Windows runner does not have the symlink privilege');
  }
  const outside = await preview('link.txt');
  assert.equal(outside.status, 403);
  assert.ok(!JSON.stringify(outside.body).includes('poza projektem'));
  await symlink('README.md', join(project, 'allowed.txt'), 'file');
  await symlink('.env', join(project, 'hidden.txt'), 'file');
  await symlink('ignored/ukryty.txt', join(project, 'ignored.txt'), 'file');
  assert.equal((await preview('allowed.txt')).body.content, 'pierwsza\ndruga\ntrzecia\n');
  assert.equal((await preview('hidden.txt')).status, 403);
  const ignored = await preview('ignored.txt');
  assert.equal(ignored.status, 404);
  assert.ok(!JSON.stringify(ignored.body).includes('nie pokazywać'));
});

test('changes against HEAD include paths with spaces and omit all details of secrets', { timeout: 30000 }, async (context) => {
  const { call, workspace, project } = await open(context, repository);
  const spaced = 'ważne notatki.md';
  await writeFile(join(project, spaced), 'przed\n');
  git(project, 'add', '--', spaced);
  git(project, 'commit', '-qm', 'spaced path');
  await writeFile(join(project, spaced), 'po\n');
  await writeFile(join(project, 'README.md'), 'pierwsza\nDRUGA\ntrzecia\nczwarta\n');
  await unlink(join(project, 'stary.txt'));
  await writeFile(join(project, 'nowy.txt'), 'a\nb\n');
  await writeFile(join(project, '.env'), 'TOKEN=inne-tajne\n');
  const changes = (await call(workspaceChangesPath(workspace.id))).body;
  assert.equal(changes.git, true);
  const by = Object.fromEntries(changes.files.map((file) => [file.path, file]));
  assert.deepEqual([by['README.md'].status, by['README.md'].added, by['README.md'].removed], ['modified', 2, 1]);
  assert.match(by['README.md'].patch, /^-druga$/m);
  assert.match(by['README.md'].patch, /^\+DRUGA$/m);
  assert.match(by[spaced].patch, /^\+po$/m);
  assert.match(by[spaced].patch, /^-przed$/m);
  assert.deepEqual([by['stary.txt'].status, by['stary.txt'].added, by['stary.txt'].removed], ['deleted', 0, 1]);
  assert.deepEqual([by['nowy.txt'].status, by['nowy.txt'].added, by['nowy.txt'].removed], ['untracked', 2, 0]);
  assert.match(by['nowy.txt'].patch, /^\+b$/m);
  assert.equal(by['.env'].locked, true);
  assert.deepEqual([by['.env'].patch, by['.env'].added, by['.env'].removed], [null, null, null]);
  assert.ok(!JSON.stringify(changes).includes('tajne'), 'no secret text in the changes');
  assert.equal(Object.keys(by).length, 5);
});

test('a new link to a secret has neither a patch nor counts', { timeout: 30000 }, async (context) => {
  const { call, workspace, project } = await open(context, repository);
  try {
    await symlink('.env', join(project, 'link.txt'), 'file');
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    context.skip('Windows runner does not have the symlink privilege');
    return;
  }
  const { status, body } = await call(workspaceChangesPath(workspace.id));
  assert.equal(status, 200);
  assert.deepEqual(body.files.find((file) => file.path === 'link.txt'), {
    path: 'link.txt', status: 'untracked', locked: true, added: null, removed: null, patch: null,
  });
  assert.ok(!JSON.stringify(body).includes('TOKEN=tajne'));
});

test('a Git error is reported to the client instead of showing an empty diff', { timeout: 30000 }, async (context) => {
  const { call, workspace, project } = await open(context, repository);
  await writeFile(join(project, '.git', 'index'), 'invalid index');
  for (const path of [workspaceChangesPath(workspace.id), workspaceFilesPath(workspace.id)]) {
    const response = await call(path);
    assert.equal(response.status, 503);
    assert.match(response.body.error, /odczytać danych Git/);
  }
});

test('the Git reader ignores project settings for subprocesses and does not lock or rewrite the index', { timeout: 30000 }, async (context) => {
  const { call, workspace, project, root } = await open(context, repository);
  const gitDir = join(project, '.git');
  const index = join(gitDir, 'index');
  const originalIndex = await readFile(index);
  const originalMtime = (await stat(index)).mtimeMs;
  git(project, 'config', 'core.fsmonitor', 'aicc-test-unavailable-monitor');
  git(project, 'config', 'diff.fixture.textconv', 'aicc-test-unavailable-textconv');
  git(project, 'config', 'filter.fixture.clean', 'aicc-test-unavailable-filter');
  git(project, 'config', 'core.worktree', root);
  await writeFile(join(project, '.gitattributes'), 'README.md diff=fixture filter=fixture\n');
  await writeFile(join(project, 'README.md'), 'zmiana\n');
  await writeFile(join(gitDir, 'index.lock'), 'another process owns this lock');
  await writeFile(join(gitDir, 'info', 'exclude'), 'privately-ignored.txt\n');
  await writeFile(join(project, 'privately-ignored.txt'), 'ignored\n');

  await withProjectGit(project, async (gitRead) => {
    assert.match(await gitRead(['config', 'core.fsmonitor']), /^false/);
    await assert.rejects(() => gitRead(['config', '--get-regexp', '^(diff|filter)\\.fixture\\.']), { code: 1 });
  });
  const changes = await call(workspaceChangesPath(workspace.id));
  assert.equal(changes.status, 200, JSON.stringify(changes.body));
  assert.match(changes.body.files.find((file) => file.path === 'README.md').patch, /^\+zmiana$/m);
  assert.ok(!changes.body.files.some((file) => file.path === 'privately-ignored.txt'));
  assert.deepEqual(await readFile(index), originalIndex);
  assert.equal((await stat(index)).mtimeMs, originalMtime);
  assert.equal(await readFile(join(gitDir, 'index.lock'), 'utf8'), 'another process owns this lock');
});

test('a repository without a first commit still shows its new files', { timeout: 30000 }, async (context) => {
  const { call, workspace } = await open(context, async (project) => {
    git(project, 'init', '-q');
    await writeFile(join(project, 'a.txt'), 'jeden\n');
    await writeFile(join(project, 'b.txt'), 'dwa\n');
    git(project, 'add', '--', 'b.txt');
  });
  const changes = (await call(workspaceChangesPath(workspace.id))).body;
  assert.deepEqual(changes.files.map((file) => [file.path, file.status, file.added]), [['a.txt', 'untracked', 1], ['b.txt', 'added', 1]]);
});

test('outside Git the tree walks the folder without dependencies and changes say it is not a repository', { timeout: 30000 }, async (context) => {
  const { call, workspace, preview } = await open(context, async (project) => {
    await writeFile(join(project, 'notatki.md'), '# Notatki\n');
    await mkdir(join(project, 'node_modules', 'pakiet'), { recursive: true });
    await writeFile(join(project, 'node_modules', 'pakiet', 'index.js'), '');
    await mkdir(join(project, 'docs'));
    await writeFile(join(project, 'docs', 'plan.md'), 'plan\n');
  });
  const tree = (await call(workspaceFilesPath(workspace.id))).body;
  assert.equal(tree.git, false);
  assert.deepEqual(tree.files.map((file) => file.path).sort(), ['docs/plan.md', 'notatki.md']);
  assert.equal((await preview('docs/plan.md')).body.content, 'plan\n');
  assert.equal((await preview('node_modules/pakiet/index.js')).status, 404);
  assert.deepEqual((await call(workspaceChangesPath(workspace.id))).body, { git: false, files: [], truncated: false });
});

test('file routes need the session and a known project', { timeout: 30000 }, async (context) => {
  const { call, workspace } = await open(context, async () => {});
  assert.equal((await call(workspaceFilesPath('00000000-0000-4000-8000-000000000000'))).status, 404);
  assert.equal((await call(workspaceFilesPath(workspace.id), { headers: { cookie: '' } })).status, 401);
});
