import { PROVIDERS_PATH } from '@aicc/contracts';
import type { ProviderStatus } from '@aicc/contracts';
import { checkClaude, checkCodex, checkOllama } from '@aicc/providers';
import type { FastifyInstance } from 'fastify';
import type { createLocalSession } from './local-session.js';

export function registerProviderRoutes(
  app: FastifyInstance,
  session: ReturnType<typeof createLocalSession>,
  providers: {
    ollamaHost: string;
    codexExecutable: (env: NodeJS.ProcessEnv) => string | null;
    claudeExecutable: (env: NodeJS.ProcessEnv) => string | null;
    claudeBudgetUsd: number;
    environment: () => Promise<NodeJS.ProcessEnv>;
  },
): void {
  const { ollamaHost, codexExecutable, claudeExecutable, claudeBudgetUsd } = providers;
  app.get(PROVIDERS_PATH, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    const env = await providers.environment();
    const demo: ProviderStatus = {
      id: 'demo',
      name: 'Provider testowy',
      demo: true,
      state: 'available',
      detail: 'Symuluje przebieg zadania bez modelu, narzędzi i połączeń sieciowych.',
      version: null,
      mode: null,
      profile: 'P0 · symulacja',
      models: [],
      checkedAt: new Date().toISOString(),
    };
    return reply.header('Cache-Control', 'no-store').send([demo, ...await Promise.all([
      checkOllama(ollamaHost),
      checkCodex(codexExecutable(env), undefined, env),
      checkClaude(claudeExecutable(env), claudeBudgetUsd, env),
    ])]);
  });
}
