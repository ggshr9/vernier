// 图模一致性审计单测:五桶分类 + 候选一对一消费 + 多类候选取 Δ 最小。
// 阈值与 feature-audit 同款:紧 0.06 / 松 max(1%|v|,0.5)。
import { describe, it, expect } from 'vitest';
import { auditConsistency } from '../../src/draft/consistency.js';
import type { FeatureReport } from '../../src/draft/semantics.js';
import type { AnswerSet } from '../../src/draft/evaluator.js';

const FEATURES = {
  revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
  steps: [
    { kind: 'cyl', rStart: 40, rEnd: 40, zStart: 0, zEnd: 40, faceId: 0 },
    { kind: 'cyl', rStart: 20, rEnd: 20, zStart: 40, zEnd: 100, faceId: 1 },
  ],
  bores: [{ kind: 'cyl', rStart: 8, rEnd: 8, zStart: 0, zEnd: 100, faceId: 2 }],
  holeGroups: [{ count: 6, diameter: 10, boltCircleDiameter: 60,
    center: [0, 0, 40], axisDir: [0, 0, 1], threadSpec: null, faceIds: [7] }],
  chamfers: [{ faceId: 3, size: 3, angleDeg: 45, atZ: 0 }],
  fillets: [],
} as unknown as FeatureReport;

const dim = (
  kind: string, value: number | null, raw: string, handle: string,
  valueSource?: 'text' | 'measurement',
) => ({ kind, value, raw, handle, viewCluster: 0, at: [0, 0], featureAnchor: [0, 0], valueSource }) as AnswerSet['dims'][number];
const answers = (dims: ReturnType<typeof dim>[]) => ({ dims }) as AnswerSet;

