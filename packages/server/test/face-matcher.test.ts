import { describe, it, expect } from 'vitest';
import { matchNodesToFaces } from '../src/sim/face-matcher.js';
import type { DecodedPart } from '../src/geometry/glb.js';

// 一个 z=0 平面上的单位正方形面(2 三角形,faceId 7)
const part: DecodedPart = {
  name: 'p',
  positions: new Float32Array([
    0, 0, 0, 1, 0, 0, 1, 1, 0,
    0, 0, 0, 1, 1, 0, 0, 1, 0,
  ]),
  faceMap: [{ faceId: 7, start: 0, count: 2 }],
};

describe('matchNodesToFaces', () => {
  it('面上/容差内节点命中,远处节点不命中', () => {
    const nodes = {
      ids: new Int32Array([1, 2, 3, 4]),
      coords: new Float64Array([
        0.5, 0.5, 0,       // 面内
        0.5, 0.5, 0.005,   // 容差内(tol 0.01)
        0.5, 0.5, 1,       // 远离
        2, 2, 0,           // 共面但在三角形外
      ]),
    };
    const m = matchNodesToFaces([part], [7], nodes, 0.01);
    expect(m.get(7)).toEqual([1, 2]);
  });

  it('未知 faceId 返回空数组', () => {
    const m = matchNodesToFaces([part], [99], { ids: new Int32Array([1]), coords: new Float64Array([0, 0, 0]) }, 0.01);
    expect(m.get(99)).toEqual([]);
  });
});
