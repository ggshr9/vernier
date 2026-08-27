import { describe, it, expect } from 'vitest';
import { encodeGlb, type PartMesh } from '@caliper/server/dist/geometry/glb.js';
import { parseCaliperGlb } from '../src/glb.js';

const part: PartMesh = {
  name: 'p1',
  positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
  normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
  faceMap: [{ faceId: 4, start: 0, count: 1 }],
};

describe('parseCaliperGlb', () => {
  it('roundtrip 还原 name/positions/normals/faceMap', () => {
    const buf = encodeGlb([part, { ...part, name: 'p2' }]);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const parts = parseCaliperGlb(ab);
    expect(parts).toHaveLength(2);
    expect(parts[1].name).toBe('p2');
    expect(Array.from(parts[0].positions)).toEqual(Array.from(part.positions));
    expect(Array.from(parts[0].normals)).toEqual(Array.from(part.normals));
    expect(parts[0].faceMap).toEqual([{ faceId: 4, start: 0, count: 1 }]);
  });
  it('非 GLB 抛错', () => {
    expect(() => parseCaliperGlb(new ArrayBuffer(16))).toThrow();
  });
});
