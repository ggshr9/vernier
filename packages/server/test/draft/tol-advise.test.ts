import { describe, it, expect } from 'vitest';
import { adviseTolerances, adviseTolerancesDetailed } from '../../src/draft/tol/advise.js';
import { buildHabitProfile } from '../../src/draft/tol/habits.js';
import { itTolUm, nearestIT } from '../../src/draft/tol/gb.js';
import type { FeatureReport } from '../../src/draft/semantics.js';
import type { TolObservation } from '../../src/draft/tol/habits.js';

const obs = (kind: string, nominal: number, span: number): TolObservation =>
  ({ kind, nominal, sym: true, plus: span / 2, minus: span / 2, spanMm: span, raw: '' });
const asymObs = (kind: string, nominal: number, plus: number, minus: number): TolObservation =>
  ({ kind, nominal, sym: false, plus, minus, spanMm: plus + minus, raw: '' });
// 同号堆叠观测(公差带恒在公称之上,如 \S+0.3^+0.1;):upper=plus, lower(绝对值)=minus,
// spanMm 用代数差 upper-lower(而非 plus+minus,这是 sameSign 的关键区别)。
const sameSignObs = (kind: string, nominal: number, upper: number, lower: number): TolObservation =>
  ({ kind, nominal, sym: false, plus: upper, minus: lower, spanMm: upper - lower, raw: '', sameSign: true });
const FEATURES = {
  revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
  steps: [{ kind: 'cyl', rStart: 475, rEnd: 475, zStart: 0, zEnd: 100, faceId: 42 }],
  bores: [], holeGroups: [], chamfers: [], fillets: [],
} as unknown as FeatureReport;

