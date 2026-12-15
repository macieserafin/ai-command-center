import { fitRating, MODEL_CATALOG, MODEL_PATTERN, MODELS_PATH, PULL_EVENTS_PATH, PULL_PATH, UNCENSORED_PATH } from '@aicc/contracts';
import type { Hardware, UncensoredState } from '@aicc/contracts';
import { checkOllama, deleteOllamaModel } from '@aicc/providers';
import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { checkMutationOrigin } from './local-session.js';
import type { createLocalSession } from './local-session.js';
import { createModelPull } from './model-pull.js';

const GB = 1024 ** 3;
/** Open download event streams at most, like the run event streams. */
const maximumStreams = 16;

export function registerUncensoredRoutes(
  app: FastifyInstance,
  session: ReturnType<typeof createLocalSession>,
  options: { ollamaHost: string; hardware: () => Promise<Hardware> },
): void {
  app.get(UNCENSORED_PATH, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    const [hardware, ollama] = await Promise.all([options.hardware(), checkOllama(options.ollamaHost)]);
    const installed = new Map(ollama.models.map((model) => [model.name, model]));
    const state: UncensoredState = {
      hardware,
      ollama: ollama.state,
      models: MODEL_CATALOG.map((entry) => {
        const local = installed.get(entry.model);
        const sizeBytes = local?.sizeBytes ?? Math.round(entry.sizeGb * GB);
        return { ...entry, installed: local !== undefined, sizeBytes, fit: fitRating(sizeBytes / GB, hardware) };
      }),
      others: ollama.models.filter((model) => !MODEL_CATALOG.some((entry) => entry.model === model.name)),
    };
    return reply.header('Cache-Control', 'no-store').send(state);
  });

  const pull = createModelPull(options.ollamaHost);
  const guard = (request: Parameters<typeof session.accept>[0], reply: Parameters<typeof session.accept>[1]) =>
    checkMutationOrigin(request, reply) ?? session.accept(request, reply);
  const modelBody = {
    body: { type: 'object', additionalProperties: false, required: ['model'], properties: { model: { type: 'string', pattern: MODEL_PATTERN } } },
  };

  app.get(PULL_PATH, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    return reply.header('Cache-Control', 'no-store').send(JSON.stringify(pull.get()));
  });

  app.post<{ Body: { model: string } }>(PULL_PATH, { schema: modelBody }, async (request, reply) => {
    const blocked = guard(request, reply);
    if (blocked) return blocked;
    if (!MODEL_CATALOG.some((entry) => entry.model === request.body.model)) return reply.code(400).send({ error: 'Only catalogue models can be pulled' });
    if (!pull.start(request.body.model)) return reply.code(409).send({ error: 'Another model is downloading' });
    return reply.code(202).send(pull.get());
  });

  app.delete(PULL_PATH, async (request, reply) => {
    const blocked = guard(request, reply);
    if (blocked) return blocked;
    if (!pull.stop()) return reply.code(409).send({ error: 'Nothing is downloading' });
    return reply.code(202).send(pull.get());
  });

  const streams = new Set<PassThrough>();
  app.get(PULL_EVENTS_PATH, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    if (streams.size >= maximumStreams) return reply.code(503).send({ error: 'Too many open event streams' });
    const stream = new PassThrough();
    const send = (state: unknown) => {
      if (!stream.destroyed) stream.write(`data: ${JSON.stringify(state)}\n\n`);
    };
    const running = (state: { state: string } | null) => state?.state === 'pulling';
    send(pull.get());
    if (!running(pull.get())) {
      stream.end();
    } else {
      streams.add(stream);
      const stop = pull.listen((state) => {
        send(state);
        if (!running(state)) stream.end();
      });
      const keepalive = setInterval(() => { if (!stream.destroyed) stream.write(': keepalive\n\n'); }, 15_000);
      keepalive.unref();
      stream.once('close', () => { stop(); clearInterval(keepalive); streams.delete(stream); });
      reply.raw.once('close', () => stream.destroy());
    }
    return reply.type('text/event-stream; charset=utf-8').header('Cache-Control', 'no-store').send(stream);
  });

  app.addHook('preClose', async () => {
    pull.stop();
    for (const stream of streams) stream.destroy();
  });

  app.delete<{ Body: { model: string } }>(MODELS_PATH, { schema: modelBody }, async (request, reply) => {
    const blocked = guard(request, reply);
    if (blocked) return blocked;
    if (pull.get()?.state === 'pulling' && pull.get()?.model === request.body.model) return reply.code(409).send({ error: 'The model is downloading' });
    try {
      if (!await deleteOllamaModel(options.ollamaHost, request.body.model)) return reply.code(404).send({ error: 'Model not found' });
    } catch {
      return reply.code(502).send({ error: 'Ollama did not delete the model' });
    }
    return reply.send({ deleted: request.body.model });
  });
}
