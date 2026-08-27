// view-cluster.ts 的分类部分:用 synthetic.generateGoldDxf 从手工 FeatureReport
// (3 段同心台阶,轴向视图必得 ≥3 同心圆;无需 GeometryClient/STEP,保持本文件
// 轻量快速)产出金标 DXF → clusterViews → 断言两簇、axial 簇同心圆序列、
// section 簇线段为主且分类正确。P1b Task 2/3(view-match.ts 的配准逻辑)将
// 追加到本文件。

import { describe, it, expect } from 'vitest';
import { generateGoldDxf } from '../../src/draft/synthetic.js';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { clusterViews } from '../../src/draft/view-cluster.js';
import type { ViewRegion, ViewSegment } from '../../src/draft/view-cluster.js';
import { matchAxialView, matchSectionView, matchViews, anchorSectionView, sectionPoint } from '../../src/draft/view-match.js';
import type { AxialMatch, SectionMatch, SectionAnchor } from '../../src/draft/view-match.js';
import type { FeatureReport } from '../../src/draft/semantics.js';
import { mk } from './dxf-fixtures.js';

// 3 段同轴台阶(法兰状:粗→中→细),圆心均在原点——轴向视图应得到 3 个同心圆
// (半径 60/40/20),满足 AXIAL_MIN_CONCENTRIC=3 的分类阈值。无孔组/无内孔,
// 保持两簇几何最简(轴向同心圆簇 + 剖视折线簇),不依赖 GeometryClient。
const THREE_STEP_SHAFT: FeatureReport = {
  revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
  steps: [
    { kind: 'cyl', rStart: 60, rEnd: 60, zStart: 0, zEnd: 30, faceId: 0 },
    { kind: 'cyl', rStart: 40, rEnd: 40, zStart: 30, zEnd: 60, faceId: 1 },
    { kind: 'cyl', rStart: 20, rEnd: 20, zStart: 60, zEnd: 90, faceId: 2 },
  ],
  bores: [],
  holeGroups: [],
  chamfers: [],
  fillets: [],
};

