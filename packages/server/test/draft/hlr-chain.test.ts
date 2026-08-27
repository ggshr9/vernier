import { describe, it, expect } from 'vitest';
import { chainLoops } from '../../src/draft/hlr/chain.js';

describe('draft/hlr/chain: 无序边折线链成闭合环', () => {
  it('四条边(乱序+反向)链成一个闭合正方形', () => {
    const segs = [
      [0, 0, 10, 0],          // 底
      [10, 10, 0, 10],        // 顶(反向给出)
      [10, 0, 10, 10],        // 右
      [0, 10, 0, 0],          // 左
    ];
    const { loops, openChains } = chainLoops(segs, 1e-6);
    expect(openChains).toBe(0);
    expect(loops).toHaveLength(1);
    const l = loops[0];
    expect([l[0], l[1]]).toEqual([l[l.length - 2], l[l.length - 1]]);  // 闭合
    expect(l.length).toBeGreaterThanOrEqual(10);  // ≥4 顶点 + 闭合重复点
  });

  it('两个独立环 + 一条孤边:2 环 + 1 开链', () => {
    const sq = (ox: number) => [
      [ox, 0, ox + 4, 0], [ox + 4, 0, ox + 4, 4], [ox + 4, 4, ox, 4], [ox, 4, ox, 0],
    ];
    const { loops, openChains } = chainLoops([...sq(0), ...sq(10), [100, 100, 101, 101]], 1e-6);
    expect(loops).toHaveLength(2);
    expect(openChains).toBe(1);
  });
});
