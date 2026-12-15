import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SETUP_PATH } from '@aicc/contracts';
import type { SetupCheck, SetupState, TerminalPlatform } from '@aicc/contracts';
import { checkOllama, findExecutable } from '@aicc/providers';
import type { FastifyInstance } from 'fastify';
import { linuxDesktop, linuxShortcutName } from './desktop-shortcut.js';
import type { createLocalSession } from './local-session.js';

const ok = (detail: string | null = null): SetupCheck => ({ state: 'ok', detail });
const missing = (detail: string | null = null): SetupCheck => ({ state: 'missing', detail });
const unknown = (detail: string | null = null): SetupCheck => ({ state: 'unknown', detail });

function found(resolve: () => string | null): SetupCheck {
  try {
    const path = resolve();
    return path ? ok(path) : missing();
  } catch (error) {
    return missing(error instanceof Error ? error.message : null);
  }
}

export function registerSetupRoutes(
  app: FastifyInstance,
  session: ReturnType<typeof createLocalSession>,
  options: {
    platform: TerminalPlatform;
    aiccDirectory: string;
    ollamaHost: string;
    environment: () => Promise<NodeJS.ProcessEnv>;
    codexExecutable: (env: NodeJS.ProcessEnv) => string | null;
    claudeExecutable: (env: NodeJS.ProcessEnv) => string | null;
    userVariables: () => Promise<Record<string, string> | null>;
  },
): void {
  app.get(SETUP_PATH, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    const [env, variables, ollama] = await Promise.all([options.environment(), options.userVariables(), checkOllama(options.ollamaHost)]);
    const ollamaEnv: SetupCheck = variables === null
      ? unknown('AICC nie odczyta zmiennych na tym systemie.')
      : variables.OLLAMA_FLASH_ATTENTION === '1' && variables.OLLAMA_KV_CACHE_TYPE === 'q8_0'
        ? ok('OLLAMA_FLASH_ATTENTION=1, OLLAMA_KV_CACHE_TYPE=q8_0')
        : missing(`OLLAMA_FLASH_ATTENTION=${variables.OLLAMA_FLASH_ATTENTION ?? '—'}, OLLAMA_KV_CACHE_TYPE=${variables.OLLAMA_KV_CACHE_TYPE ?? '—'}`);
    const desktop = options.platform === 'win32' ? [join(homedir(), 'Desktop'), join(homedir(), 'OneDrive', 'Desktop'), join(homedir(), 'OneDrive', 'Pulpit')] : [];
    const shortcut = options.platform === 'win32' ? desktop.some((folder) => existsSync(join(folder, 'AI Command Center.lnk')))
      : options.platform === 'linux' ? existsSync(join(await linuxDesktop(env), linuxShortcutName)) : null;
    const state: SetupState = {
      platform: options.platform,
      aiccDirectory: options.aiccDirectory,
      node: process.execPath,
      checks: {
        'ollama-installed': found(() => findExecutable(null, 'ollama', options.platform === 'win32'
          ? (env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama.exe')] : [])
          : ['/usr/local/bin/ollama', '/Applications/Ollama.app/Contents/Resources/ollama'], env)),
        'ollama-running': ollama.state === 'available' ? ok(ollama.version ? `Ollama ${ollama.version}` : null) : missing(ollama.detail),
        'ollama-env': ollamaEnv,
        'codex-found': found(() => options.codexExecutable(env)),
        'claude-found': found(() => options.claudeExecutable(env)),
        'desktop-shortcut': shortcut === null ? unknown() : shortcut ? ok() : missing(),
      },
    };
    return reply.header('Cache-Control', 'no-store').send(state);
  });
}
