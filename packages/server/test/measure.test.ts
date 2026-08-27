import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { GeometryClient } from '../src/geometry/client.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

describe('measureDistance', () => {
  const client = new GeometryClient();
  afterAll(() => client.close());

  it('box 两个 600mm² 对面的距离 = 10', async () => {
    const s = await client.importModel(fx('box-10x20x30.step'), 50e6);
    const r = await client.tessellate(s.modelId, path.join(os.tmpdir(), 'm.glb'));
    const pair = r.faces.filter((f) => Math.round(f.area) === 600);
    expect(pair).toHaveLength(2);
    const d = await client.measureDistance(s.modelId, pair[0].faceId, pair[1].faceId);
    expect(d).toBeCloseTo(10, 3);
  });

  it('faceId 越界 → E_FACE_NOT_FOUND', async () => {
    const s = await client.importModel(fx('box-10x20x30.step'), 50e6);
    await expect(client.measureDistance(s.modelId, 0, 999))
      .rejects.toMatchObject({ code: 'E_FACE_NOT_FOUND' });
  });
});
