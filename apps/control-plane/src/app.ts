import { CONTROL_PLANE_HEALTH, HEALTH_PATH } from '@aicc/contracts';
import { createRunStore, createWorkspaceStore, openDatabase } from '@aicc/storage';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { fileURLToPath } from 'node:url';
import { getDatabaseFile } from './config.js';
import { startFakeRunner } from './fake-runner.js';
import { createLocalSession } from './local-session.js';
import { registerRunRoutes } from './run-routes.js';
import { registerWorkspaceRoutes } from './workspace-routes.js';

const webRoot = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const localHost = /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i;

export function createApp(databaseFile = getDatabaseFile()) {
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  const database = openDatabase(databaseFile);
  app.addHook('onClose', async () => database.close());

  app.addHook('onRequest', async (request, reply) => {
    if (!localHost.test(request.headers.host ?? '')) {
      return reply.code(403).send({ error: 'Local host required' });
    }
  });

  app.get(HEALTH_PATH, async (_request, reply) => {
    return reply.header('Cache-Control', 'no-store').send(CONTROL_PLANE_HEALTH);
  });

  const session = createLocalSession();
  const runs = createRunStore(database);
  registerWorkspaceRoutes(app, createWorkspaceStore(database), session);
  registerRunRoutes(app, runs, session);
  startFakeRunner(app, runs);

  app.register(fastifyStatic, { root: webRoot });
  return app;
}
