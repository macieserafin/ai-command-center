import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { findExecutable } from '@aicc/providers';

export class GitReadError extends Error {
  constructor(readonly code?: number | string | null, cause?: Error) {
    super('Nie udało się odczytać danych Git projektu.', { cause });
  }
}

async function repositoryRoot(directory: string): Promise<string | null> {
  try {
    await lstat(join(directory, '.git'));
    return directory;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new GitReadError();
  }
  const parent = dirname(directory);
  return parent === directory ? null : repositoryRoot(parent);
}

type Git = (args: string[]) => Promise<string>;

function reader(executable: string, directory: string, env: NodeJS.ProcessEnv): Git {
  return (args) => new Promise((resolve, reject) => {
    const child = execFile(executable, ['-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], {
      cwd: directory, env, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8',
    }, (error, stdout) => error ? reject(new GitReadError(error.code, error)) : resolve(stdout));
    child.stdin?.end();
  });
}

const line = (output: string) => output.replace(/\r?\n$/, '');

/** Use the original repository only to locate its metadata. Commands that read the worktree run with trusted config. */
export async function withProjectGit<T>(directory: string, read: (git: Git, prefix: string, head: string | null) => Promise<T>): Promise<T | null> {
  const worktree = await repositoryRoot(directory);
  if (worktree === null) return null;
  const executable = findExecutable(null, 'git', []);
  if (!executable || !isAbsolute(executable)) throw new GitReadError();
  const temporary = await mkdtemp(join(tmpdir(), 'aicc-git-'));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(temporary, 'global-config'), GIT_ATTR_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
    });
    // Keep the worktree rooted at the marker AICC found even if local config names a different one.
    const discover = reader(executable, directory, { ...env, GIT_WORK_TREE: worktree });
    const locate = async (option: string) => line(await discover(['rev-parse', '--path-format=absolute', option]));
    const [gitDirectory, common, format, head] = await Promise.all([
      locate('--absolute-git-dir'), locate('--git-common-dir'), locate('--show-object-format'),
      discover(['rev-parse', '--verify', '-q', 'HEAD']).then(line).catch((error: GitReadError) => {
        if (error.code === 1) return null; // Unborn branch.
        throw error;
      }),
    ]);
    if (head !== null && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) throw new GitReadError();
    const subdirectory = relative(worktree, directory).split(sep).join('/');
    await reader(executable, temporary, env)(['init', '--bare', '--quiet', '--template=', `--object-format=${format}`, temporary]);
    await mkdir(join(temporary, 'info'), { recursive: true });
    await Promise.all([
      head && writeFile(join(temporary, 'HEAD'), `${head}\n`),
      copyFile(join(common, 'info', 'exclude'), join(temporary, 'info', 'exclude')).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      }),
      ...((await readdir(gitDirectory)).filter((name) => /^sharedindex\.[0-9a-f]{40,64}$/.test(name)).map((name) => (
        copyFile(join(gitDirectory, name), join(temporary, name))
      ))),
    ]);
    const git = reader(executable, directory, {
      ...env, GIT_DIR: temporary, GIT_WORK_TREE: worktree, GIT_INDEX_FILE: join(gitDirectory, 'index'),
      GIT_OBJECT_DIRECTORY: join(common, 'objects'), GIT_NO_REPLACE_OBJECTS: '1',
    });
    return await read(git, subdirectory ? `${subdirectory}/` : '', head);
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
}
