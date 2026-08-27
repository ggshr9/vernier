import type { FastifyInstance } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildMcpServer, type ToolDeps } from './tools.js';
import type { Principal } from '../app.js';

export function registerMcpEndpoint(app: FastifyInstance, deps: ToolDeps) {
  app.post('/mcp', async (req, reply) => {
    const principal = (req as { principal?: Principal }).principal;
    const server = buildMcpServer({ ...deps, principal });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.hijack();
    reply.raw.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  // 无状态模式不支持 GET/DELETE 会话
  app.get('/mcp', async (_req, reply) => reply.code(405).send());
  app.delete('/mcp', async (_req, reply) => reply.code(405).send());
}
