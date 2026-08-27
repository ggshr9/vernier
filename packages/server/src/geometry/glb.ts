export interface FaceRange { faceId: number; start: number; count: number }
export interface PartMesh {
  name: string;
  positions: Float32Array;
  normals: Float32Array;
  faceMap: FaceRange[];
}
export interface DecodedPart {
  name: string;
  positions: Float32Array;
  faceMap: FaceRange[];
}

const FLOAT = 5126, ARRAY_BUFFER = 34962;

export function encodeGlb(parts: PartMesh[]): Buffer {
  const bufferViews: any[] = [];
  const accessors: any[] = [];
  const meshes: any[] = [];
  const nodes: any[] = [];
  const bins: Buffer[] = [];
  let byteOffset = 0;

  const pushView = (data: Float32Array): number => {
    const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    bufferViews.push({ buffer: 0, byteOffset, byteLength: buf.length, target: ARRAY_BUFFER });
    bins.push(buf);
    byteOffset += buf.length;
    return bufferViews.length - 1;
  };

  const bounds = (data: Float32Array) => {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < data.length; i += 3)
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], data[i + k]);
        max[k] = Math.max(max[k], data[i + k]);
      }
    return { min, max };
  };

  for (const part of parts) {
    const count = part.positions.length / 3;
    const { min, max } = bounds(part.positions);
    accessors.push({ bufferView: pushView(part.positions), componentType: FLOAT, count, type: 'VEC3', min, max });
    const posIdx = accessors.length - 1;
    accessors.push({ bufferView: pushView(part.normals), componentType: FLOAT, count, type: 'VEC3' });
    meshes.push({
      primitives: [{ attributes: { POSITION: posIdx, NORMAL: posIdx + 1 } }],
      extras: { faceMap: part.faceMap },
    });
    nodes.push({ mesh: meshes.length - 1, name: part.name });
  }

  const bin = Buffer.concat(bins);
  const binPadded = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);
  const gltf = {
    asset: { version: '2.0', generator: 'caliper' },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes, meshes, accessors, bufferViews,
    buffers: [{ byteLength: binPadded.length }],
  };
  let json = Buffer.from(JSON.stringify(gltf), 'utf8');
  if (json.length % 4) json = Buffer.concat([json, Buffer.alloc(4 - (json.length % 4), 0x20)]);

  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + json.length + 8 + binPadded.length, 8);
  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(json.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binPadded.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonHeader, json, binHeader, binPadded]);
}

export function decodeGlb(buf: Buffer): DecodedPart[] {
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB');
  const jsonLen = buf.readUInt32LE(12);
  const gltf = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  const binStart = 20 + jsonLen + 8;
  return gltf.nodes.map((node: any) => {
    const mesh = gltf.meshes[node.mesh];
    const acc = gltf.accessors[mesh.primitives[0].attributes.POSITION];
    const view = gltf.bufferViews[acc.bufferView];
    const start = binStart + (view.byteOffset ?? 0);
    const bytes = buf.subarray(start, start + view.byteLength);
    // 拷贝一份保证 4 字节对齐(Buffer 池的 byteOffset 不保证对齐)
    const positions = new Float32Array(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
    return { name: node.name, positions, faceMap: mesh.extras.faceMap };
  });
}
