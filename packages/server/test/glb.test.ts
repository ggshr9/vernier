import { describe, it, expect } from 'vitest';
import { encodeGlb, type PartMesh } from '../src/geometry/glb.js';

function tri(): PartMesh {
  return {
    name: 'p1',
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    faceMap: [{ faceId: 0, start: 0, count: 1 }],
  };
}

describe('encodeGlb', () => {
  it('产出合法 GLB 容器与 faceMap extras', () => {
    const buf = encodeGlb([tri()]);
    expect(buf.readUInt32LE(0)).toBe(0x46546c67); // magic 'glTF'
    expect(buf.readUInt32LE(4)).toBe(2);          // version
    expect(buf.readUInt32LE(8)).toBe(buf.length); // total length
    const jsonLen = buf.readUInt32LE(12);
    expect(buf.readUInt32LE(16)).toBe(0x4e4f534a); // chunk type JSON
    const gltf = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
    expect(gltf.meshes).toHaveLength(1);
    expect(gltf.meshes[0].extras.faceMap).toEqual([{ faceId: 0, start: 0, count: 1 }]);
    const posAccessor = gltf.accessors[gltf.meshes[0].primitives[0].attributes.POSITION];
    expect(posAccessor.count).toBe(3);
    expect(posAccessor.min).toEqual([0, 0, 0]);
    expect(posAccessor.max).toEqual([1, 1, 0]);
    // BIN chunk 对齐:JSON chunk 长度必须 4 字节对齐
    expect(jsonLen % 4).toBe(0);
  });

  it('多 part 各自独立 mesh', () => {
    const buf = encodeGlb([tri(), { ...tri(), name: 'p2' }]);
    const jsonLen = buf.readUInt32LE(12);
    const gltf = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
    expect(gltf.meshes).toHaveLength(2);
    expect(gltf.nodes.map((n: any) => n.name)).toEqual(['p1', 'p2']);
  });
});
