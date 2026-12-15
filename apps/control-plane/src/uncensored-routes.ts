import { fitRating, MODEL_CATALOG, UNCENSORED_PATH } from '@aicc/contracts';
import type { Hardware, UncensoredState } from '@aicc/contracts';
import { checkOllama } from '@aicc/providers';
import type { FastifyInstance } from 'fastify';
import type { createLocalSession } from './local-session.js';

const GB = 1024 ** 3;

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
}
