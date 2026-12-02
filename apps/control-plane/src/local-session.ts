import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

const cookieName = 'aicc_session';

export function checkMutationOrigin(request: FastifyRequest, reply: FastifyReply): void | FastifyReply {
  if (request.headers.origin !== `http://${request.headers.host}`) {
    return reply.code(403).send({ error: 'Same-origin request required' });
  }
}

export function createLocalSession() {
  const token = randomBytes(32).toString('base64url');

  return {
    setCookie(reply: FastifyReply): void {
      reply.header('Set-Cookie', `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/api/v1`);
    },

    accept(request: FastifyRequest, reply: FastifyReply): void | FastifyReply {
      const cookies = request.headers.cookie?.split(';') ?? [];
      const value = cookies.map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(`${cookieName}=`));
      const candidate = Buffer.from(value?.slice(cookieName.length + 1) ?? '');
      if (candidate.length !== token.length || !timingSafeEqual(candidate, Buffer.from(token))) {
        return reply.code(401).send({ error: 'Local session required' });
      }
    },
  };
}
