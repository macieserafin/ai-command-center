import { PROVIDERS_PATH } from '@aicc/contracts';
import type { ProviderStatus } from '@aicc/contracts';
import { checkOllama } from '@aicc/providers';
import type { FastifyInstance } from 'fastify';
import type { createLocalSession } from './local-session.js';

export function registerProviderRoutes(
  app: FastifyInstance,
  session: ReturnType<typeof createLocalSession>,
  ollamaHost: string,
): void {
  app.get(PROVIDERS_PATH, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    const demo: ProviderStatus = {
      id: 'demo',
      name: 'Provider testowy',
      demo: true,
      state: 'available',
      detail: 'Symuluje przebieg zadania bez modelu, narzędzi i połączeń sieciowych.',
      version: null,
      models: [],
      checkedAt: new Date().toISOString(),
    };
    return reply.header('Cache-Control', 'no-store').send([demo, await checkOllama(ollamaHost)]);
  });
}
