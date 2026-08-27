// P1c 验收口径(方案 A)单测:feature-audit.ts 的枚举(enumerateSimpleFeatures)
// 与匹配/度量(auditDimensioning)。两条主线:
//   1. 手工构造 FeatureReport(cone/chamfer/小圆角/无回转轴等边界情形)—— 验证
//      simpleFeatures/excluded 的分桶逻辑,以及匹配的容差/kind 映射/chamfer
//      文字提取细节。
//   2. 金标 flanged-shaft 全闭环(真实 STEP → analyzeFeatures → generateGoldDxf
//      → annotateDrawing → extractAnswers(产物)→ auditDimensioning):flanged-shaft
//      无 cone/chamfer/fillet(见 semantics.test.ts/annotate.test.ts 注释),只
//      验证 diameter/holeGroup/length 三类的完整度+正确率+过度标注比。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../../src/geometry/client.js';
import { analyzeFeatures } from '../../src/draft/semantics.js';
import type { FeatureReport } from '../../src/draft/semantics.js';
import { generateGoldDxf } from '../../src/draft/synthetic.js';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { extractAnswers } from '../../src/draft/evaluator.js';
import type { AnswerSet } from '../../src/draft/evaluator.js';
import { locateSidecar } from '../../src/draft/sidecar.js';
import { annotateDrawing } from '../../src/draft/annotate.js';
import { enumerateSimpleFeatures, auditDimensioning } from '../../src/draft/feature-audit.js';

const fx = (f: string) => path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/generated', f);

const hasEzdxf = (() => {
  try {
    locateSidecar();
    return true;
  } catch {
    return false;
  }
})();

function emptyAnswerSet(): AnswerSet {
  return { dims: [], clusters: [] };
}

/** 手工构造一个带 cone 段的 FeatureReport(flanged-shaft 无 cone,见文件头注释,
 * 需要单独构造来验证 excluded 逻辑)。 */
function featuresWithCone(): FeatureReport {
  return {
    revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
    steps: [
      { kind: 'cyl', rStart: 10, rEnd: 10, zStart: 0, zEnd: 20, faceId: 1 },
      { kind: 'cone', rStart: 15, rEnd: 15, zStart: 20, zEnd: 40, faceId: 2 },
      { kind: 'cyl', rStart: 20, rEnd: 20, zStart: 40, zEnd: 60, faceId: 3 },
    ],
    bores: [],
    holeGroups: [],
    chamfers: [],
    fillets: [],
  };
}

