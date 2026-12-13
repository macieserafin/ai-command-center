import { CONVERSATIONS_PATH } from '@aicc/contracts';
import type { CreateConversation } from '@aicc/contracts';
import type { createConversationStore } from '@aicc/storage';
import type { FastifyInstance } from 'fastify';
import { checkMutationOrigin } from './local-session.js';
import type { createLocalSession } from './local-session.js';

const idPattern = /^[a-f0-9-]{36}$/i;
const title = { type: 'string', maxLength: 120 } as const;

export function registerConversationRoutes(
  app: FastifyInstance,
  store: ReturnType<typeof createConversationStore>,
  session: ReturnType<typeof createLocalSession>,
): void {
  app.get<{ Querystring: { workspaceId?: string } }>(CONVERSATIONS_PATH, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    const { workspaceId } = request.query;
    if (workspaceId !== undefined && !idPattern.test(workspaceId)) return reply.code(400).send({ error: 'Invalid workspace' });
    return reply.header('Cache-Control', 'no-store').send(store.list(workspaceId));
  });

  app.post<{ Body: CreateConversation }>(CONVERSATIONS_PATH, {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['workspaceId'],
        properties: { workspaceId: { type: 'string', pattern: idPattern.source }, title },
      },
    },
  }, async (request, reply) => {
    const blocked = checkMutationOrigin(request, reply) ?? session.accept(request, reply);
    if (blocked) return blocked;
    const conversation = store.create(request.body.workspaceId, request.body.title?.trim() ?? '', Date.now());
    if (!conversation) return reply.code(404).send({ error: 'Workspace not found' });
    return reply.header('Cache-Control', 'no-store').code(201).send(conversation);
  });

  app.get<{ Params: { conversationId: string } }>(`${CONVERSATIONS_PATH}/:conversationId`, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    const detail = idPattern.test(request.params.conversationId) ? store.get(request.params.conversationId) : null;
    if (!detail) return reply.code(404).send({ error: 'Chat not found' });
    return reply.header('Cache-Control', 'no-store').send(detail);
  });

  app.patch<{ Params: { conversationId: string }; Body: { title: string } }>(`${CONVERSATIONS_PATH}/:conversationId`, {
    schema: { body: { type: 'object', additionalProperties: false, required: ['title'], properties: { title: { ...title, minLength: 1 } } } },
  }, async (request, reply) => {
    const blocked = checkMutationOrigin(request, reply) ?? session.accept(request, reply);
    if (blocked) return blocked;
    const name = request.body.title.trim();
    if (!name) return reply.code(400).send({ error: 'A title is required' });
    const conversation = idPattern.test(request.params.conversationId) ? store.rename(request.params.conversationId, name) : null;
    if (!conversation) return reply.code(404).send({ error: 'Chat not found' });
    return reply.header('Cache-Control', 'no-store').send(conversation);
  });
}
