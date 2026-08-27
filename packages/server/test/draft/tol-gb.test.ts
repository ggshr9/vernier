// GB/T 1800(=ISO 286)标准公差:公式实现,对公开表值抽查。
// i(D≤500)=0.45·∛D+0.001D;I(D>500)=0.004D+2.1(μm,D=段几何均值);
// 系数 IT5..IT14 = 7,10,16,25,40,64,100,160,250,400。
import { describe, it, expect } from 'vitest';
import { itTolUm, nearestIT, sizeSegment } from '../../src/draft/tol/gb.js';

describe('draft/tol/gb: GB/T 1800 标准公差', () => {
  it('公开表值抽查(±1.5μm 容差,公式对表值的截断误差)', () => {
    expect(itTolUm(40, 7)).toBeCloseTo(25, 0);    // 30-50 段 IT7=25μm
    expect(itTolUm(50, 8)).toBeCloseTo(39, 0);    // 30-50 段 IT8=39μm(50 属 30-50 段,上含)
    expect(itTolUm(100, 9)).toBeCloseTo(87, 0);   // 80-120 段 IT9=87μm
    expect(Math.abs(itTolUm(561, 7) - 70)).toBeLessThanOrEqual(1);   // 500-630 段 IT7=70μm(公式 69.5)
    expect(Math.abs(itTolUm(40, 11) - 160)).toBeLessThanOrEqual(5);  // IT11=160μm(公式 156,表值经标准圆整)
  });

  it('尺寸分段边界:上含下不含(50∈30-50,50.001∈50-80);超范围抛错', () => {
    expect(sizeSegment(50)).toEqual({ min: 30, max: 50 });
    expect(sizeSegment(50.001)).toEqual({ min: 50, max: 80 });
    expect(sizeSegment(950)).toEqual({ min: 800, max: 1000 });
    expect(sizeSegment(2560)).toEqual({ min: 2500, max: 3150 });
    expect(() => sizeSegment(0)).toThrow();
    expect(() => sizeSegment(3200)).toThrow();
  });

  it('nearestIT:客户 Ø950±0.127(跨度 254μm)≈ IT9', () => {
    const r = nearestIT(950, 0.254);
    expect(r.grade).toBe(9);
    expect(r.ratio).toBeGreaterThan(0.8);
    expect(r.ratio).toBeLessThan(1.6);
  });
});
