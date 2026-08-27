// per-face 应力聚合:mesh.inp(节点坐标)× glb(面三角形)→ matchNodesToFaces,
// × solve.frd(节点应力)→ 每面 max/mean vonMises 与安全余量。
// 这是公差建议卡"FEA 余量"依据的数据源(spec 依据二);只做证据,不改建议值。
import fs from 'node:fs';
import path from 'node:path';
import { decodeGlb, type DecodedPart } from '../geometry/glb.js';
import { matchNodesToFaces } from './face-matcher.js';
import { parseFrd, vonMises } from './frd-parser.js';
import { parseInpMesh } from './gmsh.js'; // 实际导出模块:sim/gmsh.ts(照 study-manager.ts 顶部 import 核实)
import type { FaceInfo } from '../geometry/protocol.js';

export interface FaceStress {
  faceId: number; nodeCount: number;
  maxVM: number | null; meanVM: number | null; margin: number | null;
}

/** 聚合核心(纯函数,导出供单测):matched 面→节点,vm 节点→vonMises。 */
export function aggregateFaceStress(
  matched: Map<number, number[]>, vm: Map<number, number>, yieldMPa: number,
): FaceStress[] {
  const rows: FaceStress[] = [];
  for (const [faceId, nodeIds] of matched) {
    const vals = nodeIds.map((n) => vm.get(n)).filter((v): v is number => v !== undefined);
    if (vals.length === 0) {
      rows.push({ faceId, nodeCount: 0, maxVM: null, meanVM: null, margin: null });
      continue;
    }
    const maxVM = Math.max(...vals);
    const meanVM = vals.reduce((a, b) => a + b, 0) / vals.length;
    rows.push({ faceId, nodeCount: vals.length, maxVM, meanVM,
      margin: maxVM > 0 ? yieldMPa / maxVM : null });
  }
  return rows.sort((a, b) => (a.margin ?? Infinity) - (b.margin ?? Infinity));
}

export function computeFaceStress(args: {
  jobDir: string; glbPath: string; faces: FaceInfo[]; yieldMPa: number;
}): FaceStress[] {
  const mesh = parseInpMesh(fs.readFileSync(path.join(args.jobDir, 'mesh.inp'), 'utf8'));
  const parts = decodeGlb(fs.readFileSync(args.glbPath));
  // tol 表达式与 study-manager.ts:182 保持同款(2 * Math.max(diag * 0.004, 0.01)),
  // diag 取自模型 bbox 对角线(此处从 glb 顶点重新计算,study-manager 用的是
  // rec.summary.bbox,两者对同一模型应给出同一个 diag)。
  const diag = boundsDiag(parts);
  const tol = 2 * Math.max(diag * 0.004, 0.01);
  const matched = matchNodesToFaces(parts, args.faces.map((f) => f.faceId), mesh.nodes, tol);
  const frd = parseFrd(fs.readFileSync(path.join(args.jobDir, 'solve.frd'), 'utf8'));
  const vm = new Map<number, number>();
  for (const [node, s] of frd.stresses) vm.set(node, vonMises(s));
  return aggregateFaceStress(matched, vm, args.yieldMPa);
}

function boundsDiag(parts: DecodedPart[]): number {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of parts) {
    for (let i = 0; i < p.positions.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], p.positions[i + k]);
        max[k] = Math.max(max[k], p.positions[i + k]);
      }
    }
  }
  return Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
}
