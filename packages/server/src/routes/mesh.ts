import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { ModelRegistry } from '../registry.js';
import type { CaliperConfig } from '../config.js';
import { CaliperError } from '../errors.js';
import { verifySubject } from '../auth/sign-url.js';

export function registerMeshRoute(app: FastifyInstance, registry: ModelRegistry, config: CaliperConfig) {
  app.get<{ Params: { modelId: string }; Querystring: { t?: string } }>(
    '/models/:modelId/mesh.glb', async (req, reply) => {
    if (config.jwtSecret && !verifySubject(config.jwtSecret, req.params.modelId, req.query.t)) {
      const e = new CaliperError('E_URL_EXPIRED', '链接无签名或已过期',
        '请重新调用 import_model / show_in_panel 获取带签名的新链接');
      return reply.code(403).send(e.toJSON());
    }
    const rec = registry.get(req.params.modelId);
    if (!rec) {
      const e = new CaliperError('E_MODEL_NOT_FOUND',
        `模型 ${req.params.modelId} 不存在`, '请重新 import_model');
      return reply.code(404).send(e.toJSON());
    }
    reply.header('content-type', 'model/gltf-binary');
    return reply.send(fs.createReadStream(rec.glbPath));
  });
}
