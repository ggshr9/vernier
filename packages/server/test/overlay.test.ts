import { describe, it, expect } from 'vitest';
import { buildOverlay, type NodeResult } from '../src/sim/overlay.js';
import type { DecodedPart } from '../src/geometry/glb.js';

// 一个三角形(3 顶点), 两个 FEA 节点: n1 在 (0,0,0) 近, n2 在 (10,0,0) 近
const part: DecodedPart = {
  name: 'p',
  positions: new Float32Array([0, 0, 0, 0.4, 0, 0, 9.8, 0, 0]),
  faceMap: [{ faceId: 0, start: 0, count: 1 }],
};
const nodes = { ids: new Int32Array([1, 2]), coords: new Float64Array([0, 0, 0, 10, 0, 0]) };
const results: NodeResult[] = [
  { node: 1, displacement: [0, 0, 1], vonMises: 100 },
  { node: 2, displacement: [0, 0, 3], vonMises: 40 },
];

describe('buildOverlay', () => {
  it('顶点取最近节点的标量与位移', () => {
    const o = buildOverlay([part], nodes, results);
    expect(o.vertexCount).toBe(3);
    expect(o.fields.vonMises.values).toEqual([100, 100, 40]);
    expect(o.fields.vonMises.min).toBe(40);
    expect(o.fields.vonMises.max).toBe(100);
    expect(o.fields.vonMises.unit).toBe('MPa');
    expect(o.fields.displacement.values[2]).toBeCloseTo(3, 6);
    expect(o.fields.displacement.unit).toBe('mm');
    expect(o.displacementVectors.slice(6, 9)).toEqual([0, 0, 3]);
    expect(o.parts).toEqual([{ start: 0, count: 3 }]);
  });

  it('多 part 顶点区间连续累加', () => {
    const o = buildOverlay([part, { ...part, name: 'q' }], nodes, results);
    expect(o.vertexCount).toBe(6);
    expect(o.parts).toEqual([{ start: 0, count: 3 }, { start: 3, count: 3 }]);
  });
});
