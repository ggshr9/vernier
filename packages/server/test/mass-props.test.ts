import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../src/geometry/client.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

describe('massProperties', () => {
  const client = new GeometryClient();
  afterAll(() => client.close());

  it('box:体积 6000mm³,重心 (5,10,15),密度 2.7 → 16.2g', async () => {
    const s = await client.importModel(fx('box-10x20x30.step'), 50e6);
    const m = await client.massProperties(s.modelId, 2.7);
    expect(m.volume).toBeCloseTo(6000, 1);
    expect(m.centroid[0]).toBeCloseTo(5, 2);
    expect(m.centroid[1]).toBeCloseTo(10, 2);
    expect(m.centroid[2]).toBeCloseTo(15, 2);
    expect(m.mass).toBeCloseTo(16.2, 2);
    expect(m.warnings).toHaveLength(0);
  });

  it('不给密度则无 mass', async () => {
    const s = await client.importModel(fx('box-10x20x30.step'), 50e6);
    const m = await client.massProperties(s.modelId);
    expect(m.mass).toBeUndefined();
  });

  it('开壳:体积结果附警告', async () => {
    const s = await client.importModel(fx('open-shell.step'), 50e6);
    const m = await client.massProperties(s.modelId);
    expect(m.warnings.join()).toContain('不封闭');
  });
});
