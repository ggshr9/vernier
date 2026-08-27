// GB/T 1800(等同 ISO 286)标准公差 IT 值:公式实现(公开标准),
// i(D≤500)=0.45·∛D+0.001D;I(D>500)=0.004D+2.1(μm,D 取尺寸段几何均值)。
// 用途:公差建议卡的"参照"依据(±0.127 在 Ø950 ≈ IT9),非法定查表替代。
export type ItGrade = 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14;
export const IT_GRADES: ItGrade[] = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

// 标准公差因子:IT5..IT14 对应 7i,10i,16i,25i,40i,64i,100i,160i,250i,400i
const FACTORS: Record<ItGrade, number> = {
  5: 7, 6: 10, 7: 16, 8: 25, 9: 40, 10: 64, 11: 100, 12: 160, 13: 250, 14: 400,
};

// GB/T 1800 尺寸分段(mm,上含下不含;首段 ≤3)
const SEGMENTS = [
  3, 6, 10, 18, 30, 50, 80, 120, 180, 250, 315, 400, 500,
  630, 800, 1000, 1250, 1600, 2000, 2500, 3150,
];

export function sizeSegment(nominalMm: number): { min: number; max: number } {
  if (!(nominalMm > 0) || nominalMm > 3150) {
    throw new Error(`公称尺寸 ${nominalMm}mm 超出 GB/T 1800 覆盖范围 (0, 3150]`);
  }
  let min = 0;
  for (const max of SEGMENTS) {
    if (nominalMm <= max) return { min, max };
    min = max;
  }
  throw new Error('unreachable');
}

export function itTolUm(nominalMm: number, grade: ItGrade): number {
  const { min, max } = sizeSegment(nominalMm);
  const D = Math.sqrt((min || 1) * max); // 首段 min=0 取 1 避免零(标准首段 D≈1.73,近似可接受)
  const i = max <= 500 ? 0.45 * Math.cbrt(D) + 0.001 * D : 0.004 * D + 2.1;
  return FACTORS[grade] * i;
}

export function nearestIT(nominalMm: number, spanMm: number):
  { grade: ItGrade; tolUm: number; ratio: number } {
  const spanUm = spanMm * 1000;
  let best: { grade: ItGrade; tolUm: number; ratio: number } | null = null;
  for (const g of IT_GRADES) {
    const tol = itTolUm(nominalMm, g);
    const cand = { grade: g, tolUm: tol, ratio: spanUm / tol };
    if (!best || Math.abs(Math.log(cand.ratio)) < Math.abs(Math.log(best.ratio))) best = cand;
  }
  return best!;
}
