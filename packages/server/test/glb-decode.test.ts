import { describe, it, expect } from 'vitest';
import { encodeGlb, decodeGlb, type PartMesh } from '../src/geometry/glb.js';

describe('decodeGlb roundtrip', () => {
  it('encode → decode 还原 positions/faceMap/name', () => {
    const part: PartMesh = {
      name: 'p1',
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 1]),
      normals: new Float32Array(18).fill(0).map((_, i) => (i % 3 === 2 ? 1 : 0)),
      faceMap: [{ faceId: 0, start: 0, count: 1 }, { faceId: 3, start: 1, count: 1 }],
    };
    const out = decodeGlb(encodeGlb([part, { ...part, name: 'p2' }]));
    expect(out).toHaveLength(2);
    expect(out[0].name).toBe('p1');
    expect(Array.from(out[0].positions)).toEqual(Array.from(part.positions));
    expect(out[0].faceMap).toEqual(part.faceMap);
  });
});
