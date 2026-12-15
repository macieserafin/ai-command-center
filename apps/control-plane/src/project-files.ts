import { execFile } from 'node:child_process';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isLockedPath, PREVIEW_LIMIT_BYTES } from '@aicc/contracts';
import type { ChangedFile, ChangesState, ChangeStatus, FilePreview, FileTree } from '@aicc/contracts';
import { createTwoFilesPatch } from 'diff';

const FILE_LIMIT = 20_000;
const CHANGE_LIMIT = 1000;
const PATCH_LIMIT_BYTES = 2 * 1024 * 1024;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
/** Folders a walk outside Git skips: version control, dependencies and caches. */
const SKIPPED = new Set(['.git', '.hg', '.svn', 'node_modules', '.pnpm-store', '.venv', 'venv', '__pycache__', '.next', '.turbo', '.cache']);

export class OutsideProject extends Error {}

/** Git with an argument array in the project folder, a time limit and an output limit. Null when Git fails. */
function git(directory: string, args: string[]): Promise<string | null> {
  return new Promise((done) => {
    execFile('git', ['-c', 'core.quotePath=false', '-c', 'status.relativePaths=false', ...args], {
      cwd: directory, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8',
    }, (error, stdout) => done(error ? null : stdout));
  });
}

/** The project's path inside its repository (`sub/`), `''` at the top, or null outside Git. */
async function repositoryPrefix(directory: string): Promise<string | null> {
  const output = await git(directory, ['rev-parse', '--show-prefix']);
  return output === null ? null : output.trim();
}

const nul = (output: string) => output.split('\0').filter(Boolean);
const posix = (path: string) => path.split(sep).join('/');

async function walk(root: string): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  const pending = [''];
  while (pending.length > 0) {
    const folder = pending.shift() as string;
    let entries;
    try {
      entries = await readdir(join(root, folder), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIPPED.has(entry.name)) pending.push(path);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (files.length >= FILE_LIMIT) return { files, truncated: true };
        files.push(path);
      }
    }
  }
  return { files, truncated: false };
}

async function listPaths(directory: string): Promise<{ git: boolean; paths: string[]; truncated: boolean }> {
  const prefix = await repositoryPrefix(directory);
  if (prefix === null) {
    const { files, truncated } = await walk(directory);
    return { git: false, paths: files, truncated };
  }
  const output = await git(directory, ['ls-files', '-z', '-co', '--exclude-standard']);
  const paths = [...new Set(nul(output ?? ''))].sort();
  return { git: true, paths: paths.slice(0, FILE_LIMIT), truncated: paths.length > FILE_LIMIT };
}

export async function projectFiles(directory: string): Promise<FileTree> {
  const { git: inGit, paths, truncated } = await listPaths(directory);
  return { git: inGit, files: paths.map((path) => ({ path, locked: isLockedPath(path) })), truncated };
}

/** The canonical file for a path inside the project; OutsideProject when it, or what it links to, is not. */
async function canonical(directory: string, path: string): Promise<{ real: string; relativePath: string } | null> {
  const root = await realpath(directory);
  const target = resolve(root, path);
  const inside = (candidate: string) => {
    const rest = relative(root, candidate);
    return rest !== '' && !rest.startsWith('..') && !isAbsolute(rest);
  };
  if (isAbsolute(path) || !inside(target)) throw new OutsideProject();
  let real: string;
  try {
    real = await realpath(target);
  } catch {
    return null;
  }
  if (!inside(real)) throw new OutsideProject();
  return { real, relativePath: posix(relative(root, real)) };
}

async function readText(file: string, size: number): Promise<{ kind: FilePreview['kind']; content: string | null }> {
  if (size > PREVIEW_LIMIT_BYTES) return { kind: 'too-large', content: null };
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(size);
    await handle.read(buffer, 0, size, 0);
    if (buffer.subarray(0, 8000).includes(0)) return { kind: 'binary', content: null };
    return { kind: 'text', content: buffer.toString('utf8') };
  } finally {
    await handle.close();
  }
}

export type PreviewResult = FilePreview | 'locked' | 'missing';

