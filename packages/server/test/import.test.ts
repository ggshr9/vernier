import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../src/geometry/client.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

describe('importModel (STEP)', () => {
  const client = new GeometryClient();
  afterAll(() => client.close());

  it('box:1 零件,bbox 10×20×30,无警告', async () => {
    const s = await client.importModel(fx('box-10x20x30.step'), 50 * 1024 * 1024);
    expect(s.kind).toBe('brep');
    expect(s.parts).toHaveLength(1);
    expect(s.units).toBe('mm');
    expect(s.unitsAssumed).toBe(false);
    expect(s.bbox.max[0] - s.bbox.min[0]).toBeCloseTo(10, 0);
    expect(s.bbox.max[1] - s.bbox.min[1]).toBeCloseTo(20, 0);
    expect(s.bbox.max[2] - s.bbox.min[2]).toBeCloseTo(30, 0);
    expect(s.warnings).toHaveLength(0);
  });

  it('装配:3 零件', async () => {
    const s = await client.importModel(fx('overlap-assembly.step'), 50 * 1024 * 1024);
    expect(s.parts).toHaveLength(3);
  });

  it('开壳:附不封闭警告', async () => {
    const s = await client.importModel(fx('open-shell.step'), 50 * 1024 * 1024);
    expect(s.warnings.join()).toContain('不封闭');
  });

  it('损坏文件 → E_PARSE_FAILED', async () => {
    await expect(client.importModel(fx('corrupt.step'), 50 * 1024 * 1024))
      .rejects.toMatchObject({ code: 'E_PARSE_FAILED' });
  });

  it('文件不存在 → E_FILE_NOT_FOUND', async () => {
    await expect(client.importModel(fx('nope.step'), 50 * 1024 * 1024))
      .rejects.toMatchObject({ code: 'E_FILE_NOT_FOUND' });
  });

  it('超过 maxBytes → E_FILE_TOO_LARGE', async () => {
    const big = path.join(os.tmpdir(), 'caliper-big.step');
    fs.writeFileSync(big, Buffer.alloc(2 * 1024 * 1024));
    await expect(client.importModel(big, 1024 * 1024))
      .rejects.toMatchObject({ code: 'E_FILE_TOO_LARGE' });
    fs.unlinkSync(big);
  });
});
