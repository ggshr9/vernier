export interface FaceRange { faceId: number; start: number; count: number }
export interface ParsedPart { name: string; positions: Float32Array; normals: Float32Array; faceMap: FaceRange[] }

// 只解本项目 encodeGlb 产物(单 buffer、非索引、每 part 一 mesh、extras.faceMap)
export function parseCaliperGlb(buf: ArrayBuffer): ParsedPart[] {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('不是 GLB 文件');
  const jsonLen = dv.getUint32(12, true);
  const jsonText = new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen));
  const gltf = JSON.parse(jsonText);
  const binStart = 20 + jsonLen + 8;
  const readVec3 = (accessorIdx: number): Float32Array => {
    const acc = gltf.accessors[accessorIdx];
    const view = gltf.bufferViews[acc.bufferView];
    const start = binStart + (view.byteOffset ?? 0);
    // slice 拷贝保证 4 字节对齐
    return new Float32Array(buf.slice(start, start + view.byteLength));
  };
  return gltf.nodes.map((node: any) => {
    const mesh = gltf.meshes[node.mesh];
    const prim = mesh.primitives[0];
    return {
      name: node.name,
      positions: readVec3(prim.attributes.POSITION),
      normals: readVec3(prim.attributes.NORMAL),
      faceMap: mesh.extras.faceMap,
    };
  });
}
