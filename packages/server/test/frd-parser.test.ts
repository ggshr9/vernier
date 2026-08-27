import { describe, it, expect } from 'vitest';
import { parseFrd, vonMises, summarize } from '../src/sim/frd-parser.js';

// 按 FRD 固定列宽手工构造(节点号 10 位右对齐, 值 12 字符)
const pad10 = (n: number) => String(n).padStart(10);
const e12 = (v: number) => v.toExponential(5).replace('e', 'E').padStart(12);
const dispLine = (n: number, d: number[]) => ` -1${pad10(n)}${d.map(e12).join('')}`;

const frd = [
  '    1C', ' -4  DISP        4    1',
  ' -5  D1          1    2    1    0',
  dispLine(1, [0, 0, 0]),
  dispLine(2, [0.1, 0, -0.5]),
  ' -3',
  ' -4  STRESS      6    1',
  dispLine(1, [100, 0, 0, 0, 0, 0]),
  dispLine(2, [0, 0, 0, 0, 0, 0]),
  ' -3',
].join('\n');

describe('parseFrd', () => {
  it('解析位移与应力块', () => {
    const r = parseFrd(frd);
    expect(r.displacements.get(2)).toEqual([0.1, 0, -0.5]);
    expect(r.stresses.get(1)![0]).toBe(100);
  });

  it('vonMises 单轴 = |σ|;summarize 取最大', () => {
    expect(vonMises([100, 0, 0, 0, 0, 0])).toBeCloseTo(100, 6);
    expect(vonMises([0, 0, 0, 50, 0, 0])).toBeCloseTo(Math.sqrt(3) * 50, 4);
    const s = summarize(parseFrd(frd));
    expect(s.maxVonMises).toBeCloseTo(100, 6);
    expect(s.maxDisplacement).toBeCloseTo(Math.hypot(0.1, 0, 0.5), 6);
  });

  it('无 DISP 块 → E_SOLVE_FAILED', () => {
    expect(() => parseFrd('    1C\n')).toThrowError(
      expect.objectContaining({ code: 'E_SOLVE_FAILED' }),
    );
  });
});