describe('draft/tol/advise', () => {
  it('习惯桶 n≥3:top1=p50 对称化,range=[p25,p75],faceId 关联到特征,itRef 有值', () => {
    const habits = buildHabitProfile([
      obs('diameter', 900, 0.2), obs('diameter', 950, 0.254), obs('diameter', 980, 0.3)]);
    const [card] = adviseTolerances({
      dims: [{ kind: 'diameter', nominal: 950 }], features: FEATURES, habits,
      faceStress: [{ faceId: 42, nodeCount: 10, maxVM: 400, meanVM: 300, margin: 1.325 }],
    });
    expect(card.suggestion.top1.plus).toBeCloseTo(0.127, 6);       // p50/2
    expect(card.suggestion.range[0]).toBeCloseTo(0.227, 3);        // p25
    expect(card.suggestion.range[1]).toBeCloseTo(0.277, 3);        // p75
    expect(card.dim.faceIds).toEqual([42]);                        // Ø950 → step faceId 42
    expect(card.evidence.habit!.n).toBe(3);
    expect(card.evidence.fea!.margin).toBeCloseTo(1.325, 3);
    expect(card.caveats.some((c) => c.includes('应力'))).toBe(true); // margin<1.5 → 关键面提示
    expect(card.evidence.gb.grade).toBeGreaterThanOrEqual(5);
  });

  it('降级一:习惯样本不足(n<3)→ GB IT11 回退 + caveat', () => {
    const habits = buildHabitProfile([obs('diameter', 950, 0.254)]);  // n=1
    const [card] = adviseTolerances({
      dims: [{ kind: 'diameter', nominal: 950 }], features: FEATURES, habits });
    const it11 = itTolUm(950, 11) / 1000;
    expect(card.suggestion.top1.plus).toBeCloseTo(it11 / 2, 6);
    expect(card.caveats.some((c) => c.includes('样本不足'))).toBe(true);
    expect(card.evidence.fea).toBeNull();                           // 降级二顺带:无 study → null
  });

  it('降级三:无习惯档案 → 纯 GB + caveat;无匹配特征 → faceIds 空 + caveat', () => {
    const [card] = adviseTolerances({
      dims: [{ kind: 'linear', nominal: 123 }], features: FEATURES });
    expect(card.evidence.habit).toBeNull();
    expect(card.dim.faceIds).toEqual([]);
    expect(card.caveats.length).toBeGreaterThanOrEqual(2);          // 无档案 + 无特征关联
  });

  it('FEA 部分覆盖:多关联面只有部分有应力数据 → 覆盖度 caveat', () => {
    const habits = buildHabitProfile([
      obs('diameter', 900, 0.2), obs('diameter', 950, 0.254), obs('diameter', 980, 0.3)]);
    const featuresTwoFaces = {
      ...FEATURES,
      holeGroups: [{ count: 4, diameter: 30, boltCircleDiameter: 700,
        center: [0, 0, 0], axisDir: [0, 0, 1], threadSpec: null, faceIds: [7, 8] }],
      steps: [],
    } as unknown as FeatureReport;
    const [card] = adviseTolerances({
      dims: [{ kind: 'diameter', nominal: 700 }], features: featuresTwoFaces, habits,
      faceStress: [{ faceId: 7, nodeCount: 5, maxVM: 100, meanVM: 80, margin: 5.3 }], // 8 无数据
    });
    expect(card.dim.faceIds).toEqual([7, 8]);
    expect(card.caveats.some((c) => c.includes('仅覆盖 1/2'))).toBe(true);
    expect(card.evidence.fea!.margin).toBeCloseTo(5.3, 6);   // worst 语义不变
  });

  it('习惯桶主形态非对称(symRatio<0.5)→ top1 按客户习惯出非对称建议;itRef 与 top1 同源', () => {
    const habits = buildHabitProfile([
      asymObs('linear', 100, 0.5, 0.2), asymObs('linear', 105, 0.4, 0.1), asymObs('linear', 110, 0.6, 0.3)]);
    const [card] = adviseTolerancesDetailed({
      dims: [{ kind: 'linear', nominal: 100 }], features: FEATURES, habits }).cards;
    expect(card.suggestion.top1).toEqual({ plus: 0.5, minus: 0.2 });
    // itRef 必须与 top1 实际 plus+minus(=0.7)同源,而不是桶的 span 中位数(p50)——
    // 二者在非对称形态下可能不是同一个量,曾导致卡片自相矛盾。
    expect(card.evidence.gb.grade).toBe(nearestIT(100, 0.7).grade);
  });

  it('同号堆叠桶(异号 vs 同号 混合判定):桶内含 sameSign 观测 → 降级对称 top1 + 同号偏差 caveat,不输出非对称', () => {
    const habits = buildHabitProfile([
      sameSignObs('linear', 100, 0.3, 0.1), sameSignObs('linear', 105, 0.35, 0.05),
      sameSignObs('linear', 110, 0.4, 0.15)]);
    const [card] = adviseTolerances({
      dims: [{ kind: 'linear', nominal: 100 }], features: FEATURES, habits });
    // 对称化:spans = 0.2, 0.3, 0.25 → 排序 0.2,0.25,0.3 → p50=0.25 → ±0.125
    expect(card.suggestion.top1).toEqual({ plus: 0.125, minus: 0.125 });
    expect(card.caveats.some((c) => c.includes('同号偏差'))).toBe(true);
  });

  it('对照:习惯桶主形态对称 → top1 仍对称化(非对称化不影响既有对称路径)', () => {
    const habits = buildHabitProfile([
      obs('diameter', 900, 0.2), obs('diameter', 950, 0.254), obs('diameter', 980, 0.3)]);
    const [card] = adviseTolerances({
      dims: [{ kind: 'diameter', nominal: 950 }], features: FEATURES, habits });
    expect(card.suggestion.top1).toEqual({ plus: 0.127, minus: 0.127 });
  });

  it('超出 GB 覆盖范围的尺寸:跳过+说明,不废整批', () => {
    const { cards, skipped } = adviseTolerancesDetailed({
      dims: [{ kind: 'diameter', nominal: 4550 }, { kind: 'diameter', nominal: 950 }],
      features: FEATURES });
    expect(cards).toHaveLength(1);
    expect(cards[0].dim.nominal).toBe(950);
    expect(skipped).toHaveLength(1);
    expect(skipped[0].reason).toContain('GB/T 1800');
  });
});