describe('draft/feature-audit: enumerateSimpleFeatures', () => {
  it('cone 段进 excluded(reason 含"锥面"),不进 simpleFeatures;两个 cyl 段各出一条 diameter', () => {
    const { simpleFeatures, excluded } = enumerateSimpleFeatures(featuresWithCone());

    const diameters = simpleFeatures.filter((f) => f.kind === 'diameter');
    expect(diameters).toHaveLength(2);
    expect(diameters.map((d) => d.value).sort((a, b) => a - b)).toEqual([20, 40]);
    expect(simpleFeatures.some((f) => f.faceId === 2)).toBe(false); // cone faceId=2 不应出现在简单集

    expect(excluded).toHaveLength(1);
    expect(excluded[0].reason).toContain('锥面');
    expect(excluded[0].label).toContain('faceId=2');
  });

  it('轴向长度:3 段(2 台阶 + 1 cone)→ boundaries 4 个 → 3 条相邻段长', () => {
    const { simpleFeatures } = enumerateSimpleFeatures(featuresWithCone());
    const lengths = simpleFeatures.filter((f) => f.kind === 'length');
    expect(lengths).toHaveLength(3);
    expect(lengths.map((l) => l.value)).toEqual([20, 20, 20]);
  });

  it('孔组 → 一条 holeGroup,value=boltCircleDiameter,label 含 count×threadSpec', () => {
    const features: FeatureReport = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [],
      bores: [],
      holeGroups: [
        {
          count: 6,
          diameter: 8.5,
          boltCircleDiameter: 95,
          center: [0, 0, 0],
          axisDir: [0, 0, 1],
          threadSpec: 'M10',
          faceIds: [1, 2, 3, 4, 5, 6],
        },
      ],
      chamfers: [],
      fillets: [],
    };
    const { simpleFeatures } = enumerateSimpleFeatures(features);
    expect(simpleFeatures).toHaveLength(1);
    expect(simpleFeatures[0].kind).toBe('holeGroup');
    expect(simpleFeatures[0].value).toBe(95);
    expect(simpleFeatures[0].label).toContain('6');
    expect(simpleFeatures[0].label).toContain('M10');
  });

  it('倒角 → 一条 chamfer,value=size', () => {
    const features: FeatureReport = {
      revolution: null,
      steps: [],
      bores: [],
      holeGroups: [],
      chamfers: [{ faceId: 9, size: 3, angleDeg: 45, atZ: 10 }],
      fillets: [],
    };
    const { simpleFeatures } = enumerateSimpleFeatures(features);
    expect(simpleFeatures).toEqual([{ kind: 'chamfer', value: 3, label: expect.stringContaining('size=3'), faceId: 9 }]);
  });

  it('圆角 r>=5 且有回转轴 → radius;r<5 → excluded;无回转轴时全部 excluded', () => {
    const withAxis: FeatureReport = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [],
      bores: [],
      holeGroups: [],
      chamfers: [],
      fillets: [
        { faceId: 1, radius: 6, atZ: 5 },
        { faceId: 2, radius: 2, atZ: 15 },
      ],
    };
    const r1 = enumerateSimpleFeatures(withAxis);
    expect(r1.simpleFeatures).toEqual([{ kind: 'radius', value: 6, label: expect.any(String), faceId: 1 }]);
    expect(r1.excluded).toHaveLength(1);
    expect(r1.excluded[0].label).toContain('faceId=2');

    const noAxis: FeatureReport = { ...withAxis, revolution: null };
    const r2 = enumerateSimpleFeatures(noAxis);
    expect(r2.simpleFeatures).toHaveLength(0);
    expect(r2.excluded).toHaveLength(2);
    expect(r2.excluded.every((e) => e.reason.includes('回转轴'))).toBe(true);
  });
});

