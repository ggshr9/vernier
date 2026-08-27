import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { StudyManager } from '../sim/study-manager.js';
import type { CaliperConfig } from '../config.js';
import { CaliperError } from '../errors.js';
import { verifySubject } from '../auth/sign-url.js';

export function registerJobsRoute(app: FastifyInstance, studies: StudyManager, config: CaliperConfig) {
  app.get<{ Params: { id: string; file: string }; Querystring: { t?: string } }>(
    '/jobs/:id/:file', async (req, reply) => {
    if (config.jwtSecret && !verifySubject(config.jwtSecret, req.params.id, req.query.t)) {
      const e = new CaliperError('E_URL_EXPIRED', '链接无签名或已过期',
        '请重新调用 get_study_results 获取带签名的新链接');
      return reply.code(403).send(e.toJSON());
    }
    if (req.params.file !== 'result.json' && req.params.file !== 'overlay.json') {
      return reply.code(404).send({ code: 'E_STUDY_NOT_FOUND', message: '未知资源', suggestion: '' });
    }
    // 构路径之前先验证作业存在:未知/伪造 id(含 ../ 路径穿越)在此被拒,绝不落盘读取
    try {
      studies.get(req.params.id);
    } catch (e) {
      const err = e instanceof CaliperError
        ? e
        : new CaliperError('E_STUDY_NOT_FOUND', `作业 ${req.params.id} 不存在`, '请先 create_study');
      return reply.code(404).send(err.toJSON());
    }
    const file = path.join(studies.jobDir(req.params.id), req.params.file);
    if (!fs.existsSync(file)) {
      // 作业存在(id 是 create 时生成的 UUID,无穿越可能)但结果文件尚未生成
      const e = new CaliperError('E_STUDY_NOT_FOUND', `作业 ${req.params.id} 无结果`, '请确认作业已 done');
      return reply.code(404).send(e.toJSON());
    }
    reply.header('content-type', 'application/json');
    return reply.send(fs.createReadStream(file));
  });
}
