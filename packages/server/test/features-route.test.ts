import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { ModelRegistry } from '../src/registry.js';
import { GeometryClient } from '../src/geometry/client.js';
import { StudyManager } from '../src/sim/study-manager.js';

const fx = (f: string) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

describe('features route', () => {
  const geo = new GeometryClient();
  const registry = new ModelRegistry();
  const config = loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-feat-')) });
  const studies = new StudyManager({ geo, registry, config });
  const app = buildApp({ config, registry, geo, studies });
  afterAll(async () => {
    await app.close();
    await geo.close();
  });

  it('导入后 GET /models/:id/features → faces + features 结构', async () => {
    const summary = await geo.importModel(fx('flanged-shaft.step'), 50e6);
    const glbPath = path.join(config.dataDir, 'models', summary.modelId, 'mesh.glb');
    const tess = await geo.tessellate(summary.modelId, glbPath);
    registry.set(summary.modelId, {
      summary,
      faces: tess.faces,
      glbPath,
      meta: {
        modelId: summary.modelId,
        sourcePath: fx('flanged-shaft.step'),
        sourceFingerprint: { size: 1, mtimeMs: 1 },
        summary,
        faces: tess.faces,
      },
    });

    const res = await app.inject({ method: 'GET', url: `/models/${summary.modelId}/features` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.faces)).toBe(true);
    expect(body.faces[0]).toHaveProperty('faceId');
    expect(body.faces[0]).toHaveProperty('surface');
    expect(body.features.revolution).not.toBeNull();
    expect(body.features.holeGroups.length).toBeGreaterThan(0);
    expect(body.features.holeGroups[0].faceIds.length).toBeGreaterThan(0);
    expect(body.features.steps[0]).toHaveProperty('faceId');
  });

  it('同 modelId 两次 GET 结果一致(特征报告缓存不改变行为)', async () => {
    const summary = await geo.importModel(fx('flanged-shaft.step'), 50e6);
    const glbPath = path.join(config.dataDir, 'models', summary.modelId, 'mesh.glb');
    const tess = await geo.tessellate(summary.modelId, glbPath);
    registry.set(summary.modelId, {
      summary,
      faces: tess.faces,
      glbPath,
      meta: {
        modelId: summary.modelId,
        sourcePath: fx('flanged-shaft.step'),
        sourceFingerprint: { size: 1, mtimeMs: 1 },
        summary,
        faces: tess.faces,
      },
    });

    const res1 = await app.inject({ method: 'GET', url: `/models/${summary.modelId}/features` });
    const res2 = await app.inject({ method: 'GET', url: `/models/${summary.modelId}/features` });
    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);
    expect(res2.json()).toEqual(res1.json());
  });

  it('未知模型 → 404 E_MODEL_NOT_FOUND', async () => {
    const res = await app.inject({ method: 'GET', url: '/models/nope/features' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('E_MODEL_NOT_FOUND');
  });
});