describe('view-cluster: clusterViews 分类(axial/section/other)', () => {
  it('金标 DXF(3 段同轴台阶)聚成 2 簇:axial 有 3 个同心圆且 kind===axial,section 线段为主且 kind===section', () => {
    const doc = parseDxf(generateGoldDxf(THREE_STEP_SHAFT, { scale: 1 }));
    const regions = clusterViews(doc);

    expect(regions).toHaveLength(2);

    const axial = regions.find((r) => r.circles.length >= 3);
    const section = regions.find((r) => r !== axial);
    expect(axial).toBeDefined();
    expect(section).toBeDefined();

    // axial: 3 个同心圆(圆心重合于原点),半径与 3 段台阶一一对应
    expect(axial!.circles).toHaveLength(3);
    for (const c of axial!.circles) {
      expect(c.cx).toBeCloseTo(0, 6);
      expect(c.cy).toBeCloseTo(0, 6);
    }
    expect(axial!.circles.map((c) => c.r).sort((a, b) => a - b)).toEqual([20, 40, 60]);
    expect(axial!.kind).toBe('axial');

    // section: 无圆,线段为主(LWPOLYLINE 展开的折线边),且分类为 section
    expect(section!.circles).toHaveLength(0);
    expect(section!.segments.length).toBeGreaterThan(0);
    expect(section!.kind).toBe('section');
  });

  it('单一同心圆(<3)不构成 axial;仅 1 段台阶时轴向簇分类为 other', () => {
    const singleStep: FeatureReport = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [{ kind: 'cyl', rStart: 30, rEnd: 30, zStart: 0, zEnd: 50, faceId: 0 }],
      bores: [],
      holeGroups: [],
      chamfers: [],
      fillets: [],
    };
    const doc = parseDxf(generateGoldDxf(singleStep, { scale: 1 }));
    const regions = clusterViews(doc);
    expect(regions).toHaveLength(2);

    const axial = regions.find((r) => r.circles.length > 0);
    expect(axial).toBeDefined();
    expect(axial!.circles).toHaveLength(1);
    expect(axial!.kind).toBe('other'); // 同心圆数 1 < AXIAL_MIN_CONCENTRIC(3)
  });

  it('ViewRegion.id 按包围盒左下角排序(与 evaluator 聚类下标语义一致)', () => {
    const doc = parseDxf(generateGoldDxf(THREE_STEP_SHAFT, { scale: 1 }));
    const regions = clusterViews(doc);
    const sorted = [...regions].sort((a, b) => a.bbox[0] - b.bbox[0] || a.bbox[1] - b.bbox[1]);
    expect(regions.map((r) => r.id)).toEqual(sorted.map((r) => r.id));
    regions.forEach((r, idx) => expect(r.id).toBe(idx));
  });

  it('section 复杂度下限:单线段簇与小杂簇(矩形 4 边)均判 other,不被"镜像自对称"骗过', () => {
    // 三簇手工 DXF:
    //   A(原点):2 段台阶镜像的闭合折线,8 条边、水平对称、跨度大 → 唯一合格的 section;
    //   B(500,0 附近):孤立单条水平线——单线段镜像等于自身,旧实现恒判 section 的退化反例;
    //   C(500,300 附近):小矩形(4 边,完美对称)——线段数 < 8,复杂度门槛拦下。
    const doc = parseDxf(
      Buffer.from(
        mk([
          [0, 'SECTION'], [2, 'HEADER'],
          [9, '$ACADVER'], [1, 'AC1015'],
          [9, '$HANDSEED'], [5, 'FFFF'],
          [0, 'ENDSEC'],
          [0, 'SECTION'], [2, 'ENTITIES'],
          // A: 闭合折线(0,20)(50,20)(50,40)(100,40)(100,-40)(50,-40)(50,-20)(0,-20)
          [0, 'LWPOLYLINE'], [5, 'A1'], [8, '0'], [90, '8'], [70, '1'],
          [10, '0'], [20, '20'], [10, '50'], [20, '20'], [10, '50'], [20, '40'], [10, '100'], [20, '40'],
          [10, '100'], [20, '-40'], [10, '50'], [20, '-40'], [10, '50'], [20, '-20'], [10, '0'], [20, '-20'],
          // B: 孤立单线
          [0, 'LINE'], [5, 'B1'], [8, '0'], [10, '500'], [20, '0'], [11, '540'], [21, '0'],
          // C: 小矩形(闭合,4 边)
          [0, 'LWPOLYLINE'], [5, 'C1'], [8, '0'], [90, '4'], [70, '1'],
          [10, '500'], [20, '300'], [10, '520'], [20, '300'], [10, '520'], [20, '315'], [10, '500'], [20, '315'],
          [0, 'ENDSEC'], [0, 'EOF'],
        ]),
        'ascii',
      ),
    );
    const regions = clusterViews(doc);
    expect(regions).toHaveLength(3);

    const main = regions.find((r) => r.segments.length === 8)!;
    const loneLine = regions.find((r) => r.segments.length === 1)!;
    const smallRect = regions.find((r) => r.segments.length === 4)!;
    expect(main).toBeDefined();
    expect(loneLine).toBeDefined();
    expect(smallRect).toBeDefined();

    expect(main.kind).toBe('section'); // 8 边 + 两轴跨度足够 + 水平镜像对称
    expect(loneLine.kind).toBe('other'); // 单线段:数量与零跨度双重不合格
    expect(smallRect.kind).toBe('other'); // 4 边 < 8:复杂度门槛拦下
  });

  it('零扫程 ARC(a1≈a2)不计入 circles;显式全周写法(|a2−a1|≈360)计入', () => {
    const doc = parseDxf(
      Buffer.from(
        mk([
          [0, 'SECTION'], [2, 'HEADER'],
          [9, '$ACADVER'], [1, 'AC1015'],
          [9, '$HANDSEED'], [5, 'FFFF'],
          [0, 'ENDSEC'],
          [0, 'SECTION'], [2, 'ENTITIES'],
          [0, 'ARC'], [5, 'A1'], [8, '0'], [10, '0'], [20, '0'], [40, '10'], [50, '0'], [51, '360'],
          [0, 'ARC'], [5, 'A2'], [8, '0'], [10, '0'], [20, '0'], [40, '20'], [50, '90'], [51, '90'],
          [0, 'ENDSEC'], [0, 'EOF'],
        ]),
        'ascii',
      ),
    );
    const regions = clusterViews(doc);
    expect(regions).toHaveLength(1);
    expect(regions[0].circles).toHaveLength(1); // 只有显式全周的 r=10 弧
    expect(regions[0].circles[0].r).toBe(10);
  });
});

