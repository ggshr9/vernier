// 习惯提取:对 AnswerDim.raw 的公差尾巴做结构化(evaluator 只剥不留,这里留)。
// 四种真实图纸常见形式:%%p / %%P / ± / \S+x^-y; 堆叠(非对称)。
import { describe, it, expect } from 'vitest';
import { extractTolerances, extractTolerancesDetailed, buildHabitProfile, lookupHabit } from '../../src/draft/tol/habits.js';
import type { AnswerSet } from '../../src/draft/evaluator.js';

const dim = (kind: string, value: number, raw: string) =>
  ({ kind, value, raw, viewCluster: 0, at: [0, 0], featureAnchor: [0, 0] }) as AnswerSet['dims'][number];
const answers = (dims: AnswerSet['dims']) => ({ dims }) as AnswerSet;

describe('draft/tol/habits', () => {
  it('四种公差形式全部结构化;无公差的尺寸被跳过', () => {
    const obs = extractTolerances(answers([
      dim('diameter', 950, '%%c950%%p0.127'),
      dim('linear', 125, '125%%P2.5'),
      dim('linear', 210, '210±0.5'),
      dim('linear', 1550, '1550\\S+0.5^ -0.2;'),
      dim('angular', 22.5, '22.5%%p0.5'),         // 角度被排除 → 跳过
      dim('diameter', 40, '%%c40'),              // 无公差 → 跳过
    ]));
    expect(obs).toHaveLength(4);
    expect(obs[0]).toMatchObject({ kind: 'diameter', nominal: 950, sym: true, plus: 0.127, spanMm: 0.254 });
    expect(obs[1]).toMatchObject({ sym: true, plus: 2.5, spanMm: 5 });
    expect(obs[2]).toMatchObject({ sym: true, plus: 0.5, spanMm: 1 });
    expect(obs[3]).toMatchObject({ sym: false, plus: 0.5, minus: 0.2, spanMm: 0.7 });
  });

  it('聚类:kind×尺寸段分桶,分位数与对称占比正确', () => {
    const obs = extractTolerances(answers([
      dim('diameter', 900, '%%c900%%p0.1'),
      dim('diameter', 950, '%%c950%%p0.127'),
      dim('diameter', 980, '%%c980%%p0.15'),
      dim('linear', 100, '100%%p0.2'),
    ]));
    const p = buildHabitProfile(obs);
    expect(p.totalObservations).toBe(4);
    const b = lookupHabit(p, 'diameter', 950);   // 800-1000 段
    expect(b).not.toBeNull();
    expect(b!.n).toBe(3);
    expect(b!.p50).toBeCloseTo(0.254, 6);        // spans: 0.2, 0.254, 0.3 → 中位 0.254
    expect(b!.symRatio).toBe(1);
    expect(lookupHabit(p, 'diameter', 40)).toBeNull();  // 无该段样本
  });

  it('空输入 → 空档案 + warning', () => {
    const p = buildHabitProfile([]);
    expect(p.buckets).toHaveLength(0);
    expect(p.warnings.length).toBeGreaterThan(0);
  });

  it('超出 GB/T 1800 覆盖范围(>3150mm)的观测被丢弃,不入桶,但计入 warning', () => {
    const obs = extractTolerances(answers([
      dim('diameter', 4550, '%%c4550%%p0.5'),
      dim('diameter', 900, '%%c900%%p0.1'),
    ]));
    const p = buildHabitProfile(obs);
    expect(p.totalObservations).toBe(2);           // 提取阶段两条都算观测
    expect(p.buckets.every((b) => b.segMax <= 3150)).toBe(true);
    expect(lookupHabit(p, 'diameter', 4550)).toBeNull();  // 超范围值本身不落桶
    expect(p.warnings.some((w) => w.includes('1 条观测超出 GB/T 1800 覆盖范围'))).toBe(true);
  });

  it('AutoCAD 堆叠场码非对称公差:场码壳内 %%c 归 diameter', () => {
    const obs = extractTolerances(answers([
      dim('linear', 60, '{\\A1;%%c<>{\\H0.7x;\\C2;\\S+0.1^ -0.2;}}'),   // 被 evaluator 误判 linear
      dim('linear', 80, '{\\A1;3-%%c<>{\\H0.7x;\\C2;\\S 0^ -0.5;}}'),
    ]));
    expect(obs).toHaveLength(2);
    expect(obs[0]).toMatchObject({ kind: 'diameter', sym: false, plus: 0.1, minus: 0.2 });
    expect(obs[0].spanMm).toBeCloseTo(0.3, 9);
    expect(obs[1]).toMatchObject({ kind: 'diameter', spanMm: 0.5 });
  });

  it('suspects 计数:含公差记号但未解析出观测', () => {
    const { obs, suspects } = extractTolerancesDetailed(answers([
      dim('linear', 50, '\\S+0.1^;'),          // 缺下偏差,不合法
    ]));
    expect(obs).toHaveLength(0);
    expect(suspects).toBe(1);
  });

  it('桶主形态非对称(symRatio<0.5)时补齐 asymPlusP50/asymMinusP50', () => {
    const obs = extractTolerances(answers([
      dim('linear', 100, '100\\S+0.5^ -0.2;'),
      dim('linear', 105, '105\\S+0.4^ -0.1;'),
      dim('linear', 110, '110\\S+0.6^ -0.3;'),
    ]));
    const p = buildHabitProfile(obs);
    const b = lookupHabit(p, 'linear', 100);
    expect(b).not.toBeNull();
    expect(b!.symRatio).toBe(0);
    expect(b!.asymPlusP50).toBeCloseTo(0.5, 6);
    expect(b!.asymMinusP50).toBeCloseTo(0.2, 6);
  });

  it('同号堆叠场码(公差带恒在公称之上,如 \\S+0.3^+0.1;)→ sameSign=true,spanMm 为代数差', () => {
    const obs = extractTolerances(answers([
      dim('linear', 100, '100\\S+0.3^+0.1;'),
    ]));
    expect(obs).toHaveLength(1);
    expect(obs[0]).toMatchObject({ kind: 'linear', sym: false, plus: 0.3, minus: 0.1, sameSign: true });
    expect(obs[0].spanMm).toBeCloseTo(0.2, 9);
  });

  it('桶内含同号堆叠观测 → asymSameSignCount 计数正确', () => {
    const obs = extractTolerances(answers([
      dim('linear', 100, '100\\S+0.3^+0.1;'),      // sameSign
      dim('linear', 105, '105\\S+0.5^ -0.2;'),       // 异号(常规)
      dim('linear', 110, '110\\S+0.4^+0.15;'),      // sameSign
    ]));
    const p = buildHabitProfile(obs);
    const b = lookupHabit(p, 'linear', 100);
    expect(b).not.toBeNull();
    expect(b!.symRatio).toBe(0);
    expect(b!.asymSameSignCount).toBe(2);
  });

  it('桶内无非对称观测时 asymPlusP50/asymMinusP50 不填', () => {
    const obs = extractTolerances(answers([
      dim('diameter', 900, '%%c900%%p0.1'),
      dim('diameter', 950, '%%c950%%p0.127'),
    ]));
    const p = buildHabitProfile(obs);
    const b = lookupHabit(p, 'diameter', 950);
    expect(b).not.toBeNull();
    expect(b!.asymPlusP50).toBeUndefined();
    expect(b!.asymMinusP50).toBeUndefined();
    expect(b!.asymSameSignCount).toBeUndefined();
  });
});
