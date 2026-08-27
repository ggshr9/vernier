import type { FastifyInstance } from 'fastify';
import type { ModelRegistry, ModelRecord } from '../registry.js';
import type { CaliperConfig } from '../config.js';
import { CaliperError } from '../errors.js';
import { verifySubject } from '../auth/sign-url.js';
import { analyzeFeatures, type FeatureReport } from '../draft/semantics.js';

// rec.faces 在 registry.set 之后不再变(重新 import 会产生新 ModelRecord), analyzeFeatures 是纯函数
// 且是确定性的——同一 faces 数组重跑必得同一结果。以 ModelRecord 为 key 缓存, 避免每次 GET 重跑
// 特征分析(遍历全部面+聚类)。WeakMap: rec 从 registry 里被替换/删除后, 缓存条目随 GC 自然回收,
// 无需手动失效逻辑。
const featureReportCache = new WeakMap<ModelRecord, FeatureReport>();

function getFeatureReport(rec: ModelRecord): FeatureReport {
  const cached = featureReportCache.get(rec);
  if (cached) return cached;
  const report = analyzeFeatures(rec.faces);
  featureReportCache.set(rec, report);
  return report;
}

export function registerFeaturesRoute(app: FastifyInstance, registry: ModelRegistry, config: CaliperConfig) {
  app.get<{ Params: { modelId: string }; Querystring: { t?: string } }>(
    '/models/:modelId/features', async (req, reply) => {
    if (config.jwtSecret && !verifySubject(config.jwtSecret, req.params.modelId, req.query.t)) {
      const e = new CaliperError('E_URL_EXPIRED', '链接无签名或已过期',
        '请重新调用 show_in_panel 获取新链接');
      return reply.code(403).send(e.toJSON());
    }
    const rec = registry.get(req.params.modelId);
    if (!rec) {
      const e = new CaliperError('E_MODEL_NOT_FOUND',
        `模型 ${req.params.modelId} 不存在`, '请重新 import_model');
      return reply.code(404).send(e.toJSON());
    }
    return reply.send({ faces: rec.faces, features: getFeatureReport(rec) });
  });
}
