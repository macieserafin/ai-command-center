import { MODEL_PATTERN, MODEL_SETTINGS_LIMITS, MODEL_SETTINGS_PATH } from '@aicc/contracts';
import type { ModelSettings } from '@aicc/contracts';
import type { createModelSettingsStore } from '@aicc/storage';
import type { FastifyInstance } from 'fastify';
import { checkMutationOrigin } from './local-session.js';
import type { createLocalSession } from './local-session.js';

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [{ type: 'null' }, schema] });

export function registerModelSettingsRoutes(
  app: FastifyInstance,
  store: ReturnType<typeof createModelSettingsStore>,
  session: ReturnType<typeof createLocalSession>,
): void {
  app.get(MODEL_SETTINGS_PATH, async (request, reply) => {
    const blocked = session.accept(request, reply);
    if (blocked) return blocked;
    return reply.header('Cache-Control', 'no-store').send(store.list());
  });

  app.put<{ Body: ModelSettings }>(MODEL_SETTINGS_PATH, {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['model', 'numCtx', 'temperature', 'keepAlive', 'system'],
        properties: {
          model: { type: 'string', pattern: MODEL_PATTERN },
          numCtx: nullable({ type: 'integer', minimum: MODEL_SETTINGS_LIMITS.numCtx.minimum, maximum: MODEL_SETTINGS_LIMITS.numCtx.maximum }),
          temperature: nullable({ type: 'number', minimum: MODEL_SETTINGS_LIMITS.temperature.minimum, maximum: MODEL_SETTINGS_LIMITS.temperature.maximum }),
          keepAlive: nullable({ type: 'string', pattern: MODEL_SETTINGS_LIMITS.keepAlive }),
          system: nullable({ type: 'string', minLength: 1, maxLength: MODEL_SETTINGS_LIMITS.systemLength }),
        },
      },
    },
  }, async (request, reply) => {
    const blocked = checkMutationOrigin(request, reply) ?? session.accept(request, reply);
    if (blocked) return blocked;
    store.put(request.body);
    return reply.send(store.get(request.body.model) ?? { ...request.body });
  });
}