// ==================== Task 2: matchAxialView(直径序列 RANSAC) ====================
//
// 4 段同轴台阶(半径 60/45/30/15)——最初专供"错模型"测试:纯比率门槛(命中率
// < 30% → null)下,RANSAC 假设 (R_i,D_j) 自身必然命中(hits ≥1 恒成立),|R|=3 时
// 命中率下界 33.3% ≥ 30% 构成"永不 null"死区,只有 |R|=4(下界 25%)才能触发。
// 审查修复后门槛改为 hits >= max(2, ceil(0.3×|R|)),绝对下限 2 消掉死区——3 段
// 版本的错模型用例(见下)与本 4 段用例并存,分别验证"死区已消"与原判据。
const FOUR_STEP_SHAFT: FeatureReport = {
  revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
  steps: [
    { kind: 'cyl', rStart: 60, rEnd: 60, zStart: 0, zEnd: 20, faceId: 0 },
    { kind: 'cyl', rStart: 45, rEnd: 45, zStart: 20, zEnd: 40, faceId: 1 },
    { kind: 'cyl', rStart: 30, rEnd: 30, zStart: 40, zEnd: 60, faceId: 2 },
    { kind: 'cyl', rStart: 15, rEnd: 15, zStart: 60, zEnd: 80, faceId: 3 },
  ],
  bores: [],
  holeGroups: [],
  chamfers: [],
  fillets: [],
};

// THREE_STEP_SHAFT + 4 孔均布孔组(分布圆半径 50,与三段台阶半径 60/40/20 均不重合,
// 避免孔阵候选半径 boltCircleDiameter/2 与台阶候选混叠而制造歧义)——专供孔阵转角测试。
const THREE_STEP_WITH_HOLES: FeatureReport = {
  revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
  steps: [
    { kind: 'cyl', rStart: 60, rEnd: 60, zStart: 0, zEnd: 30, faceId: 0 },
    { kind: 'cyl', rStart: 40, rEnd: 40, zStart: 30, zEnd: 60, faceId: 1 },
    { kind: 'cyl', rStart: 20, rEnd: 20, zStart: 60, zEnd: 90, faceId: 2 },
  ],
  bores: [],
  holeGroups: [
    {
      count: 4,
      diameter: 8,
      boltCircleDiameter: 100,
      center: [0, 0, 15],
      axisDir: [0, 0, 1],
      threadSpec: null,
      faceIds: [10, 11, 12, 13],
    },
  ],
  chamfers: [],
  fillets: [],
};

// THREE_STEP_SHAFT + 双孔组(6 孔 BCD95 + 4 孔 BCD60)——专供多孔组聚合测试
// (审查修复:真件 5 圈孔,matchedCircles 须覆盖全部命中圈,rotation 取命中
// 孔数最多的组)。BCD/2 = 47.5 与 30,与台阶半径 60/40/20 均不重合,避免候选
// 半径混叠制造歧义;两圈分布半径差(scale=0.5 时 8.75)远大于命中容差 0.15,
// 小圆归组不会串圈。
const THREE_STEP_TWO_HOLE_GROUPS: FeatureReport = {
  revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
  steps: [
    { kind: 'cyl', rStart: 60, rEnd: 60, zStart: 0, zEnd: 30, faceId: 0 },
    { kind: 'cyl', rStart: 40, rEnd: 40, zStart: 30, zEnd: 60, faceId: 1 },
    { kind: 'cyl', rStart: 20, rEnd: 20, zStart: 60, zEnd: 90, faceId: 2 },
  ],
  bores: [],
  holeGroups: [
    {
      count: 6,
      diameter: 8,
      boltCircleDiameter: 95,
      center: [0, 0, 15],
      axisDir: [0, 0, 1],
      threadSpec: null,
      faceIds: [10, 11, 12, 13, 14, 15],
    },
    {
      count: 4,
      diameter: 6,
      boltCircleDiameter: 60,
      center: [0, 0, 15],
      axisDir: [0, 0, 1],
      threadSpec: null,
      faceIds: [20, 21, 22, 23],
    },
  ],
  chamfers: [],
  fillets: [],
};

