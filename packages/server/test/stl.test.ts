import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../src/geometry/client.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

describe('STL 导入', () => {
  const client = new GeometryClient();
  afterAll(() => client.close());

  it('box.stl:kind=mesh,单位假定警告,bbox 正确', async () => {
    const s = await client.importModel(fx('box.stl'), 50e6);
    expect(s.kind).toBe('mesh');
    expect(s.unitsAssumed).toBe(true);
    expect(s.warnings.join()).toContain('mm');
    expect(s.warnings.join()).toContain('仿真');
    expect(s.bbox.max[2] - s.bbox.min[2]).toBeCloseTo(30, 0);
  });

  it('质量属性近似可用(体积 ≈6000)', async () => {
    const s = await client.importModel(fx('box.stl'), 50e6);
    const m = await client.massProperties(s.modelId);
    expect(m.volume).toBeCloseTo(6000, -2); // 网格近似,±50 容差
  });

  it('tessellate 产出 GLB', async () => {
    const s = await client.importModel(fx('box.stl'), 50e6);
    const r = await client.tessellate(s.modelId, path.join(os.tmpdir(), 'stl.glb'));
    expect(r.triangles).toBeGreaterThanOrEqual(12);
  });

  it('mesh 模型不支持面测量', async () => {
    const s = await client.importModel(fx('box.stl'), 50e6);
    await expect(client.measureDistance(s.modelId, 0, 1))
      .rejects.toMatchObject({ code: 'E_UNSUPPORTED_FORMAT' });
  });
});
