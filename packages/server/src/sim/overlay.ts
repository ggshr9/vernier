import type { DecodedPart } from '../geometry/glb.js';
import type { MeshNodes } from './face-matcher.js';

export interface OverlayField { values: number[]; min: number; max: number; unit: string }
export interface OverlayJson {
  vertexCount: number;
  fields: { vonMises: OverlayField; displacement: OverlayField };
  displacementVectors: number[];
  parts: { start: number; count: number }[];
}
export interface NodeResult { node: number; displacement: [number, number, number]; vonMises: number }

export function buildOverlay(parts: DecodedPart[], nodes: MeshNodes, results: NodeResult[]): OverlayJson {
  const byNode = new Map(results.map((r) => [r.node, r]));
  // 包围盒与哈希格
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const n = nodes.ids.length;
  for (let i = 0; i < n; i++) {
    const x = nodes.coords[i * 3], y = nodes.coords[i * 3 + 1], z = nodes.coords[i * 3 + 2];
    minX = Math.min(minX, x); minY = Math.min(minY, y); minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); maxZ = Math.max(maxZ, z);
  }
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
  const cell = Math.max(diag / 64, 1e-6);
  const key = (cx: number, cy: number, cz: number) => `${cx},${cy},${cz}`;
  const grid = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const k = key(
      Math.floor(nodes.coords[i * 3] / cell),
      Math.floor(nodes.coords[i * 3 + 1] / cell),
      Math.floor(nodes.coords[i * 3 + 2] / cell),
    );
    (grid.get(k) ?? grid.set(k, []).get(k)!).push(i);
  }
  const nearest = (x: number, y: number, z: number): number => {
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell), cz = Math.floor(z / cell);
    for (let radius = 1; ; radius++) {
      let best = -1, bestD = Infinity;
      for (let dx = -radius; dx <= radius; dx++)
        for (let dy = -radius; dy <= radius; dy++)
          for (let dz = -radius; dz <= radius; dz++) {
            const bucket = grid.get(key(cx + dx, cy + dy, cz + dz));
            if (!bucket) continue;
            for (const i of bucket) {
              const d = (nodes.coords[i * 3] - x) ** 2 + (nodes.coords[i * 3 + 1] - y) ** 2 + (nodes.coords[i * 3 + 2] - z) ** 2;
              if (d < bestD) { bestD = d; best = i; }
            }
          }
      if (best >= 0) return best;
      if (radius > 64) return 0; // 兜底:格子全空(节点为空时上游已拦)
    }
  };

  const vonMises: number[] = [], dispMag: number[] = [], dispVec: number[] = [];
  const partRanges: { start: number; count: number }[] = [];
  let cursor = 0;
  for (const part of parts) {
    const count = part.positions.length / 3;
    partRanges.push({ start: cursor, count });
    cursor += count;
    for (let v = 0; v < count; v++) {
      const i = nearest(part.positions[v * 3], part.positions[v * 3 + 1], part.positions[v * 3 + 2]);
      const r = byNode.get(nodes.ids[i]);
      const d = r?.displacement ?? [0, 0, 0];
      vonMises.push(r?.vonMises ?? 0);
      dispMag.push(Math.hypot(d[0], d[1], d[2]));
      dispVec.push(d[0], d[1], d[2]);
    }
  }
  const field = (values: number[], unit: string): OverlayField => {
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < values.length; i++) {
      if (values[i] < min) min = values[i];
      if (values[i] > max) max = values[i];
    }
    return { values, min, max, unit };
  };
  return {
    vertexCount: cursor,
    fields: { vonMises: field(vonMises, 'MPa'), displacement: field(dispMag, 'mm') },
    displacementVectors: dispVec,
    parts: partRanges,
  };
}
