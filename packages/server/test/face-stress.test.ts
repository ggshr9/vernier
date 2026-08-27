// per-face 应力聚合:三个既有半成品(face-matcher/frd-parser/materials.yield)的拼装。
// 单测用手造数据锁聚合逻辑;e2e 用悬臂梁 study 锁物理方向(固定端 margin < 自由端)。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeFaceStress } from '../src/sim/face-stress.js';

describe('sim/face-stress: 聚合逻辑(手造数据)', () => {
  // 手造:两个面,面0 匹配节点 {1,2},面1 匹配节点 {3};
  // 节点应力 vM:1→100, 2→200, 3→50;yield=530
  // 造最小 glb/inp/frd 成本高——聚合核心抽成可注入的内部函数测试:
  // computeFaceStress 内部拆出 aggregate(matched, stresses, yield) 导出供测。
  it('aggregate:max/mean/margin 正确;无节点面 → null 三连', async () => {
    const { aggregateFaceStress } = await import('../src/sim/face-stress.js');
    const matched = new Map<number, number[]>([[0, [1, 2]], [1, [3]], [2, []]]);
    const vm = new Map<number, number>([[1, 100], [2, 200], [3, 50]]);
    const rows = aggregateFaceStress(matched, vm, 530);
    const r0 = rows.find((r) => r.faceId === 0)!;
    expect(r0).toMatchObject({ nodeCount: 2, maxVM: 200, meanVM: 150 });
    expect(r0.margin).toBeCloseTo(530 / 200, 9);
    expect(rows.find((r) => r.faceId === 2)).toMatchObject(
      { nodeCount: 0, maxVM: null, meanVM: null, margin: null });
  });
});

// e2e:复用悬臂梁(与 cantilever-benchmark.test.ts 同款 study 流程)。
// solver 缺失时跳过(与 sim 既有测试同款纪律)。
import { GeometryClient } from '../src/geometry/client.js';
import { ModelRegistry } from '../src/registry.js';
import { loadConfig } from '../src/config.js';
import { StudyManager } from '../src/sim/study-manager.js';
import { solversAvailable } from '../src/sim/solver-locator.js';
import { getMaterial } from '../src/materials/index.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

describe.skipIf(!solversAvailable(loadConfig().dataDir))('sim/face-stress: 悬臂梁方向性 e2e', () => {
  const config = loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-facestress-')) });
  const geo = new GeometryClient();
  const registry = new ModelRegistry();
  const mgr = new StudyManager({ geo, registry, config });
  afterAll(() => geo.close());

  it('固定端面 margin < 自由端面 margin(应力集中在根部)', async () => {
    // ...搬运 cantilever-benchmark 的 study 搭建与执行,得到 studyId/jobDir/rec...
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

    const material = getMaterial('Q235');
    const rows = computeFaceStress({
      jobDir: mgr.jobDir(rec.id), glbPath: glb, faces: t.faces, yieldMPa: material.yield,
    });
    const fixedRow = rows.find((r) => r.faceId === fixed.faceId)!;
    const freeRow = rows.find((r) => r.faceId === loaded.faceId)!;
    expect(fixedRow.margin).not.toBeNull();
    expect(freeRow.margin).not.toBeNull();
    expect(fixedRow.margin!).toBeLessThan(freeRow.margin!);
    // eslint-disable-next-line no-console
    console.log('[face-stress e2e] fixed margin =', fixedRow.margin, 'free margin =', freeRow.margin);
  }, 240_000);
});
