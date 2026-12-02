import { SESSION_PATH, WORKSPACES_PATH } from '@aicc/contracts';
import type { RegisterWorkspace } from '@aicc/contracts';
import type { createWorkspaceStore } from '@aicc/storage';
import type { FastifyInstance } from 'fastify';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, parse } from 'node:path';
import { checkMutationOrigin } from './local-session.js';
import type { createLocalSession } from './local-session.js';

function isLocalAbsolute(path: string): boolean {
  return isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));
}

async function canonicalWorkspace(input: string): Promise<string | null> {
  if (!isLocalAbsolute(input)) return null;
  try {
    const path = await realpath(input);
    if (!isLocalAbsolute(path) || path === parse(path).root || !(await stat(path)).isDirectory()) return null;
    return path;
  } catch {
    return null;
  }
}

export function registerWorkspaceRoutes(
  app: FastifyInstance,
  store: ReturnType<typeof createWorkspaceStore>,
  session: ReturnType<typeof createLocalSession>,
): void {

  app.post(SESSION_PATH, async (request, reply) => {
    const blocked = checkMutationOrigin(request, reply);
    if (blocked) return blocked;
    session.setCookie(reply);
    return reply.header('Cache-Control', 'no-store').code(204).send();
  });

  app.get(WORKSPACES_PATH, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    return reply.header('Cache-Control', 'no-store').send(store.list());
  });

  app.post<{ Body: RegisterWorkspace }>(WORKSPACES_PATH, {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'directory'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 100 },
          directory: { type: 'string', minLength: 1, maxLength: 4096 },
        },
      },
    },
  }, async (request, reply) => {
    const blocked = checkMutationOrigin(request, reply) ?? session.accept(request, reply);
    if (blocked) return blocked;
    const name = request.body.name.trim();
    const directory = name && await canonicalWorkspace(request.body.directory);
    if (!directory) return reply.code(400).send({ error: 'A name and an existing local directory are required' });
    const workspace = store.add(name, directory);
    if (!workspace) return reply.code(409).send({ error: 'This directory is already registered' });
    return reply.header('Cache-Control', 'no-store').code(201).send(workspace);
  });
}
