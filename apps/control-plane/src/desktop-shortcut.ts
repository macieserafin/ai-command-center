import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const linuxShortcutName = 'AI Command Center.desktop';

export async function linuxDesktop(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const home = env.HOME || homedir();
  return new Promise((resolve) => {
    execFile('xdg-user-dir', ['DESKTOP'], { env, timeout: 2000 }, (error, stdout) => {
      const directory = stdout.replace(/\r?\n$/, '');
      resolve(!error && directory !== home && isAbsolute(directory) ? directory : join(home, 'Desktop'));
    });
  });
}

export async function writeLinuxShortcut(directory: string, node: string, launcher: string): Promise<string> {
  // The desktop file string escaping applies before Exec argument quoting.
  const quote = (arg: string) => `"${arg.replace(/["\\`$]/g, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')}"`;
  const shortcut = join(directory, linuxShortcutName);
  const entry = ['[Desktop Entry]', 'Type=Application', 'Name=AI Command Center', `Exec=${quote(node)} ${quote(launcher)}`, 'Terminal=false', ''].join('\n');
  await mkdir(directory, { recursive: true });
  await writeFile(shortcut, entry, { mode: 0o755, flag: 'wx' });
  return shortcut;
}

if (import.meta.main) {
  try {
    const shortcut = await writeLinuxShortcut(await linuxDesktop(), process.execPath, fileURLToPath(new URL('./app-launcher.js', import.meta.url)));
    console.log(`Utworzono skrót: ${shortcut}`);
  } catch (error) {
    console.error((error as NodeJS.ErrnoException).code === 'EEXIST' ? 'Skrót już istnieje.' : 'Nie udało się utworzyć skrótu na pulpicie.');
    process.exitCode = 1;
  }
}
