import { isFinishedRun, MAXIMUM_PROMPT_LENGTH, MODEL_PATTERN, PROVIDER_IDS, RUNS_PATH } from '@aicc/contracts';
import type { StartRun } from '@aicc/contracts';
import type { createRunStore } from '@aicc/storage';
import type { FastifyInstance } from 'fastify';
import { PassThrough } from 'node:stream';
import { checkMutationOrigin } from './local-session.js';
import type { createLocalSession } from './local-session.js';

const idPattern = /^[a-f0-9-]{36}$/i;
const maximumStreams = 32;

export function registerRunRoutes(
  app: FastifyInstance,
  store: ReturnType<typeof createRunStore>,
  session: ReturnType<typeof createLocalSession>,
): void {
  const streams = new Set<PassThrough>();

  app.get<{ Querystring: { workspaceId?: string } }>(RUNS_PATH, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    const { workspaceId } = request.query;
    if (!workspaceId || !idPattern.test(workspaceId)) return reply.code(400).send({ error: 'Workspace required' });
    return reply.header('Cache-Control', 'no-store').send(store.list(workspaceId));
  });

  app.post<{ Body: StartRun }>(RUNS_PATH, {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['workspaceId', 'prompt'],
        properties: {
          workspaceId: { type: 'string', pattern: idPattern.source },
          conversationId: { type: 'string', pattern: idPattern.source },
          prompt: { type: 'string', minLength: 1, maxLength: MAXIMUM_PROMPT_LENGTH },
          provider: { type: 'string', enum: [...PROVIDER_IDS] },
          model: { type: 'string', pattern: MODEL_PATTERN },
        },
      },
    },
  }, async (request, reply) => {
    const blocked = checkMutationOrigin(request, reply) ?? session.accept(request, reply);
    if (blocked) return blocked;
    const key = request.headers['idempotency-key'];
    const prompt = request.body.prompt.trim();
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(key) || !prompt) {
      return reply.code(400).send({ error: 'A task and an idempotency key are required' });
    }
    const provider = request.body.provider ?? 'demo';
    const model = provider === 'demo' ? undefined : request.body.model;
    if (provider === 'ollama' && !model) return reply.code(400).send({ error: 'A model is required for this provider' });
    const { workspaceId, conversationId } = request.body;
    const result = store.enqueue({ workspaceId, conversationId, prompt, provider, model }, key, Date.now());
    if (result.outcome === 'conflict') return reply.code(409).send({ error: 'Idempotency key already used' });
    if (result.outcome === 'missing-workspace') return reply.code(404).send({ error: 'Workspace not found' });
    if (result.outcome === 'missing-conversation') return reply.code(404).send({ error: 'Chat not found in this workspace' });
    return reply.header('Cache-Control', 'no-store').code(result.outcome === 'created' ? 202 : 200).send(result.run);
  });

  app.get<{ Params: { runId: string } }>(`${RUNS_PATH}/:runId`, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    const run = idPattern.test(request.params.runId) ? store.get(request.params.runId) : null;
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    return reply.header('Cache-Control', 'no-store').send(run);
  });

  app.post<{ Params: { runId: string } }>(`${RUNS_PATH}/:runId/cancel`, async (request, reply) => {
    const blocked = checkMutationOrigin(request, reply) ?? session.accept(request, reply);
    if (blocked) return blocked;
    if (!idPattern.test(request.params.runId)) return reply.code(404).send({ error: 'Run not found' });
    const result = store.cancel(request.params.runId, Date.now());
    if (result.outcome === 'missing') return reply.code(404).send({ error: 'Run not found' });
    if (result.outcome === 'finished') return reply.code(409).send({ error: 'Run already finished', run: result.run });
    return reply.header('Cache-Control', 'no-store').code(202).send(result.run);
  });

  app.get<{ Params: { runId: string } }>(`${RUNS_PATH}/:runId/events`, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    const { runId } = request.params;
    const run = store.get(runId);
    if (!run) return reply.code(404).send({ error: 'Run not found' });

    const header = request.headers['last-event-id'];
    let cursor = 0;
    if (header !== undefined) {
      cursor = Number(header);
      if (typeof header !== 'string' || !/^[1-9]\d*$/.test(header) || !Number.isSafeInteger(cursor) || !store.hasCursor(runId, cursor)) {
        return reply.code(409).send({ error: 'Unknown event cursor' });
      }
    }
    if (isFinishedRun(run.status) && store.events(runId, cursor).length === 0) {
      return reply.header('Cache-Control', 'no-store').code(204).send();
    }
    if (streams.size >= maximumStreams) return reply.code(503).send({ error: 'Too many open event streams' });

    const stream = new PassThrough();
    let backpressure = false;
    let lastActivity = Date.now();
    streams.add(stream);

    function pump(): void {
      if (backpressure || stream.destroyed || stream.writableEnded) return;
      try {
        const latest = store.get(runId);
        const events = store.events(runId, cursor);
        for (const event of events) {
          cursor = event.id;
          lastActivity = Date.now();
          backpressure = !stream.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
          if (backpressure) return;
        }
        if (events.length < 100 && latest && isFinishedRun(latest.status)) stream.end();
        else if (Date.now() - lastActivity >= 15000) {
          lastActivity = Date.now();
          backpressure = !stream.write(': keepalive\n\n');
        }
      } catch {
        stream.destroy();
      }
    }

    const timer = setInterval(pump, 200);
    timer.unref();
    stream.on('drain', () => { backpressure = false; pump(); });
    stream.once('close', () => { clearInterval(timer); streams.delete(stream); });
    reply.raw.once('close', () => stream.destroy());
    queueMicrotask(pump);
    return reply.type('text/event-stream; charset=utf-8').header('Cache-Control', 'no-store').send(stream);
  });

  app.addHook('preClose', async () => {
    for (const stream of streams) stream.destroy();
  });
}