describe('draft/feature-audit: auditDimensioning 匹配/度量', () => {
  it('空 outputAnswers:completeness=0,correctness=1(空分母 vacuous),missing=全部', () => {
    const result = auditDimensioning(featuresWithCone(), emptyAnswerSet());
    expect(result.completeness).toBe(0);
    expect(result.correctness).toBe(1);
    expect(result.missing.length).toBe(result.simpleFeatures.length);
    expect(result.dimensioned).toHaveLength(0);
  });

  it('cyl 直径在容差内被匹配为 dimensioned,值差在 EXACT_TOL 内判精确对', () => {
    const features: FeatureReport = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [{ kind: 'cyl', rStart: 10, rEnd: 10, zStart: 0, zEnd: 20, faceId: 1 }],
      bores: [],
      holeGroups: [],
      chamfers: [],
      fillets: [],
    };
    // 单个 cyl 段同时枚举出 1 条 diameter(值 20)+ 1 条 length(唯一边界对
    // 0-20,值 20)——两条都提供匹配候选,验证 completeness=1 覆盖两类。
    const output: AnswerSet = {
      clusters: [],
      dims: [
        { kind: 'diameter', value: 20, raw: '%%c20', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0] },
        { kind: 'linear', value: 20, raw: '20', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0] },
      ],
    };
    const result = auditDimensioning(features, output);
    expect(result.completeness).toBe(1);
    expect(result.correctness).toBe(1);
    expect(result.dimensioned).toHaveLength(2);
    expect(result.missing).toHaveLength(0);
  });

  it('孔组按 diameter kind + BCD 值匹配(孔组编码对齐规则的产物形态)', () => {
    const features: FeatureReport = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [],
      bores: [],
      holeGroups: [
        {
          count: 6,
          diameter: 8.5,
          boltCircleDiameter: 95,
          center: [0, 0, 0],
          axisDir: [0, 0, 1],
          threadSpec: 'M10',
          faceIds: [1, 2, 3, 4, 5, 6],
        },
      ],
      chamfers: [],
      fillets: [],
    };
    const output: AnswerSet = {
      clusters: [],
      dims: [{ kind: 'diameter', value: 95, raw: '%%c95 6-M10', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0] }],
    };
    const result = auditDimensioning(features, output);
    expect(result.completeness).toBe(1);
    expect(result.dimensioned[0].kind).toBe('holeGroup');
  });

  it('倒角:AnswerDim.value=null 时从 raw 文字("{size}x45%%d",ASCII x)提取 size 匹配成功', () => {
    const features: FeatureReport = {
      revolution: null,
      steps: [],
      bores: [],
      holeGroups: [],
      chamfers: [{ faceId: 9, size: 3, angleDeg: 45, atZ: 10 }],
      fillets: [],
    };
    // 模拟 extractAnswers 对真实产物 DXF 的回读结果:parseDimText 对 "3x45%%d"
    // 按设计返回 null(见 evaluator.ts 文件头注释),kind 归 'leader'。dim-planner.ts
    // 规则 4 现用 ASCII "x"(P1 修复:Unicode 全角乘号 "×" 经 legacy DXF 单字节
    // codepage 往返会损坏成 U+FFFD,见 dim-planner.ts 规则 4 头注释)。
    const output: AnswerSet = {
      clusters: [],
      dims: [{ kind: 'leader', value: null, raw: '3x45%%d', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0] }],
    };
    const result = auditDimensioning(features, output);
    expect(result.completeness).toBe(1);
    expect(result.correctness).toBe(1);
  });

  it('倒角:raw 文字用旧的 Unicode 全角乘号 "×"(非当前 dim-planner 输出格式)不会被误提取', () => {
    const features: FeatureReport = {
      revolution: null,
      steps: [],
      bores: [],
      holeGroups: [],
      chamfers: [{ faceId: 9, size: 3, angleDeg: 45, atZ: 10 }],
      fillets: [],
    };
    const output: AnswerSet = {
      clusters: [],
      dims: [{ kind: 'leader', value: null, raw: '3×45%%d', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0] }],
    };
    const result = auditDimensioning(features, output);
    // extractChamferSize 现只认 ASCII "x" 分隔符——旧的 Unicode "×" 提取不到,
    // 判 missing(诚实反映"这条不是我们当前格式写出的",不做双写兼容)。
    expect(result.missing).toHaveLength(1);
  });

  it('倒角:raw 文字不含预期格式时判 missing(不会误提取)', () => {
    const features: FeatureReport = {
      revolution: null,
      steps: [],
      bores: [],
      holeGroups: [],
      chamfers: [{ faceId: 9, size: 3, angleDeg: 45, atZ: 10 }],
      fillets: [],
    };
    const output: AnswerSet = {
      clusters: [],
      dims: [{ kind: 'leader', value: null, raw: '技术要求:全部倒角未注', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0] }],
    };
    const result = auditDimensioning(features, output);
    expect(result.completeness).toBe(0);
    expect(result.missing).toHaveLength(1);
  });

  it('值超容差:判 missing 而非 dimensioned(不允许"矬子里拔将军"式硬凑)', () => {
    const features: FeatureReport = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [{ kind: 'cyl', rStart: 10, rEnd: 10, zStart: 0, zEnd: 20, faceId: 1 }],
      bores: [],
      holeGroups: [],
      chamfers: [],
      fillets: [],
    };
    // 该 features 同时枚举出 1 条 diameter(值 20)+ 1 条 length(值 20);
    // 只给一条值超容差的 diameter 候选(30,差值 10 > matchTol(20)=0.5),
    // length 无任何候选——两条应都判 missing。
    const output: AnswerSet = {
      clusters: [],
      dims: [{ kind: 'diameter', value: 30, raw: '%%c30', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0] }],
    };
    const result = auditDimensioning(features, output);
    expect(result.completeness).toBe(0);
    expect(result.dimensioned).toHaveLength(0);
    expect(result.missing).toHaveLength(2);
    expect(result.missing.some((m) => m.kind === 'diameter')).toBe(true);
    expect(result.missing.some((m) => m.kind === 'length')).toBe(true);
  });

  it('overDimensionRatio = 输出总标注数 / simpleFeatures 总数', () => {
    const features: FeatureReport = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [{ kind: 'cyl', rStart: 10, rEnd: 10, zStart: 0, zEnd: 20, faceId: 1 }],
      bores: [],
      holeGroups: [],
      chamfers: [],
      fillets: [],
    };
    // simpleFeatures = [diameter(20)](length 需要 >=2 boundaries,单段只有 1 个
    // 独立段长——boundaries=[0,20],length 条数 = boundaries.length-1 = 1)。
    const output: AnswerSet = {
      clusters: [],
      dims: [
        { kind: 'diameter', value: 20, raw: '%%c20', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0] },
        { kind: 'linear', value: 20, raw: '20', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0] },
        { kind: 'linear', value: 20, raw: '20', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0] },
      ],
    };
    const result = auditDimensioning(features, output);
    expect(result.simpleFeatures).toHaveLength(2); // 1 diameter + 1 length
    expect(result.overDimensionRatio).toBe(3 / 2);
  });
});

