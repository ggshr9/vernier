import { describe, it, expect } from 'vitest';
import { loadMaterials, getMaterial } from '../src/materials/index.js';

describe('材料库', () => {
  it('至少 20 种,字段齐全且数值在工程合理域', () => {
    const mats = loadMaterials();
    expect(mats.length).toBeGreaterThanOrEqual(20);
    for (const m of mats) {
      expect(m.E).toBeGreaterThan(500);        // PEEK ~3600, 钢 ~210000
      expect(m.nu).toBeGreaterThan(0.2);
      expect(m.nu).toBeLessThan(0.5);
      expect(m.density).toBeGreaterThan(0.8);
      expect(m.density).toBeLessThan(20);
      expect(m.yield).toBeGreaterThan(10);
    }
    expect(new Set(mats.map((m) => m.name)).size).toBe(mats.length); // 名字唯一
  });

  it('getMaterial 支持别名与大小写', () => {
    expect(getMaterial('6061-T6').E).toBeCloseTo(68900, -2);
    expect(getMaterial('al6061').name).toBe('6061-T6');
  });

  it('未命中给出候选建议', () => {
    expect(() => getMaterial('unobtainium')).toThrowError(
      expect.objectContaining({ code: 'E_INVALID_STUDY' }),
    );
  });
});
