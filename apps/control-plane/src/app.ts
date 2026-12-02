import { CONTROL_PLANE_HEALTH, HEALTH_PATH } from '@aicc/contracts';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const localHost = /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i;

export function createApp() {
  const app = Fastify();

  app.addHook('onRequest', async (request, reply) => {
    if (!localHost.test(request.headers.host ?? '')) {
      return reply.code(403).send({ error: 'Local host required' });
    }
  });

  app.get(HEALTH_PATH, async (_request, reply) => {
    return reply.header('Cache-Control', 'no-store').send(CONTROL_PLANE_HEALTH);
  });

  app.register(fastifyStatic, { root: webRoot });
  return app;
}