async function flangedShaftFeatures(client: GeometryClient, tmp: string): Promise<FeatureReport> {
  const s = await client.importModel(fx('flanged-shaft.step'), 50e6);
  const glb = path.join(tmp, `${s.modelId}.glb`);
  const r = await client.tessellate(s.modelId, glb);
  return analyzeFeatures(r.faces);
}

describe.skipIf(!hasEzdxf)('draft/feature-audit: 金标 flanged-shaft 全闭环(方案 A 度量)', () => {
  const client = new GeometryClient();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-feature-audit-'));
  afterAll(() => {
    client.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it(
    '3 直径 + 1 孔组 + 3 段长(3 台阶→boundaries 4 个→3 条相邻段长)全部标到;correctness=1.0;excluded 为空(flanged-shaft 无 cone/小圆角)',
    async () => {
      const features = await flangedShaftFeatures(client, tmp);
      const dxfPath = path.join(tmp, 'flanged-shaft-unannotated.dxf');
      fs.writeFileSync(dxfPath, generateGoldDxf(features, { scale: 0.5 }));
      const outPath = path.join(tmp, 'flanged-shaft-annotated.dxf');

      await annotateDrawing(features, dxfPath, outPath);
      const candidate = extractAnswers(parseDxf(fs.readFileSync(outPath)));

      const result = auditDimensioning(features, candidate);

      // eslint-disable-next-line no-console
      console.log(
        `[feature-audit 金标] completeness=${result.completeness.toFixed(3)} correctness=${result.correctness.toFixed(3)} ` +
          `overDimensionRatio=${result.overDimensionRatio.toFixed(2)} simpleFeatures=${result.simpleFeatures.length} ` +
          `missing=${result.missing.length} excluded=${result.excluded.length}`,
      );

      expect(result.simpleFeatures.length).toBe(7); // 3 diameter + 1 holeGroup + 3 length
      expect(result.excluded).toHaveLength(0); // 无 cone、无 fillet、有回转轴
      expect(result.correctness).toBe(1); // 没有"标错值"的情形

      // P1c bug 修复(见 dim-planner.ts planHoleGroupDiameter 头注释 + 报告
      // p1c-fix-report.md):此前把孔组分布圆直径写成 "%%c{BCD} {count}-{spec}"
      // (如 "%%c95 6-M10"),parseDimText 拒绝解析复合尾巴(设计如此,规避
      // "55-M20" 这类反例)导致回退到 ezdxf measurement 判 missing;同时
      // diameter_linear 缺 angle 字段,任意方向的弦被 ezdxf 按水平投影腰斩,
      // measurement 本身也不对。现文字改纯 "%%c{BCD}"(孔数/规格已由规则 3
      // 的 leader 独立表达)+ 显式传 angle,BCD 值可被正确量测且解析,不再 missing。
      expect(result.missing).toHaveLength(0);
      expect(result.completeness).toBe(1);

      expect(result.overDimensionRatio).toBeCloseTo(candidate.dims.length / result.simpleFeatures.length, 6);
      // >1 但收敛后应远小于旧多基准并联时期:总长(简单集不含,只含相邻链式段)+
      // 孔组引线(leader)+ 孔间距角(angular)都是简单集未覆盖的"额外但合理"的
      // 标注,不是冗余(P1c 收敛去掉的是"同一段从两个基准各标一遍"那部分)。
      expect(result.overDimensionRatio).toBeGreaterThan(1);
      expect(result.overDimensionRatio).toBeLessThan(1.6);
    },
    30_000,
  );
});
