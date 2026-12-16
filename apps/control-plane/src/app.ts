import { registerFileRoutes } from './file-routes.js';
import { registerModelSettingsRoutes } from './model-settings-routes.js';
import type { TerminalPlatform } from '@aicc/contracts';
import { freshEnvironment, userVariables } from './environment.js';
import { registerSetupRoutes } from './setup-routes.js';
import { openTerminal } from './terminal.js';
import { registerTerminalRoutes } from './terminal-routes.js';
import type { OpenTerminal } from './terminal-routes.js';
import type { Hardware } from '@aicc/contracts';
import { cachedHardware } from './hardware.js';
import { registerUncensoredRoutes } from './uncensored-routes.js';
import { CONTROL_PLANE_HEALTH, HEALTH_PATH, SETTINGS_PATH } from '@aicc/contracts';
import type { AppSettings } from '@aicc/contracts';
import { createConversationStore, createRunStore, createWorkspaceStore, openDatabase, createModelSettingsStore } from '@aicc/storage';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { fileURLToPath } from 'node:url';
import { getClaudeBudgetUsd, getClaudeTimeoutMs, getCodexTimeoutMs, getDatabaseFile, getOllamaTimeoutMs, getParallelLimits } from './config.js';
import { ollamaHost as resolveOllamaHost, resolveClaudeExecutable, resolveCodexExecutable } from '@aicc/providers';
import { registerConversationRoutes } from './conversation-routes.js';
import { registerProviderRoutes } from './provider-routes.js';
import { startRunner } from './runner.js';
import { createLocalSession } from './local-session.js';
import { registerRunRoutes } from './run-routes.js';
import { registerWorkspaceRoutes } from './workspace-routes.js';

const webRoot = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const localHost = /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i;

export interface AppOptions {
  ollamaHost?: string;
  ollamaTimeoutMs?: number;
  /** Codex executable; omitted means discovery on every check and run. null means not installed. */
  codexExecutable?: string | null;
  codexTimeoutMs?: number;
  /** Claude Code executable; omitted means discovery. null means not installed. */
  claudeExecutable?: string | null;
  claudeTimeoutMs?: number;
  claudeBudgetUsd?: number;
  /** Runs at the same time per agent; omitted means the environment or the defaults. */
  parallel?: Partial<Record<'demo' | 'ollama' | 'codex' | 'claude', number>>;
  /** GPU and memory probe; omitted means nvidia-smi and the system, once. */
  hardware?: () => Promise<Hardware>;
  /** Opens a terminal; omitted means the system's terminal. */
  openTerminal?: OpenTerminal;
  /** The environment for terminals and setup checks; omitted means the current one (re-read on Windows). */
  environment?: () => Promise<NodeJS.ProcessEnv>;
}

/** The AICC checkout this server runs from: apps/control-plane/dist → the repository root. */
const aiccDirectory = fileURLToPath(new URL('../../../', import.meta.url)).replace(/[\\/]$/, '');

export function createApp(databaseFile = getDatabaseFile(), options: AppOptions = {}) {
  const ollamaHost = resolveOllamaHost(options.ollamaHost);
  const codexExecutable = options.codexExecutable !== undefined
    ? () => options.codexExecutable ?? null
    : resolveCodexExecutable;
  codexExecutable(); // fail fast on an invalid AICC_CODEX_PATH
  const claudeExecutable = options.claudeExecutable !== undefined
    ? () => options.claudeExecutable ?? null
    : resolveClaudeExecutable;
  claudeExecutable();
  const claudeBudgetUsd = options.claudeBudgetUsd ?? getClaudeBudgetUsd();
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  const database = openDatabase(databaseFile);
  app.addHook('onClose', async () => database.close());

  app.addHook('onRequest', async (request, reply) => {
    if (!localHost.test(request.headers.host ?? '')) {
      return reply.code(403).send({ error: 'Local host required' });
    }
  });

  app.get(HEALTH_PATH, async (_request, reply) => {
    return reply.header('Cache-Control', 'no-store').send(CONTROL_PLANE_HEALTH);
  });

  const session = createLocalSession();
  const runs = createRunStore(database);
  const environment = options.environment ?? freshEnvironment;
  const workspaces = createWorkspaceStore(database);
  registerWorkspaceRoutes(app, workspaces, session);
  registerTerminalRoutes(app, session, {
    workspaceDirectory: (id) => workspaces.list().find((workspace) => workspace.id === id)?.directory ?? null,
    openTerminal: options.openTerminal ?? (async (directory, command) => openTerminal(directory, command, await environment())),
    aiccDirectory,
  });
  registerFileRoutes(app, session, { workspaceDirectory: (id) => workspaces.list().find((workspace) => workspace.id === id)?.directory ?? null });
  registerSetupRoutes(app, session, {
    platform: (['win32', 'darwin'].includes(process.platform) ? process.platform : 'linux') as TerminalPlatform,
    aiccDirectory,
    ollamaHost,
    environment,
    codexExecutable,
    claudeExecutable,
    userVariables: options.environment ? async () => null : userVariables,
  });
  registerRunRoutes(app, runs, session);
  registerConversationRoutes(app, createConversationStore(database), session);
  registerProviderRoutes(app, session, { ollamaHost, codexExecutable, claudeExecutable, claudeBudgetUsd, environment });
  registerUncensoredRoutes(app, session, { ollamaHost, hardware: options.hardware ?? cachedHardware() });
  const maximumRunMs = {
    demo: 15_000,
    ollama: options.ollamaTimeoutMs ?? getOllamaTimeoutMs(),
    codex: options.codexTimeoutMs ?? getCodexTimeoutMs(),
    claude: options.claudeTimeoutMs ?? getClaudeTimeoutMs(),
  };
  const parallel = { ...getParallelLimits(), ...options.parallel };
  const modelSettings = createModelSettingsStore(database);
  registerModelSettingsRoutes(app, modelSettings, session);
  startRunner(app, runs, { ollamaHost, codexExecutable, claudeExecutable, claudeBudgetUsd, maximumRunMs, parallel, environment, modelSettings: (model) => modelSettings.get(model) });

  app.get(SETTINGS_PATH, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    const env = await environment();
    const found = (resolve: () => string | null) => {
      try {
        return resolve();
      } catch {
        return null;
      }
    };
    const settings: AppSettings = {
      databaseFile, ollamaHost, codexPath: found(() => codexExecutable(env)), claudePath: found(() => claudeExecutable(env)),
      claudeAuth: process.env.AICC_CLAUDE_AUTH || null, claudeBudgetUsd,
      timeoutsMs: { ollama: maximumRunMs.ollama, codex: maximumRunMs.codex, claude: maximumRunMs.claude },
      parallel: { ollama: parallel.ollama, codex: parallel.codex, claude: parallel.claude },
    };
    return reply.header('Cache-Control', 'no-store').send(settings);
  });

  app.register(fastifyStatic, { root: webRoot });
  return app;
}