/** A read-only preview of a listed, non-secret file whose canonical path stays in the project. */
export async function previewFile(directory: string, path: string): Promise<PreviewResult> {
  const normalised = path.replace(/\\/g, '/');
  const place = await canonical(directory, normalised);
  if (isLockedPath(normalised)) return 'locked';
  const { paths } = await listPaths(directory);
  if (!place || !paths.includes(normalised)) return 'missing';
  if (isLockedPath(place.relativePath)) return 'locked';
  const info = await stat(place.real);
  if (!info.isFile()) return 'missing';
  return { path: normalised, size: info.size, ...(await readText(place.real, info.size)) };
}

function statusOf(code: string): ChangeStatus {
  if (code.includes('D')) return 'deleted';
  if (code.includes('A')) return 'added';
  return 'modified';
}

/** Changed paths from `git status --porcelain=v2 -z`, relative to the project. */
function parseStatus(output: string, prefix: string): Map<string, ChangeStatus> {
  const changes = new Map<string, ChangeStatus>();
  const entries = output.split('\0');
  const strip = (path: string) => (path.startsWith(prefix) ? path.slice(prefix.length) : path);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const fields = entry.split(' ');
    if (entry.startsWith('1 ')) changes.set(strip(fields.slice(8).join(' ')), statusOf(fields[1]));
    else if (entry.startsWith('2 ')) {
      changes.set(strip(fields.slice(9).join(' ')), 'modified');
      index += 1;
    } else if (entry.startsWith('u ')) changes.set(strip(fields.slice(10).join(' ')), 'conflict');
    else if (entry.startsWith('? ')) changes.set(strip(entry.slice(2)), 'untracked');
  }
  return changes;
}

/** Per-file patches of `git diff`, keyed by the project-relative path. */
function splitPatches(output: string): Map<string, string> {
  const patches = new Map<string, string>();
  for (const part of output.split(/^(?=diff --git )/m)) {
    const path = part.match(/^\+\+\+ b\/(.+)$/m)?.[1] ?? part.match(/^--- a\/(.+)$/m)?.[1];
    if (path) patches.set(path, part);
  }
  return patches;
}

export async function projectChanges(directory: string): Promise<ChangesState> {
  const prefix = await repositoryPrefix(directory);
  if (prefix === null) return { git: false, files: [], truncated: false };
  const base = (await git(directory, ['rev-parse', '--verify', '-q', 'HEAD'])) === null ? EMPTY_TREE : 'HEAD';
  const diffArgs = ['diff', base, '--no-renames', '--no-color', '--no-ext-diff', '--relative', '--src-prefix=a/', '--dst-prefix=b/'];
  const [status, numstat, diff] = await Promise.all([
    git(directory, ['status', '--porcelain=v2', '-z', '--no-renames', '--untracked-files=all', '--', '.']),
    git(directory, [...diffArgs, '--numstat', '-z', '--', '.']),
    git(directory, [...diffArgs, '--', '.']),
  ]);
  const counts = new Map<string, [number | null, number | null]>();
  for (const entry of nul(numstat ?? '')) {
    const [added, removed, ...rest] = entry.split('\t');
    counts.set(rest.join('\t'), [added === '-' ? null : Number(added), removed === '-' ? null : Number(removed)]);
  }
  const patches = splitPatches(diff ?? '');
  let budget = PATCH_LIMIT_BYTES;
  let truncated = false;
  const files: ChangedFile[] = [];
  const changed = [...parseStatus(status ?? '', prefix)].sort(([a], [b]) => a.localeCompare(b));
  for (const [path, state] of changed.slice(0, CHANGE_LIMIT)) {
    const locked = isLockedPath(path);
    let [added, removed] = counts.get(path) ?? [null, null];
    let patch = locked ? null : patches.get(path) ?? null;
    if (state === 'untracked' && !locked) {
      try {
        const place = await canonical(directory, path);
        const info = place ? await stat(place.real) : null;
        const text = place && info?.isFile() ? await readText(place.real, info.size) : null;
        if (text?.content != null) {
          patch = createTwoFilesPatch('/dev/null', `b/${path}`, '', text.content, undefined, undefined, { context: 3 });
          const lines = text.content.split('\n');
          [added, removed] = [lines.length - (text.content.endsWith('\n') ? 1 : 0), 0];
        }
      } catch {
        patch = null; // a link out of the project: no content
      }
    }
    if (patch !== null && patch.length > budget) {
      patch = null;
      truncated = true;
    }
    if (patch !== null) budget -= patch.length;
    files.push({ path, status: state, added, removed, locked, patch });
  }
  return { git: true, files, truncated: truncated || changed.length > CHANGE_LIMIT };
}
