import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../src/geometry/client.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

describe('checkInterference', () => {
  const client = new GeometryClient();
  afterAll(() => client.close());

  it('overlap 装配:仅 A×B 干涉,体积≈4000mm³', async () => {
    const s = await client.importModel(fx('overlap-assembly.step'), 50e6);
    const pairs = await client.checkInterference(s.modelId);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ partA: 0, partB: 1 });
    expect(pairs[0].volume).toBeCloseTo(4000, -1);
  });

  it('单零件:空数组', async () => {
    const s = await client.importModel(fx('box-10x20x30.step'), 50e6);
    expect(await client.checkInterference(s.modelId)).toEqual([]);
  });
});