describe('view-match: matchAxialView(直径序列 RANSAC)', () => {
  it('金标 DXF(scale=0.5)配准回原值:scale/center/confidence/matchedCircles 含全部台阶', () => {
    const doc = parseDxf(generateGoldDxf(THREE_STEP_SHAFT, { scale: 0.5 }));
    const regions = clusterViews(doc);
    const axial = regions.find((r) => r.circles.length >= 3);
    expect(axial).toBeDefined();

    const match = matchAxialView(axial!, THREE_STEP_SHAFT);
    expect(match).not.toBeNull();
    expect(match!.kind).toBe('axial');
    expect(match!.scale).toBeCloseTo(0.5, 6);
    expect(match!.center[0]).toBeCloseTo(0, 6);
    expect(match!.center[1]).toBeCloseTo(0, 6);
    expect(match!.confidence).toBeGreaterThanOrEqual(0.8);

    const stepRadii = match!.matchedCircles
      .filter((m) => m.feature === 'step')
      .map((m) => m.r)
      .sort((a, b) => a - b);
    expect(stepRadii).toEqual([20, 40, 60]); // 3 段台阶的 3D 真值半径全部被解释
  });

  // 不相干模型:单段 r=7,与 15/20/30/40/45/60 的任何组合在任何 scale 假设下
  // 至多自证命中 1 个圆(单候选在单一 scale 下只能落在一个半径附近)。
  const MISMATCHED_MODEL: FeatureReport = {
    revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
    steps: [{ kind: 'cyl', rStart: 7, rEnd: 7, zStart: 0, zEnd: 10, faceId: 0 }],
    bores: [],
    holeGroups: [],
    chamfers: [],
    fillets: [],
  };

  it('错模型(4 段):直径序列完全不相干的 FeatureReport → 命中不足 → null', () => {
    const doc = parseDxf(generateGoldDxf(FOUR_STEP_SHAFT, { scale: 1 }));
    const regions = clusterViews(doc);
    const axial = regions.find((r) => r.circles.length >= 3);
    expect(axial).toBeDefined();

    const match = matchAxialView(axial!, MISMATCHED_MODEL);
    expect(match).toBeNull();
  });

  it('错模型(3 段):自证命中死区已消——hits>=max(2,ceil(0.3×|R|)) 门槛下 |R|=3 也能 null', () => {
    // 旧门槛(纯命中率 <30%)下本用例必然误报 match(自证 1/3=33.3% ≥ 30%);
    // 绝对下限 2 生效后,单候选自证只有 1 命中 → null。
    const doc = parseDxf(generateGoldDxf(THREE_STEP_SHAFT, { scale: 1 }));
    const regions = clusterViews(doc);
    const axial = regions.find((r) => r.circles.length >= 3);
    expect(axial).toBeDefined();

    const match = matchAxialView(axial!, MISMATCHED_MODEL);
    expect(match).toBeNull();
  });

  it('孔阵转角:金标孔阵起始角 15°(非 0)→ rotationDeg 回原值,matchedCircles 含 hole', () => {
    const doc = parseDxf(generateGoldDxf(THREE_STEP_WITH_HOLES, { scale: 0.5, holeStartDeg: 15 }));
    const regions = clusterViews(doc);
    const axial = regions.find((r) => r.circles.length >= 3);
    expect(axial).toBeDefined();
    expect(axial!.circles.length).toBe(7); // 3 段台阶同心圆 + 4 个孔阵小圆

    const match = matchAxialView(axial!, THREE_STEP_WITH_HOLES);
    expect(match).not.toBeNull();
    expect(match!.scale).toBeCloseTo(0.5, 6);
    expect(match!.rotationDeg).toBeCloseTo(15, 3);

    const holeMatches = match!.matchedCircles.filter((m) => m.feature === 'hole');
    expect(holeMatches.length).toBe(4);
    for (const h of holeMatches) expect(h.r).toBeCloseTo(4, 6); // 孔径 8 的一半

    expect(match!.rotationSource).toEqual({ boltCircleDiameter: 100, matchedHoles: 4 });
  });

  it('多孔组聚合:两圈孔的命中小圆全部进 matchedCircles,rotation 取命中孔数最多的组(6 孔圈)', () => {
    const doc = parseDxf(generateGoldDxf(THREE_STEP_TWO_HOLE_GROUPS, { scale: 0.5, holeStartDeg: 20 }));
    const regions = clusterViews(doc);
    const axial = regions.find((r) => r.circles.length >= 3);
    expect(axial).toBeDefined();
    expect(axial!.circles.length).toBe(13); // 3 台阶同心圆 + 6 孔 + 4 孔

    const match = matchAxialView(axial!, THREE_STEP_TWO_HOLE_GROUPS);
    expect(match).not.toBeNull();
    expect(match!.scale).toBeCloseTo(0.5, 6);

    // 两组孔的命中小圆全部进 matchedCircles(6×r4 + 4×r3),不能首组命中即返回
    const holeMatches = match!.matchedCircles.filter((m) => m.feature === 'hole');
    expect(holeMatches.length).toBe(10);
    expect(holeMatches.filter((h) => Math.abs(h.r - 4) < 1e-6).length).toBe(6); // BCD95 组,孔径 8
    expect(holeMatches.filter((h) => Math.abs(h.r - 3) < 1e-6).length).toBe(4); // BCD60 组,孔径 6

    // rotation 来自命中孔数最多的组(6 孔 BCD95);起始角 20° mod (360/6) = 20°
    expect(match!.rotationDeg).toBeCloseTo(20, 3);
    expect(match!.rotationSource).toEqual({ boltCircleDiameter: 95, matchedHoles: 6 });
  });
});

