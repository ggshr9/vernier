import { execFile } from 'node:child_process';
import { CaliperError } from '../errors.js';
import type { MeshNodes } from './face-matcher.js';

export function runGmsh(
  gmshPath: string, stepPath: string, outInpPath: string,
  opts: { meshSize: number; timeoutMs: number },
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      gmshPath,
      [stepPath, '-3', '-order', '2', '-format', 'inp',
        '-clmax', String(opts.meshSize), '-o', outInpPath],
      { timeout: opts.timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) return resolve();
        if ((err as any).killed) {
          return reject(new CaliperError('E_MESH_FAILED',
            `网格划分超过 ${opts.timeoutMs / 1000} 秒被终止`,
            '尝试调大网格尺寸(mesh_size)或简化几何(去除细小特征)后重试'));
        }
        // 错误特征行优先(真正的诊断行可能被后续 Info 行顶出尾部窗口),尾 5 行兜底
        const lines = `${stdout}\n${stderr}`.trim().split('\n');
        const errLines = lines.filter((l) => /error|\bERR\b/i.test(l)).slice(-3);
        const tail = (errLines.length ? errLines : lines.slice(-5)).join('\n');
        reject(new CaliperError('E_MESH_FAILED',
          `Gmsh 网格划分失败:\n${tail}`,
          '尝试调大网格尺寸(mesh_size)或简化几何(去除细小特征)后重试'));
      },
    );
  });
}

export function parseInpMesh(inpText: string): {
  nodes: MeshNodes;
  elements: { ids: Int32Array; conn: Int32Array };
} {
  const lines = inpText.split(/\r?\n/);
  const nodeIds: number[] = [], coords: number[] = [];
  const elemIds: number[] = [], conn: number[] = [];
  let mode: 'none' | 'node' | 'c3d10' = 'none';
  let pendingElem: number[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('*')) {
      const u = line.toUpperCase();
      if (u.startsWith('*NODE')) mode = 'node';
      else if (u.startsWith('*ELEMENT') && u.includes('C3D10')) mode = 'c3d10';
      else mode = 'none';
      continue;
    }
    if (!line) continue;
    const parts = line.split(',').map((s) => s.trim()).filter(Boolean);
    if (mode === 'node') {
      nodeIds.push(Number(parts[0]));
      coords.push(Number(parts[1]), Number(parts[2]), Number(parts[3]));
    } else if (mode === 'c3d10') {
      // C3D10 一个单元 11 个数(id+10 节点), gmsh 可能折行(行尾逗号)
      pendingElem.push(...parts.map(Number));
      if (!line.endsWith(',')) {
        if (pendingElem.length !== 11) {
          throw new CaliperError('E_MESH_FAILED',
            `INP 单元行格式异常(期望 11 个数,得到 ${pendingElem.length} 个)`,
            '请报告此问题并附 mesh.inp');
        }
        elemIds.push(pendingElem[0]);
        conn.push(...pendingElem.slice(1, 11));
        pendingElem = [];
      }
    }
  }
  if (pendingElem.length) {
    throw new CaliperError('E_MESH_FAILED', 'INP 文件不完整(单元数据在折行处截断)',
      '网格文件可能损坏,请重试划分');
  }
  return {
    nodes: { ids: Int32Array.from(nodeIds), coords: Float64Array.from(coords) },
    elements: { ids: Int32Array.from(elemIds), conn: Int32Array.from(conn) },
  };
}
