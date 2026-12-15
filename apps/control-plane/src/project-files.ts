import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isLockedPath, PREVIEW_LIMIT_BYTES } from '@aicc/contracts';
import type { ChangedFile, ChangesState, ChangeStatus, FilePreview, FileTree } from '@aicc/contracts';
import { createTwoFilesPatch } from 'diff';
import { withProjectGit } from './project-git.js';

const FILE_LIMIT = 20_000;
const CHANGE_LIMIT = 1000;
const PATCH_LIMIT_BYTES = 2 * 1024 * 1024;
/** Folders a walk outside Git skips: version control, dependencies and caches. */
const SKIPPED = new Set(['.git', '.hg', '.svn', 'node_modules', '.pnpm-store', '.venv', 'venv', '__pycache__', '.next', '.turbo', '.cache']);

export class OutsideProject extends Error {}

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
  const output = await withProjectGit(directory, (git) => git(['ls-files', '-z', '-co', '--exclude-standard', '--', '.']));
  if (output === null) {
    const { files, truncated } = await walk(directory);
    return { git: false, paths: files, truncated };
  }
  const paths = [...new Set(nul(output))].sort();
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
    return rest !== '' && rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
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

async function readText(file: string, expected: Stats): Promise<{ kind: FilePreview['kind']; content: string | null }> {
  if (expected.size > PREVIEW_LIMIT_BYTES) return { kind: 'too-large', content: null };
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) throw new OutsideProject();
    const buffer = Buffer.alloc(expected.size);
    const { bytesRead } = await handle.read(buffer, 0, expected.size, 0);
    if (buffer.subarray(0, Math.min(8000, bytesRead)).includes(0)) return { kind: 'binary', content: null };
    return { kind: 'text', content: buffer.toString('utf8', 0, bytesRead) };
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
  if (!paths.includes(place.relativePath)) return 'missing';
  const info = await stat(place.real);
  if (!info.isFile()) return 'missing';
  return { path: normalised, size: info.size, ...(await readText(place.real, info)) };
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

/** Git quotes control characters and terminates unquoted paths containing spaces with a tab. */
function patchPath(header: string): string {
  if (!header.startsWith('"')) return header.replace(/\t$/, '').slice(2);
  const escapes: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  return header.slice(3, -1).replace(/\\([0-7]{3}|.)/g, (_whole, escaped: string) => (
    escapes[escaped] ?? (escaped.length === 3 ? String.fromCharCode(parseInt(escaped, 8)) : escaped)
  ));
}

/** Per-file patches of `git diff`, keyed by the project-relative path. */
function splitPatches(output: string): Map<string, string> {
  const patches = new Map<string, string>();
  for (const part of output.split(/^(?=diff --git )/m)) {
    const header = part.split(/^@@ /m, 1)[0];
    const path = header.match(/^\+\+\+ ("?b\/.+)$/m)?.[1] ?? header.match(/^--- ("?a\/.+)$/m)?.[1];
    if (path) patches.set(patchPath(path), part);
  }
  return patches;
}

export async function projectChanges(directory: string): Promise<ChangesState> {
  const snapshot = await withProjectGit(directory, async (git, prefix, head) => {
    const base = head ?? (await git(['hash-object', '-t', 'tree', '--stdin'])).trim();
    const diffArgs = ['diff', base, '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--relative', '--src-prefix=a/', '--dst-prefix=b/'];
    const [status, numstat, diff] = await Promise.all([
      git(['status', '--porcelain=v2', '-z', '--no-renames', '--ignore-submodules=all', '--untracked-files=all', '--', '.']),
      git([...diffArgs, '--numstat', '-z', '--', '.']),
      git([...diffArgs, '--', '.']),
    ]);
    return { prefix, status, numstat, diff };
  });
  if (snapshot === null) return { git: false, files: [], truncated: false };
  const { prefix, status, numstat, diff } = snapshot;
  const counts = new Map<string, [number | null, number | null]>();
  for (const entry of nul(numstat)) {
    const [added, removed, ...rest] = entry.split('\t');
    counts.set(rest.join('\t'), [added === '-' ? null : Number(added), removed === '-' ? null : Number(removed)]);
  }
  const patches = splitPatches(diff);
  let budget = PATCH_LIMIT_BYTES;
  let truncated = false;
  const files: ChangedFile[] = [];
  const changed = [...parseStatus(status, prefix)].sort(([a], [b]) => a.localeCompare(b));
  for (const [path, state] of changed.slice(0, CHANGE_LIMIT)) {
    let place: Awaited<ReturnType<typeof canonical>> = null;
    let locked = isLockedPath(path);
    if (!locked && state !== 'deleted') {
      try {
        place = await canonical(directory, path);
        locked = place !== null && isLockedPath(place.relativePath);
      } catch (error) {
        if (!(error instanceof OutsideProject)) throw error;
        locked = true;
      }
    }
    let [added, removed] = locked ? [null, null] : counts.get(path) ?? [null, null];
    let patch = locked ? null : patches.get(path) ?? null;
    if (state === 'untracked' && !locked && place) {
      try {
        // Git records symlinks by their target name; never show target content as a change to the link.
        const info = await lstat(join(directory, path));
        const text = info.isFile() ? await readText(place.real, info) : null;
        if (text?.content != null) {
          if (text.content.length > 0) {
            patch = createTwoFilesPatch('/dev/null', `b/${path}`, '', text.content, undefined, undefined, { context: 3 });
          }
          [added, removed] = [text.content.split('\n').length - Number(text.content.endsWith('\n') || text.content.length === 0), 0];
        }
      } catch (error) {
        if (!(error instanceof OutsideProject) && !['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
    if (patch !== null) {
      const size = Buffer.byteLength(patch);
      if (size > budget) {
        patch = null;
        truncated = true;
      } else {
        budget -= size;
      }
    }
    files.push({ path, status: state, added, removed, locked, patch });
  }
  return { git: true, files, truncated: truncated || changed.length > CHANGE_LIMIT };
}