// ==================== Task 3: matchSectionView(母线-线段投票) + matchViews 编排 ====================
//
// 3 段同轴台阶,z 跨度(15/30/45)与半径(60/40/20)两两不同——刻意避开
// THREE_STEP_SHAFT(三段跨度均为 30)的退化情形:母线段长度若彼此相同,
// "长度差 <10%" 的配对过滤器会让每条图上线段同时匹配多条母线段,虽然
// 峰值投票仍应选出正确 origin(噪声票分散、正确票聚集),但用互不相同的
// 长度组合能让每一步的匹配关系在人工验算/调参时一一对应,不必依赖投票
// 统计的"大概率不撞车"。
const THREE_STEP_SECTION: FeatureReport = {
  revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
  steps: [
    { kind: 'cyl', rStart: 60, rEnd: 60, zStart: 0, zEnd: 15, faceId: 0 },
    { kind: 'cyl', rStart: 40, rEnd: 40, zStart: 15, zEnd: 45, faceId: 1 },
    { kind: 'cyl', rStart: 20, rEnd: 20, zStart: 45, zEnd: 90, faceId: 2 },
  ],
  bores: [],
  holeGroups: [],
  chamfers: [],
  fillets: [],
};

describe('view-match: matchSectionView(母线-线段投票)', () => {
  it('金标剖视配准(scaleHint 给定):scale/axisDir 回原值,origin 的 r=0 分量回原值,segmentMap 覆盖三段', () => {
    const doc = parseDxf(generateGoldDxf(THREE_STEP_SECTION, { scale: 0.5 }));
    const regions = clusterViews(doc);
    const section = regions.find((r) => r.segments.length > 0);
    expect(section).toBeDefined();

    // 自由搜索已删除(审查修复 2:轴向失败时自由搜索会放行假阳性),scaleHint 必给;
    // 金标场景由 matchViews 里的轴向配准供给 scaleHint,此处直接传入已知真值 0.5。
    const match = matchSectionView(section!, THREE_STEP_SECTION, 0.5);
    expect(match).not.toBeNull();
    expect(match!.kind).toBe('section');
    expect(match!.viewId).toBe(section!.id);
    expect(match!.scale).toBeCloseTo(0.5, 6);
    expect(match!.axisDir).toBe('horizontal'); // synthetic.ts 的剖视布局:z 为横轴,r 为纵轴
    expect(match!.confidence).toBeGreaterThanOrEqual(0.99); // 金标图纸,三段全部被解释

    expect(match!.segmentMap.length).toBe(3);
    for (const m of match!.segmentMap) expect(m.segs.length).toBeGreaterThan(0);
    const mappedRStarts = match!.segmentMap.map((m) => m.feature.rStart).sort((a, b) => a - b);
    expect(mappedRStarts).toEqual([20, 40, 60]);

    // origin = 3D (r=0, z=zMin=0) 在图上的点:r=0 → y 分量应回 0;剖视图在
    // 轴向视图右侧(sectionOffsetX>0),x 分量应为正,但其精确值依赖
    // synthetic.ts 的 solveClusterGap 闭式解,不在此处断言具体数值。
    expect(match!.origin[1]).toBeCloseTo(0, 3);
    expect(match!.origin[0]).toBeGreaterThan(0);
  });

  it('scaleHint 指定非常见比例(1/7)仍配准成功;不给 hint 时该比例不在自动搜索候选内', () => {
    const scale = 1 / 7;
    const doc = parseDxf(generateGoldDxf(THREE_STEP_SECTION, { scale }));
    const regions = clusterViews(doc);
    const section = regions.find((r) => r.segments.length > 0)!;

    const withHint = matchSectionView(section, THREE_STEP_SECTION, scale);
    expect(withHint).not.toBeNull();
    expect(withHint!.scale).toBeCloseTo(scale, 6);
    expect(withHint!.confidence).toBeGreaterThanOrEqual(0.99);

    // 无 hint:自动搜索只试 STANDARD_SCALES∪{1},1/7 不在其中,不应达到金标级置信度
    // (可能为 null,也可能巧合命中个别段但达不到 0.99——两种都满足"不如给 hint 时好"这一判据)。
    const withoutHint = matchSectionView(section, THREE_STEP_SECTION);
    expect(withoutHint === null || withoutHint.confidence < 0.99).toBe(true);
  });

  it('轴向区域(仅同心圆,无可分箱线段)喂给 matchSectionView → null', () => {
    const doc = parseDxf(generateGoldDxf(THREE_STEP_SECTION, { scale: 0.5 }));
    const regions = clusterViews(doc);
    const axial = regions.find((r) => r.circles.length >= 3)!;
    expect(matchSectionView(axial, THREE_STEP_SECTION)).toBeNull();
  });

  it('网格状假 section 区域(表格线残余误报,view-cluster 已知护栏场景)→ 置信度不足 → null', () => {
    // 6 条水平 + 6 条竖直线,长度均为 13——刻意避开 THREE_STEP_SECTION 在
    // {1,0.5,0.2,0.1,1/15,1/20} 任一候选 scale 下 ×{15,30,45} 得到的候选长度
    // (相对误差 <10% 的邻域),确保这不是巧合能匹配上母线段的几何。
    const segments: ViewSegment[] = [];
    for (let i = 0; i < 6; i++) {
      segments.push({ x1: i * 3, y1: 0, x2: i * 3, y2: 13 });
      segments.push({ x1: 0, y1: i * 3, x2: 13, y2: i * 3 });
    }
    const fakeGridRegion: ViewRegion = {
      id: 99,
      bbox: [0, 0, 15, 15],
      entities: [],
      circles: [],
      segments,
      kind: 'section', // 误分类场景:view-cluster.ts 的对称性判定被网格骗过
    };
    expect(matchSectionView(fakeGridRegion, THREE_STEP_SECTION)).toBeNull();
  });
});

