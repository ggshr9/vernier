import type { DecodedPart } from '../geometry/glb.js';

export interface MeshNodes { ids: Int32Array; coords: Float64Array }

// 点到三角形最小距离的平方(经典投影+区域判定, Ericson《Real-Time Collision Detection》5.1.5)
function distSqPointTriangle(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
): number {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let qx: number, qy: number, qz: number;
  if (d1 <= 0 && d2 <= 0) { qx = ax; qy = ay; qz = az; }
  else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { qx = bx; qy = by; qz = bz; }
    else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) {
        const v = d1 / (d1 - d3);
        qx = ax + v * abx; qy = ay + v * aby; qz = az + v * abz;
      } else {
        const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
        const d5 = abx * cpx + aby * cpy + abz * cpz;
        const d6 = acx * cpx + acy * cpy + acz * cpz;
        if (d6 >= 0 && d5 <= d6) { qx = cx; qy = cy; qz = cz; }
        else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) {
            const w = d2 / (d2 - d6);
            qx = ax + w * acx; qy = ay + w * acy; qz = az + w * acz;
          } else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
              const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
              qx = bx + w * (cx - bx); qy = by + w * (cy - by); qz = bz + w * (cz - bz);
            } else {
              const denom = 1 / (va + vb + vc);
              const v = vb * denom, w = vc * denom;
              qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w;
            }
          }
        }
      }
    }
  }
  const dx = px - qx, dy = py - qy, dz = pz - qz;
  return dx * dx + dy * dy + dz * dz;
}

export function matchNodesToFaces(
  parts: DecodedPart[],
  faceIds: number[],
  nodes: MeshNodes,
  tol: number,
): Map<number, number[]> {
  const tolSq = tol * tol;
  const result = new Map<number, number[]>(faceIds.map((id) => [id, []]));
  // faceId → 该面全部三角形顶点(拼接自各 part 的区间)
  const tris = new Map<number, number[]>(faceIds.map((id) => [id, []]));
  for (const part of parts) {
    for (const range of part.faceMap) {
      if (!tris.has(range.faceId)) continue;
      const arr = tris.get(range.faceId)!;
      for (let t = range.start; t < range.start + range.count; t++) {
        for (let k = 0; k < 9; k++) arr.push(part.positions[t * 9 + k]);
      }
    }
  }
  const n = nodes.ids.length;
  for (let i = 0; i < n; i++) {
    const px = nodes.coords[i * 3], py = nodes.coords[i * 3 + 1], pz = nodes.coords[i * 3 + 2];
    for (const faceId of faceIds) {
      const v = tris.get(faceId)!;
      for (let t = 0; t < v.length; t += 9) {
        if (distSqPointTriangle(px, py, pz,
          v[t], v[t + 1], v[t + 2], v[t + 3], v[t + 4], v[t + 5], v[t + 6], v[t + 7], v[t + 8]) <= tolSq) {
          result.get(faceId)!.push(nodes.ids[i]);
          break;
        }
      }
    }
  }
  return result;
}
