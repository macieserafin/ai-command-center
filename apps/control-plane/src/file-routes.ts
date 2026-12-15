import { realpath, stat } from 'node:fs/promises';
import { WORKSPACES_PATH } from '@aicc/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { createLocalSession } from './local-session.js';
import { OutsideProject, previewFile, projectChanges, projectFiles } from './project-files.js';
import { GitReadError } from './project-git.js';

const params = { type: 'object', required: ['id'], properties: { id: { type: 'string', maxLength: 64 } } } as const;

function fileError(error: Error, _request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof GitReadError) return reply.code(503).send({ error: error.message });
  return reply.send(error);
}

export function registerFileRoutes(
  app: FastifyInstance,
  session: ReturnType<typeof createLocalSession>,
  options: { workspaceDirectory: (id: string) => string | null },
): void {
  /** The project's canonical folder, or a reply already sent. */
  async function folder(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply): Promise<string | null> {
    if (session.accept(request, reply)) return null;
    const stored = options.workspaceDirectory(request.params.id);
    if (!stored) {
      await reply.code(404).send({ error: 'Nie znaleziono projektu.' });
      return null;
    }
    try {
      const directory = await realpath(stored);
      if ((await stat(directory)).isDirectory()) return directory;
    } catch {
      // reported below
    }
    await reply.code(409).send({ error: 'Katalog projektu nie istnieje.' });
    return null;
  }

  app.get<{ Params: { id: string } }>(`${WORKSPACES_PATH}/:id/files`, { schema: { params }, errorHandler: fileError }, async (request, reply) => {
    const directory = await folder(request, reply);
    if (directory === null) return reply;
    return reply.header('Cache-Control', 'no-store').send(await projectFiles(directory));
  });

  app.get<{ Params: { id: string }; Querystring: { path: string } }>(`${WORKSPACES_PATH}/:id/file`, {
    schema: { params, querystring: { type: 'object', required: ['path'], properties: { path: { type: 'string', minLength: 1, maxLength: 4096 } } } },
    errorHandler: fileError,
  }, async (request, reply) => {
    const directory = await folder(request, reply);
    if (directory === null) return reply;
    try {
      const result = await previewFile(directory, request.query.path);
      if (result === 'locked') return reply.code(403).send({ error: 'Ten plik może zawierać sekrety. AICC go nie otwiera.' });
      if (result === 'missing') return reply.code(404).send({ error: 'Nie ma takiego pliku w projekcie.' });
      return reply.header('Cache-Control', 'no-store').send(result);
    } catch (error) {
      if (error instanceof OutsideProject) return reply.code(403).send({ error: 'Ścieżka wychodzi poza katalog projektu.' });
      throw error;
    }
  });

  app.get<{ Params: { id: string } }>(`${WORKSPACES_PATH}/:id/changes`, { schema: { params }, errorHandler: fileError }, async (request, reply) => {
    const directory = await folder(request, reply);
    if (directory === null) return reply;
    return reply.header('Cache-Control', 'no-store').send(await projectChanges(directory));
  });
}
