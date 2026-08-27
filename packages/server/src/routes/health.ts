import type { FastifyInstance } from 'fastify';

export function registerHealthRoute(app: FastifyInstance) {
  app.get('/health', async () => ({ status: 'ok', service: 'caliper', version: '0.1.0' }));
}
