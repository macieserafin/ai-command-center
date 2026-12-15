import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { MODEL_CATALOG, TERMINAL_COMMANDS, TERMINAL_PATH, terminalCommandText } from '@aicc/contracts';
import type { TerminalCommand, TerminalCommandId, TerminalPlatform, TerminalRequest, TerminalResult } from '@aicc/contracts';
import type { FastifyInstance } from 'fastify';
import { checkMutationOrigin } from './local-session.js';
import type { createLocalSession } from './local-session.js';

export type OpenTerminal = (directory: string, command: string | null) => Promise<TerminalResult>;

export function registerTerminalRoutes(
  app: FastifyInstance,
  session: ReturnType<typeof createLocalSession>,
  options: { workspaceDirectory: (id: string) => string | null; openTerminal: OpenTerminal; aiccDirectory: string },
): void {
  const platform = (['win32', 'darwin'].includes(process.platform) ? process.platform : 'linux') as TerminalPlatform;
  app.post<{ Body: TerminalRequest }>(TERMINAL_PATH, {
    schema: {
      body: {
        type: 'object', additionalProperties: false,
        properties: {
          workspaceId: { type: 'string', pattern: '^[a-f0-9-]{36}$' },
          commandId: { type: 'string', enum: Object.keys(TERMINAL_COMMANDS) },
          model: { type: 'string', enum: MODEL_CATALOG.map((entry) => entry.model) },
          confirmed: { type: 'boolean' },
        },
      },
    },
  }, async (request, reply) => {
    const blocked = checkMutationOrigin(request, reply) ?? session.accept(request, reply);
    if (blocked) return blocked;
    const { workspaceId, commandId, model, confirmed } = request.body;
    let command: string | null = null;
    if (commandId) {
      const entry: TerminalCommand = TERMINAL_COMMANDS[commandId as TerminalCommandId];
      if (Boolean(entry.model) !== (model !== undefined)) return reply.code(400).send({ error: entry.model ? 'This command needs a catalogue model' : 'This command takes no model' });
      if (entry.confirm && confirmed !== true) return reply.code(400).send({ error: 'This command needs the owner\'s confirmation' });
      command = terminalCommandText(commandId as TerminalCommandId, platform, model, options.aiccDirectory, process.execPath);
      if (!command) return reply.code(400).send({ error: 'This command is not available on this system' });
    } else if (model !== undefined) {
      return reply.code(400).send({ error: 'A model needs a command' });
    }
    let directory = homedir();
    if (workspaceId) {
      const stored = options.workspaceDirectory(workspaceId);
      if (!stored) return reply.code(404).send({ error: 'Workspace not found' });
      try {
        directory = await realpath(stored);
        if (!(await stat(directory)).isDirectory()) throw new Error('not a directory');
      } catch {
        return reply.code(409).send({ error: 'The project folder is missing' });
      }
    }
    return reply.send(await options.openTerminal(directory, command));
  });
}