describe('draft/consistency: 五桶分类', () => {
  it('matched/drifted/orphan/unverifiable 各归各桶,handle 保留', () => {
    const r = auditConsistency(FEATURES, answers([
      dim('diameter', 80, '%%c80', 'H1'),         // = 2×40 → matched
      dim('diameter', 80.3, '%%c80.3', 'H2'),      // Δ0.3 ≤ max(0.8,0.5) 但 >0.06 → drifted(Ø40 台阶已被 H1 认领?见一对一用例——此处 H2 应配 Ø80 已被占,退孔径/BCD 不合 → 实际行为见下)
      dim('diameter', 200, '%%c200', 'H3'),        // 无任何候选在松容差内 → orphan
      dim('angular', 30, '30%%d', 'H4'),           // chamfer 角 45,Δ15 超松容差 → orphan(非 unverifiable:angular 有候选类)
      dim('leader', null, '6-%%c10', 'H5'),        // value null → unverifiable
    ]));
    expect(r.matched.map((m) => m.dim.handle)).toEqual(['H1']);
    expect(r.matched[0].delta).toBeLessThanOrEqual(0.06);
    // H2:Ø80 候选已被 H1 一对一消费,余下同 kind 候选(Ø40/Ø16/孔径10/BCD60)均超松容差 → orphan
    expect(r.orphans.map((o) => o.dim.handle).sort()).toEqual(['H2', 'H3', 'H4']);
    const h2 = r.orphans.find((o) => o.dim.handle === 'H2')!;
    expect(h2.nearest).not.toBeNull();             // 线索:最近候选 Ø80,Δ0.3
    expect(h2.nearest!.delta).toBeCloseTo(0.3, 9);
    expect(r.unverifiable.map((u) => u.dim.handle)).toEqual(['H5']);
    expect(r.summary.dims).toBe(5);
    expect(r.summary.verifiable).toBe(4);
  });

  it('drifted:候选未被占时,松容差内非精确值入漂移桶并报 Δ 与特征', () => {
    const r = auditConsistency(FEATURES, answers([
      dim('diameter', 80.3, '%%c80.3', 'H1'),      // 唯一直径尺寸 → 配 Ø80,Δ0.3 → drifted
      dim('linear', 100.2, '100.2', 'H6'),          // 总长 100,Δ0.2 ≤ max(1,0.5)=1,>0.06 → drifted
      dim('linear', 60, '60', 'H7'),                // 段长 60(z40→100)精确 → matched
    ]));
    expect(r.drifted.map((d) => d.dim.handle).sort()).toEqual(['H1', 'H6']);
    expect(r.drifted.find((d) => d.dim.handle === 'H1')!.delta).toBeCloseTo(0.3, 9);
    expect(r.matched.map((m) => m.dim.handle)).toEqual(['H7']);
  });

  it('多类候选取 Δ 最小:图上 Ø60 应配 BCD60 而非 Ø80/Ø40', () => {
    const r = auditConsistency(FEATURES, answers([dim('diameter', 60, '%%c60', 'H8')]));
    expect(r.matched).toHaveLength(1);
    expect(r.matched[0].candidate.source).toBe('bcd');
  });

  it('modelOnly:未被认领的 3D 简单特征如实列出', () => {
    const r = auditConsistency(FEATURES, answers([dim('diameter', 80, '%%c80', 'H1')]));
    expect(r.modelOnly.length).toBeGreaterThan(0);
    expect(r.modelOnly.some((m) => m.label.includes('16') || m.value === 16)).toBe(true); // Ø16 孔无人标
  });

  it('modelOnly 不被跨 kind 数值巧合误摘:段长40被认领,Ø40台阶仍在清单', () => {
    const f = {
      ...FEATURES,
      steps: [
        { kind: 'cyl', rStart: 20, rEnd: 20, zStart: 0, zEnd: 40, faceId: 0 },   // Ø40 台阶,段长 0→40 也是 40
        { kind: 'cyl', rStart: 40, rEnd: 40, zStart: 40, zEnd: 100, faceId: 1 },
      ],
      bores: [], holeGroups: [], chamfers: [], fillets: [],
    } as unknown as FeatureReport;
    const r = auditConsistency(f, answers([dim('linear', 40, '40', 'H1')]));  // 认领的是段长
    expect(r.matched).toHaveLength(1);
    expect(r.matched[0].candidate.source).toBe('segment');
    expect(r.modelOnly.some((m) => m.kind === 'diameter' && Math.abs(m.value - 40) < 1e-9)).toBe(true); // Ø40 没被误摘
  });

  it('unverifiable 第二分支:kind 超词汇表且 value 非空', () => {
    const r = auditConsistency(FEATURES, answers([dim('leader', 5, '5', 'L1')]));
    expect(r.unverifiable).toHaveLength(1);
    expect(r.unverifiable[0].reason).toContain('词汇表');
  });

  it('chamfer 不进 modelOnly(词汇表两侧对称)', () => {
    const r = auditConsistency(FEATURES, answers([]));
    expect(r.modelOnly.every((m) => m.kind !== 'chamfer')).toBe(true);
  });

  it('tie-breaker with epsilon: 方向相反的构造——严格按 Δ 排会配错对,容差平局走秩号才配对正确', () => {
    // 两个同 kind 候选,值差 5e-8(落在 TIE_EPS=1e-6 内):
    //   step0: value=40,          pos=10(zMid)
    //   step1: value=40.00000005, pos=30(zMid)
    // 两条答案尺寸故意让"Δ 最近候选"与"位置秩号应配候选"方向相反:
    //   HA: featureAnchor=[10] → 秩号应配 step0(pos10);但其值 40.00000004 离 step1(40.00000005)
    //       的 Δ(1e-8)比离 step0 的 Δ(4e-8)更近 —— 严格按 Δ 排会把 HA 错配给 step1。
    //   HB: featureAnchor=[30] → 秩号应配 step1(pos30);但其值 40.00000001 离 step0(40)
    //       的 Δ(1e-8)比离 step1 的 Δ(4e-8)更近 —— 严格按 Δ 排会把 HB 错配给 step0。
    // 只有把 1e-8/4e-8 级差异当"近似平局"、退回秩号决胜,才能配出 HA→step0、HB→step1
    // 的正确结果;若比较器退化为 `byDelta !== 0`(仅逐位相等才算平局),会把两条尺寸的
    // 配对方向整体配反(HA→step1、HB→step0)。
    const f = {
      ...FEATURES,
      steps: [
        { kind: 'cyl', rStart: 20, rEnd: 20, zStart: 0, zEnd: 20, faceId: 0 },                       // value=40, pos=10
        { kind: 'cyl', rStart: 20 + 2.5e-8, rEnd: 20 + 2.5e-8, zStart: 20, zEnd: 40, faceId: 1 },    // value=40.00000005, pos=30
      ],
      bores: [], holeGroups: [], chamfers: [], fillets: [],
    } as unknown as FeatureReport;

    const r = auditConsistency(f, {
      dims: [
        { kind: 'diameter', value: 40 + 4e-8, raw: 'DA', handle: 'HA', viewCluster: 0, at: [0, 0], featureAnchor: [10] },
        { kind: 'diameter', value: 40 + 1e-8, raw: 'DB', handle: 'HB', viewCluster: 0, at: [0, 0], featureAnchor: [30] },
      ],
    } as AnswerSet);

    const all = r.matched.concat(r.drifted);
    const ha = all.find((m) => m.dim.handle === 'HA');
    const hb = all.find((m) => m.dim.handle === 'HB');
    expect(ha).toBeDefined();
    expect(hb).toBeDefined();
    // HA 应配 step0(value=40,pos=10),而非 Δ 更近的 step1(40.00000005)
    expect(Math.abs(ha!.candidate.value - 40)).toBeLessThan(1e-9);
    expect(ha!.candidate.pos).toBe(10);
    // HB 应配 step1(value=40.00000005,pos=30),而非 Δ 更近的 step0(40)
    expect(Math.abs(hb!.candidate.value - 40.00000005)).toBeLessThan(1e-9);
    expect(hb!.candidate.pos).toBe(30);
  });

  it('U|angular 弧度 bug:valueSource=measurement(组码42,弧度)按弧度→度数换算后匹配 chamferAngle', () => {
    const r = auditConsistency(FEATURES, answers([
      dim('angular', 0.7853981633974483, '45', 'HU1', 'measurement'), // ≈45°,单位是弧度
    ]));
    expect(r.matched).toHaveLength(1);
    expect(r.matched[0].dim.handle).toBe('HU1');
    expect(r.matched[0].candidate.source).toBe('chamferAngle');
    // 报告里 dim.value 保持原始弧度值不变,normalizedValue 透明展示换算后的度数
    expect(r.matched[0].dim.value).toBeCloseTo(0.7853981633974483, 9);
    expect(r.matched[0].dim.normalizedValue).toBeCloseTo(45, 6);
  });

  it('U|angular 弧度 bug:valueSource=text 时值本就是度数,原样使用不误转', () => {
    const r = auditConsistency(FEATURES, answers([
      dim('angular', 45, '45%%d', 'HU2', 'text'),
    ]));
    expect(r.matched).toHaveLength(1);
    expect(r.matched[0].dim.handle).toBe('HU2');
    expect(r.matched[0].candidate.source).toBe('chamferAngle');
    expect(r.matched[0].dim.normalizedValue).toBeUndefined(); // text 来源不填 normalizedValue
  });

  it('K|富文本 %%c 误判:consistency 复用 habits.resolveKind,linear kind + raw 藏 %%c 按 diameter 匹配', () => {
    const r = auditConsistency(FEATURES, answers([
      dim('linear', 16, '{\\A1;%%c<>{\\H0.7x;\\C2;16}}', 'HK1'), // kind 被 evaluator 误判成 linear,raw 里藏着 %%c
    ]));
    expect(r.matched).toHaveLength(1);
    expect(r.matched[0].dim.handle).toBe('HK1');
    expect(r.matched[0].candidate.source).toBe('bore'); // 按 diameter 词汇表匹配到 Ø16 内孔,而非误当 linear 判 unverifiable/orphan
  });

  it('B|螺纹公称大径:HoleGroup.threadSpec=M12 时加候选公称大径,图上 Ø12 命中', () => {
    const f = {
      ...FEATURES,
      holeGroups: [{ count: 4, diameter: 10.2, boltCircleDiameter: 60,
        center: [0, 0, 40], axisDir: [0, 0, 1], threadSpec: 'M12', faceIds: [7] }],
    } as unknown as FeatureReport;
    const r = auditConsistency(f, answers([dim('diameter', 12, '%%c12', 'HB1')]));
    expect(r.matched).toHaveLength(1);
    expect(r.matched[0].dim.handle).toBe('HB1');
    expect(r.matched[0].candidate.source).toBe('threadNominal');
  });

  it('第六桶 nearMatches:holePlane Δ0.3(松容差内,超紧容差)→ nearMatches,非 drifted', () => {
    // 同 C 用例的最小模型:单台阶 bounds=[0,100],holeGroup 中心 z=40。
    // below=0(|40-0|=40),above 不存在(bounds 里没有 >40 的边界)——单候选。
    const f = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [{ kind: 'cyl', rStart: 20, rEnd: 20, zStart: 0, zEnd: 100, faceId: 0 }],
      bores: [],
      holeGroups: [{ count: 4, diameter: 8, boltCircleDiameter: 50,
        center: [0, 0, 40], axisDir: [0, 0, 1], threadSpec: null, faceIds: [1] }],
      chamfers: [],
      fillets: [],
    } as unknown as FeatureReport;
    // 图上标 40.3(候选值 40,Δ0.3):>EXACT_TOL(0.06),<=matchTol(40.3)=max(0.403,0.5)=0.5
    const r = auditConsistency(f, answers([dim('linear', 40.3, '40.3', 'HN1')]));
    expect(r.drifted).toHaveLength(0);
    expect(r.matched).toHaveLength(0);
    expect(r.nearMatches).toHaveLength(1);
    expect(r.nearMatches[0].dim.handle).toBe('HN1');
    expect(r.nearMatches[0].candidate.source).toBe('holePlane');
    expect(r.nearMatches[0].delta).toBeCloseTo(0.3, 9);
    expect(r.summary.nearMatches).toBe(1);
    // nearMatches 不计入 matchRatio 分子
    expect(r.summary.matched).toBe(0);
  });

  it('第六桶分级:holePlane Δ0.04(≤EXACT_TOL)仍 matched,bit 级命中不因来源降级', () => {
    const f = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [{ kind: 'cyl', rStart: 20, rEnd: 20, zStart: 0, zEnd: 100, faceId: 0 }],
      bores: [],
      holeGroups: [{ count: 4, diameter: 8, boltCircleDiameter: 50,
        center: [0, 0, 40], axisDir: [0, 0, 1], threadSpec: null, faceIds: [1] }],
      chamfers: [],
      fillets: [],
    } as unknown as FeatureReport;
    const r = auditConsistency(f, answers([dim('linear', 40.04, '40.04', 'HN2')]));
    expect(r.matched).toHaveLength(1);
    expect(r.matched[0].dim.handle).toBe('HN2');
    expect(r.matched[0].candidate.source).toBe('holePlane');
    expect(r.nearMatches).toHaveLength(0);
  });

  it('第六桶分级不外溢:精确源(非 holePlane)Δ0.3 仍归 drifted,不降级进 nearMatches', () => {
    // 复用既有 FEATURES:唯一直径尺寸 → 配 Ø80(source=step),Δ0.3
    const r = auditConsistency(FEATURES, answers([dim('diameter', 80.3, '%%c80.3', 'HN3')]));
    expect(r.drifted).toHaveLength(1);
    expect(r.drifted[0].dim.handle).toBe('HN3');
    expect(r.drifted[0].candidate.source).toBe('step');
    expect(r.nearMatches).toHaveLength(0); // 精确源不落入 nearMatches
  });

  // B|远边界精确配对:holePlane 恢复"孔组×全部边界"完整候选集(收回上一轮收紧
  // 误杀的召回,如真图审计里的 112EB Δ0.017),但非 zH 两侧最近的远边界候选加
  // farBoundary 标记,配对时只放行 Δ≤EXACT_TOL 的精确命中,松容差内的远边界
  // 组合(蒙中漏洞的高危来源)不重开。
  describe('B|远边界精确配对', () => {
    // 共用三段边界模型:两段台阶 → bounds=[0,50,100]。holeGroup 中心 z=30:
    //   近边界(zH 两侧最近各 1 条):below=0(值30)、above=50(值20)。
    //   远边界(其余):100(值70)——farBoundary=true。
    const f = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [
        { kind: 'cyl', rStart: 20, rEnd: 20, zStart: 0, zEnd: 50, faceId: 0 },
        { kind: 'cyl', rStart: 25, rEnd: 25, zStart: 50, zEnd: 100, faceId: 1 },
      ],
      bores: [],
      holeGroups: [{ count: 4, diameter: 8, boltCircleDiameter: 50,
        center: [0, 0, 30], axisDir: [0, 0, 1], threadSpec: null, faceIds: [2] }],
      chamfers: [],
      fillets: [],
    } as unknown as FeatureReport;

    it('远边界 Δ0.02(≤EXACT_TOL)→ matched:精确命中收回', () => {
      // 边界100 生成候选值70(farBoundary),与本尺寸 Δ=0.02 精确命中。
      const r = auditConsistency(f, answers([dim('linear', 70.02, '70.02', 'HT1')]));
      expect(r.matched).toHaveLength(1);
      expect(r.matched[0].dim.handle).toBe('HT1');
      expect(r.matched[0].candidate.source).toBe('holePlane');
      expect(r.matched[0].candidate.farBoundary).toBe(true);
      expect(r.matched[0].delta).toBeCloseTo(0.02, 9);
    });

    it('远边界 Δ0.3(>EXACT_TOL,松容差内)→ 不配对,落 orphan(蒙中漏洞不重开)', () => {
      // Δ0.3 本在 matchTol(70.3)=max(0.703,0.5)=0.703 松容差内,但 farBoundary
      // 候选只放行紧容差配对,这条组合被跳过;其余 linear 候选(段长50/50、
      // 总长100、holePlane近边界值30/20)离 70.3 甚远,不会顶上。
      const r = auditConsistency(f, answers([dim('linear', 70.3, '70.3', 'HT2')]));
      expect(r.matched.some((m) => m.dim.handle === 'HT2')).toBe(false);
      expect(r.drifted.some((m) => m.dim.handle === 'HT2')).toBe(false);
      expect(r.nearMatches.some((m) => m.dim.handle === 'HT2')).toBe(false);
      const orphan = r.orphans.find((o) => o.dim.handle === 'HT2');
      expect(orphan).toBeDefined();
    });

    it('近边界 Δ0.3(松容差内)→ nearMatches:近边界不受远边界闸门约束', () => {
      // below=0 → 候选值30(非 farBoundary),Δ0.3 在 matchTol(30.3)=0.5 内,
      // holePlane 本身仍是 DERIVED_SOURCES,松容差内降级 nearMatches(非漂移证据)。
      const r = auditConsistency(f, answers([dim('linear', 30.3, '30.3', 'HT3')]));
      expect(r.nearMatches).toHaveLength(1);
      expect(r.nearMatches[0].dim.handle).toBe('HT3');
      expect(r.nearMatches[0].candidate.source).toBe('holePlane');
      expect(r.nearMatches[0].candidate.farBoundary).toBeUndefined();
      expect(r.nearMatches[0].delta).toBeCloseTo(0.3, 9);
    });
  });

  // A|方案甲:倒角 approx 标记分级(照 fillets[].approxRadius 先例)。
  // chamferAngle 候选带上 Candidate.approx(来自 semantics.ts Chamfer.approx),
  // 分桶判定 `DERIVED_SOURCES.has(source) || candidate.approx === true`——
  // 只标记这一条候选,不把 chamferAngle 整个 source 降级:邻接完整、能借到
  // 邻接边界的精确倒角(approx 未置位)仍是精确源,松容差内的偏差仍归 drifted。
  describe('A|倒角 approx 分级', () => {
    it('approx 倒角 Δ0.11(松容差内,超紧容差)→ nearMatches,非漂移证据', () => {
      const f = {
        ...FEATURES,
        chamfers: [{ faceId: 3, size: 3, angleDeg: 45.11, atZ: 0, approx: true }],
      } as unknown as FeatureReport;
      const r = auditConsistency(f, answers([dim('angular', 45, '45%%d', 'HA1', 'text')]));
      expect(r.drifted).toHaveLength(0);
      expect(r.matched).toHaveLength(0);
      expect(r.nearMatches).toHaveLength(1);
      expect(r.nearMatches[0].dim.handle).toBe('HA1');
      expect(r.nearMatches[0].candidate.source).toBe('chamferAngle');
      expect(r.nearMatches[0].delta).toBeCloseTo(0.11, 6);
    });

    it('非 approx 倒角 Δ0.11(同款 Δ)→ drifted,精确源不外溢降级', () => {
      const f = {
        ...FEATURES,
        chamfers: [{ faceId: 3, size: 3, angleDeg: 45.11, atZ: 0 }], // 无 approx 字段
      } as unknown as FeatureReport;
      const r = auditConsistency(f, answers([dim('angular', 45, '45%%d', 'HA2', 'text')]));
      expect(r.nearMatches).toHaveLength(0);
      expect(r.matched).toHaveLength(0);
      expect(r.drifted).toHaveLength(1);
      expect(r.drifted[0].dim.handle).toBe('HA2');
      expect(r.drifted[0].candidate.source).toBe('chamferAngle');
      expect(r.drifted[0].delta).toBeCloseTo(0.11, 6);
    });
  });

  it('C|孔组轴向定位:holeGroup 中心 z=40、边界含 0,轴向距离候选 40 命中 holePlane', () => {
    // 专用小模型:只有单一台阶(bounds=[0,100]),避免 segment/total 恰好也等于 40
    // 造成候选歧义——孤立验证 holePlane 这条新候选路径本身。
    const f = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [{ kind: 'cyl', rStart: 20, rEnd: 20, zStart: 0, zEnd: 100, faceId: 0 }],
      bores: [],
      holeGroups: [{ count: 4, diameter: 8, boltCircleDiameter: 50,
        center: [0, 0, 40], axisDir: [0, 0, 1], threadSpec: null, faceIds: [1] }],
      chamfers: [],
      fillets: [],
    } as unknown as FeatureReport;
    const r = auditConsistency(f, answers([dim('linear', 40, '40', 'HC1')]));
    expect(r.matched).toHaveLength(1);
    expect(r.matched[0].dim.handle).toBe('HC1');
    expect(r.matched[0].candidate.source).toBe('holePlane');
    expect(r.matched[0].delta).toBeCloseTo(0, 9);
  });
});
