import { execFile } from 'node:child_process';

/** Values from `reg query <key>`: lines of name, type and data. */
export function parseRegQuery(output: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s{2,}(\S+)\s+REG_(?:SZ|EXPAND_SZ)\s+(.*)$/);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

function expand(value: string, variables: Record<string, string | undefined>): string {
  return value.replace(/%([^%]+)%/g, (whole, name: string) => {
    const key = Object.keys(variables).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    return key ? variables[key] ?? whole : whole;
  });
}

/**
 * The environment a new Windows process would get now: AICC's own, with the machine and user variables
 * read again (a program installed or a `setx` after AICC started is then seen), PATH = machine;user.
 */
export function windowsEnvironment(base: NodeJS.ProcessEnv, machine: Record<string, string>, user: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const pathKey = (record: Record<string, unknown>) => Object.keys(record).find((key) => key.toLowerCase() === 'path');
  const variables = { ...base, ...machine, ...user };
  for (const [name, value] of Object.entries({ ...machine, ...user })) {
    const upper = name.toUpperCase();
    if (upper === 'PATH') continue;
    const previous = Object.keys(env).find((key) => key.toUpperCase() === upper);
    // Keep an explicit provider configuration passed when starting AICC, including a separate login.
    if (previous && env[previous] !== undefined && /^(AICC_|CODEX_HOME$|CLAUDE_CONFIG_DIR$|ANTHROPIC_API_KEY$)/.test(upper)) continue;
    if (previous) delete env[previous];
    env[name] = expand(value, variables);
  }
  const machinePath = pathKey(machine);
  const userPath = pathKey(user);
  if (machinePath || userPath) {
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
    env.Path = [machine[machinePath ?? ''], user[userPath ?? '']].filter(Boolean).map((part) => expand(part, { ...variables, ...env })).join(';');
  }
  return env;
}

function regQuery(key: string): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    execFile('reg', ['query', key], { timeout: 5000, windowsHide: true }, (error, stdout) => resolve(error ? {} : parseRegQuery(stdout)));
  });
}

/** On Windows the variables read again from the registry; elsewhere AICC's own (restart AICC to see changes). */
export async function freshEnvironment(): Promise<NodeJS.ProcessEnv> {
  if (process.platform !== 'win32') return process.env;
  const [machine, user] = await Promise.all([
    regQuery('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'),
    regQuery('HKCU\\Environment'),
  ]);
  return Object.keys(machine).length === 0 && Object.keys(user).length === 0 ? process.env : windowsEnvironment(process.env, machine, user);
}

/** The owner's own Windows variables (HKCU\Environment), or null where AICC cannot read them. */
export async function userVariables(): Promise<Record<string, string> | null> {
  return process.platform === 'win32' ? regQuery('HKCU\\Environment') : null;
}