describe('view-match: matchViews(编排)', () => {
  it('金标全流程:axial 与 section 均配准,section 的 scale 靠 axial 的 scaleHint 传递(1/7 不在自动搜索候选内),other 区域记入 skipped', () => {
    const scale = 1 / 7;
    const doc = parseDxf(generateGoldDxf(THREE_STEP_SECTION, { scale }));
    const regions = clusterViews(doc);
    expect(regions.length).toBe(2);

    const otherRegion: ViewRegion = {
      id: 999,
      bbox: [1000, 1000, 1010, 1010],
      entities: [],
      circles: [],
      segments: [{ x1: 1000, y1: 1000, x2: 1005, y2: 1005 }],
      kind: 'other',
    };
    const report = matchViews([...regions, otherRegion], THREE_STEP_SECTION);

    expect(report.matches.length).toBe(2);
    const axialMatch = report.matches.find((m): m is AxialMatch => m.kind === 'axial');
    const sectionMatch = report.matches.find((m): m is SectionMatch => m.kind === 'section');
    expect(axialMatch).toBeDefined();
    expect(sectionMatch).toBeDefined();
    expect(axialMatch!.scale).toBeCloseTo(scale, 6);
    expect(sectionMatch!.scale).toBeCloseTo(scale, 6);
    expect(sectionMatch!.confidence).toBeGreaterThanOrEqual(0.99);

    expect(report.skipped).toEqual([{ viewId: 999, reason: '未识别为工程视图' }]);
  });

  it('全部区域无法配准:matches 为空,每个区域都记入 skipped(理由非空字符串)', () => {
    // 不相干模型(单段 r=7)配 THREE_STEP_SECTION 的金标图纸——两者互不相干,
    // axial/section 均应判定不匹配(呼应 Task 2 报告的错模型判据)。
    const MISMATCHED: FeatureReport = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [{ kind: 'cyl', rStart: 7, rEnd: 7, zStart: 0, zEnd: 3, faceId: 0 }],
      bores: [],
      holeGroups: [],
      chamfers: [],
      fillets: [],
    };
    const doc = parseDxf(generateGoldDxf(THREE_STEP_SECTION, { scale: 0.5 }));
    const regions = clusterViews(doc);

    const report = matchViews(regions, MISMATCHED);
    expect(report.matches).toEqual([]);
    expect(report.skipped.length).toBe(regions.length);
    for (const s of report.skipped) {
      expect(typeof s.reason).toBe('string');
      expect(s.reason.length).toBeGreaterThan(0);
    }
  });
});

