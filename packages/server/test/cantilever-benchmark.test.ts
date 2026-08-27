import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../src/geometry/client.js';
import { ModelRegistry } from '../src/registry.js';
import { loadConfig } from '../src/config.js';
import { StudyManager } from '../src/sim/study-manager.js';
import { solversAvailable } from '../src/sim/solver-locator.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

// 欧拉-伯努利悬臂梁: L=100, b=10, h=4, E=200000(Q235), F=10N
// δ=FL³/3EI=0.3125mm; σ=FLc/I=37.5MPa
const DELTA_ANALYTIC = 0.3125;
const SIGMA_ANALYTIC = 37.5;

describe.skipIf(!solversAvailable(loadConfig().dataDir))('悬臂梁基准(验收门槛)', () => {
  const config = loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-cant-')) });
  const geo = new GeometryClient();
  const registry = new ModelRegistry();
  const mgr = new StudyManager({ geo, registry, config });
  afterAll(() => geo.close());

  it('最大位移 ±10% 解析解;最大应力落在 [1,2]×解析弯曲应力', async () => {
    const s = await geo.importModel(fx('cantilever-100x10x4.step'), 50e6);
    const glb = path.join(config.dataDir, 'models', s.modelId, 'mesh.glb');
    const t = await geo.tessellate(s.modelId, glb);
    registry.set(s.modelId, {
      summary: s, faces: t.faces, glbPath: glb,
      meta: { modelId: s.modelId, sourcePath: '', sourceFingerprint: { size: 0, mtimeMs: 0 }, summary: s, faces: t.faces } as any,
    });
    // 两个 10×4=40mm² 端面: x=0 固定, x=100 加载
    const ends = t.faces.filter((f) => Math.round(f.area) === 40);
    expect(ends).toHaveLength(2);
    const fixed = ends.find((f) => f.center[0] < 1)!;
    const loaded = ends.find((f) => f.center[0] > 99)!;
    const rec = mgr.create({
      model_id: s.modelId, material: 'Q235',
      fixed_face_ids: [fixed.faceId],
      loads: [{ face_ids: [loaded.faceId], force: [0, 0, -10] }],
      mesh_size: 2,     // h=4 上至少 2 层二阶单元
    });
    mgr.run(rec.id);
    let cur = mgr.get(rec.id);
    for (let i = 0; i < 600 && cur.status !== 'done' && cur.status !== 'failed'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      cur = mgr.get(rec.id);
    }
    expect(cur.status, JSON.stringify(cur.error)).toBe('done');
    const { maxDisplacement, maxVonMises } = cur.result!;
    // 位移: 欧拉-伯努利 ±10%(剪切变形与固支约束效应在 L/h=25 下 <2%)
    expect(maxDisplacement).toBeGreaterThan(DELTA_ANALYTIC * 0.9);
    expect(maxDisplacement).toBeLessThan(DELTA_ANALYTIC * 1.1);
    // 应力: 固支端角点存在应力奇异, max von Mises 系统性高于梁理论 —— 断言区间 [1,2]×σ_bend
    expect(maxVonMises).toBeGreaterThan(SIGMA_ANALYTIC * 1.0);
    expect(maxVonMises).toBeLessThan(SIGMA_ANALYTIC * 2.0);
  }, 600_000);
});
