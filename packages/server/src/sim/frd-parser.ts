import { CaliperError } from '../errors.js';

export interface FrdResult {
  displacements: Map<number, [number, number, number]>;
  stresses: Map<number, [number, number, number, number, number, number]>;
}

function parseBlock(lines: string[], start: number, nValues: number): { map: Map<number, number[]>; end: number } {
  const map = new Map<number, number[]>();
  let i = start;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith(' -3')) break;
    if (!line.startsWith(' -1')) continue;
    const node = parseInt(line.slice(3, 13), 10);
    const vals: number[] = [];
    for (let k = 0; k < nValues; k++) {
      vals.push(parseFloat(line.slice(13 + 12 * k, 25 + 12 * k)));
    }
    map.set(node, vals);
  }
  return { map, end: i };
}

export function parseFrd(frdText: string): FrdResult {
  const lines = frdText.split(/\r?\n/);
  let displacements: Map<number, number[]> | null = null;
  let stresses: Map<number, number[]> | null = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith(' -4') && l.includes('DISP')) {
      ({ map: displacements } = parseBlock(lines, i + 1, 3));
    } else if (l.startsWith(' -4') && l.includes('STRESS')) {
      ({ map: stresses } = parseBlock(lines, i + 1, 6));
    }
  }
  if (!displacements) {
    throw new CaliperError('E_SOLVE_FAILED', '结果文件不含位移数据,求解可能未完成',
      '请查看作业日志确认 ccx 是否正常结束');
  }
  return {
    displacements: displacements as FrdResult['displacements'],
    stresses: (stresses ?? new Map()) as FrdResult['stresses'],
  };
}

export function vonMises(s: [number, number, number, number, number, number]): number {
  const [sx, sy, sz, sxy, syz, szx] = s;
  return Math.sqrt(
    0.5 * ((sx - sy) ** 2 + (sy - sz) ** 2 + (sz - sx) ** 2) + 3 * (sxy ** 2 + syz ** 2 + szx ** 2),
  );
}

export function summarize(r: FrdResult): { maxVonMises: number; maxDisplacement: number } {
  let maxVonMises = 0, maxDisplacement = 0;
  for (const s of r.stresses.values()) maxVonMises = Math.max(maxVonMises, vonMises(s));
  for (const d of r.displacements.values()) maxDisplacement = Math.max(maxDisplacement, Math.hypot(...d));
  return { maxVonMises, maxDisplacement };
}