// ==================== Task 5: anchorSectionView(bbox 对称拟合 → 坐标系) + sectionPoint ====================
//
// 方案 B 核心:剖视不再"识别几何"(matchSectionView 的母线-线段投票在真实碎线
// 剖视上覆盖不足,见 p1b-task-3-report.md),改"锚定"——只用 3D 包络
// (L=zMax-zMin, Rmax) 与区域 bbox 在已知 scale 下的比对求 {axisDir, origin,
// zPos, rSign},再用 3D 真值算坐标放置(sectionPoint),不依赖图上线段与
// 母线段的精确配对。
describe('view-match: anchorSectionView(bbox 对称拟合) + sectionPoint(坐标变换)', () => {
  it('金标剖视(scale=0.5)锚定成功:axisDir/scale/zPos/rSign 回原值,confidence≈1;sectionPoint 把已知 (r,z) 映回金标图上该台阶的实际坐标', () => {
    const doc = parseDxf(generateGoldDxf(THREE_STEP_SECTION, { scale: 0.5 }));
    const regions = clusterViews(doc);
    const section = regions.find((r) => r.segments.length > 0);
    expect(section).toBeDefined();

    const anchor = anchorSectionView(section!, THREE_STEP_SECTION, 0.5);
    expect(anchor).not.toBeNull();
    expect(anchor!.kind).toBe('section');
    expect(anchor!.viewId).toBe(section!.id);
    expect(anchor!.scale).toBeCloseTo(0.5, 6);
    expect(anchor!.axisDir).toBe('horizontal'); // synthetic.ts 的剖视布局:z 为横轴,r 为纵轴
    // 3D 包络与区域 bbox 精确吻合(金标无绘图误差):W=scale·L=45,H=scale·2Rmax=60,残差=0。
    expect(anchor!.confidence).toBeGreaterThanOrEqual(0.99);
    expect(anchor!.rSign).toBe(1); // brief:rSign 默认 +1
    expect(anchor!.source).toBe('auto');
    // zPos:Rmax(60,step0)所在 z(=0)靠 zMin 端,且区域内该端(bbox 最小 x 附近)
    // 的径向延展(30)确实大于另一端(10)——两者一致 → zPos=+1(x 增大对应 z 增大)。
    expect(anchor!.zPos).toBe(1);

    // origin = 3D (r=0,z=zMin=0) 映射到图面的点:轴向 zMin 端(bbox 最小 x)、
    // 垂直方向对称中线(bbox 的 y 中点,本图形恰为 0)。
    expect(anchor!.origin[0]).toBeCloseTo(section!.bbox[0], 6);
    expect(anchor!.origin[1]).toBeCloseTo(0, 6);

    // sectionPoint:该台阶(rStart=60)起点 (r=60,z=0) 应落在剖视轮廓左端点
    // (bbox 最小 x,r·scale=30)——与 region.segments 里实际画出的端面封口线核对。
    const p1 = sectionPoint(anchor!, 60, 0, 0);
    expect(p1[0]).toBeCloseTo(section!.bbox[0], 3);
    expect(p1[1]).toBeCloseTo(30, 3);
    const onSeg1 = section!.segments.some(
      (s) =>
        (Math.abs(s.x1 - p1[0]) < 1e-3 && Math.abs(s.y1 - p1[1]) < 1e-3) ||
        (Math.abs(s.x2 - p1[0]) < 1e-3 && Math.abs(s.y2 - p1[1]) < 1e-3),
    );
    expect(onSeg1).toBe(true);

    // 末段(rStart=20)终点 (r=20,z=90=zMax) 应落在剖视轮廓右端点(bbox 最大 x,r·scale=10)。
    const p2 = sectionPoint(anchor!, 20, 90, 0);
    expect(p2[0]).toBeCloseTo(section!.bbox[2], 3);
    expect(p2[1]).toBeCloseTo(10, 3);
    const onSeg2 = section!.segments.some(
      (s) =>
        (Math.abs(s.x1 - p2[0]) < 1e-3 && Math.abs(s.y1 - p2[1]) < 1e-3) ||
        (Math.abs(s.x2 - p2[0]) < 1e-3 && Math.abs(s.y2 - p2[1]) < 1e-3),
    );
    expect(onSeg2).toBe(true);
  });

  it('轴向区域(仅同心圆)喂给 anchorSectionView → bbox 与本零件包络不符(两种 axisDir 残差均 >0.15)→ null', () => {
    const doc = parseDxf(generateGoldDxf(THREE_STEP_SECTION, { scale: 0.5 }));
    const regions = clusterViews(doc);
    const axial = regions.find((r) => r.circles.length >= 3)!;
    expect(anchorSectionView(axial, THREE_STEP_SECTION, 0.5)).toBeNull();
  });

  it('bbox 比例荒谬的假区域(与 3D 包络天差地别,如表格/图框)→ null(诚实铁律:宁可漏标不标错)', () => {
    const fakeRegion: ViewRegion = {
      id: 100,
      bbox: [0, 0, 1000, 1000],
      entities: [],
      circles: [],
      segments: [],
      kind: 'section',
    };
    expect(anchorSectionView(fakeRegion, THREE_STEP_SECTION, 0.5)).toBeNull();
  });

  it('hint 强制 axisDir(+zPos)生效:bbox 恰为正方形(L=2Rmax)时两种假设残差相等,不给 hint 时默认取 horizontal,给 hint 后按 hint 走且 origin 随 zPos 变化', () => {
    const SQUARE_SHAPE: FeatureReport = {
      revolution: null,
      steps: [{ kind: 'cyl', rStart: 45, rEnd: 45, zStart: 0, zEnd: 90, faceId: 0 }],
      bores: [],
      holeGroups: [],
      chamfers: [],
      fillets: [],
    };
    const squareRegion: ViewRegion = {
      id: 42,
      bbox: [0, 0, 90, 90],
      entities: [],
      circles: [],
      segments: [{ x1: 0, y1: 45, x2: 90, y2: 45 }],
      kind: 'section',
    };

    const auto = anchorSectionView(squareRegion, SQUARE_SHAPE, 1);
    expect(auto).not.toBeNull();
    expect(auto!.axisDir).toBe('horizontal'); // 残差相等(均为 0)时的默认取法
    expect(auto!.source).toBe('auto');

    const forced = anchorSectionView(squareRegion, SQUARE_SHAPE, 1, { axisDir: 'vertical', zPos: -1 });
    expect(forced).not.toBeNull();
    expect(forced!.axisDir).toBe('vertical');
    expect(forced!.zPos).toBe(-1);
    expect(forced!.source).toBe('hint');
    // vertical + zPos=-1:along=y,alongOrigin=bbox 最大 y(90);cross=x,centerline=(0+90)/2=45。
    expect(forced!.origin[0]).toBeCloseTo(45, 6);
    expect(forced!.origin[1]).toBeCloseTo(90, 6);
  });
});

