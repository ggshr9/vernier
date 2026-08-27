import { CaliperError } from '../errors.js';
import type { MeshNodes } from './face-matcher.js';

export interface CcxModel {
  nodes: MeshNodes;
  elements: { ids: Int32Array; conn: Int32Array };
  fixedNodeIds: number[];
  // 长度 3 由上游 studyDefSchema 的 z.array(z.number()).length(3) 保证
  loads: { nodeIds: number[]; force: number[] }[];
  material: { E: number; nu: number };
}

export function buildCcxInp(m: CcxModel): string {
  if (m.nodes.ids.length === 0 || m.elements.ids.length === 0) {
    throw new CaliperError('E_INVALID_STUDY', '网格为空,无法生成求解输入', '请检查网格划分结果');
  }
  const out: string[] = ['*NODE'];
  for (let i = 0; i < m.nodes.ids.length; i++) {
    out.push(`${m.nodes.ids[i]}, ${m.nodes.coords[i * 3]}, ${m.nodes.coords[i * 3 + 1]}, ${m.nodes.coords[i * 3 + 2]}`);
  }
  out.push('*ELEMENT, TYPE=C3D10, ELSET=EALL');
  for (let e = 0; e < m.elements.ids.length; e++) {
    const c = Array.from(m.elements.conn.subarray(e * 10, e * 10 + 10));
    out.push(`${m.elements.ids[e]}, ${c.join(', ')}`);
  }
  out.push('*NSET, NSET=FIX');
  out.push(...chunk(m.fixedNodeIds));
  m.loads.forEach((_, i) => {
    out.push(`*NSET, NSET=LOAD${i + 1}`);
    out.push(...chunk(m.loads[i].nodeIds));
  });
  out.push('*MATERIAL, NAME=MAT1', '*ELASTIC', `${m.material.E}, ${m.material.nu}`);
  out.push('*SOLID SECTION, ELSET=EALL, MATERIAL=MAT1');
  out.push('*STEP', '*STATIC');
  out.push('*BOUNDARY', 'FIX, 1, 3, 0');
  out.push('*CLOAD');
  m.loads.forEach((load, i) => {
    const n = load.nodeIds.length || 1;
    load.force.forEach((f, dof) => {
      if (f !== 0) out.push(`LOAD${i + 1}, ${dof + 1}, ${f / n}`);
    });
  });
  out.push('*NODE FILE', 'U', '*EL FILE', 'S', '*END STEP');
  return out.join('\n') + '\n';
}

// CCX 每行最多 16 个 id
function chunk(ids: number[]): string[] {
  const lines: string[] = [];
  for (let i = 0; i < ids.length; i += 16) lines.push(ids.slice(i, i + 16).join(', '));
  return lines;
}
