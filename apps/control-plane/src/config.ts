import { homedir, platform } from 'node:os';
import { isAbsolute, join } from 'node:path';

export function getDatabaseFile(): string {
  const configured = process.env.AICC_DATA_DIR;
  if (configured !== undefined) {
    if (!isAbsolute(configured)) throw new Error('AICC_DATA_DIR must be an absolute path');
    return join(configured, 'aicc.sqlite');
  }

  const home = homedir();
  let base: string;
  switch (platform()) {
    case 'win32':
      base = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
      break;
    case 'darwin':
      base = join(home, 'Library', 'Application Support');
      break;
    default:
      base = process.env.XDG_DATA_HOME || join(home, '.local', 'share');
      break;
  }
  return join(base, 'aicc', 'aicc.sqlite');
}
