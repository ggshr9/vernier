// dim-planner:六类标注规则(锚定坐标放置)。从金标 FeatureReport 生成未标注 DXF
// (synthetic.generateGoldDxf)→ 聚类(clusterViews)→ 真实配准(matchAxialView/
// anchorSectionView,复用 Task 2/5 已验证的实现,不手工伪造 AxialMatch/SectionAnchor)
// → planDims/planDimsDetailed → 断言六类规则逐条落地,cone 段/圆角缺位置/锥角
// 缺真值三类已知缺口均被诚实跳过并记录理由(倒角规则已放宽为规划全部 semantics
// 认定的倒角,不再有"非 45°跳过"这一类)。
import { describe, it, expect } from 'vitest';
import { generateGoldDxf } from '../../src/draft/synthetic.js';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { clusterViews } from '../../src/draft/view-cluster.js';
import { matchAxialView, anchorSectionView, sectionPoint } from '../../src/draft/view-match.js';
import type { AxialMatch, SectionAnchor } from '../../src/draft/view-match.js';
import type { FeatureReport } from '../../src/draft/semantics.js';
import { planDims, planDimsDetailed } from '../../src/draft/dim-planner.js';

// 覆盖六类规则的金标零件:
// - steps: 2 个 cyl 段(r=50/z0-20,r=20/z30-60)+ 1 个 cone 段(r=35 近似值/z20-30,
//   跨度 10 > CHAMFER_MAX_SPAN=5,不是倒角,是"真锥角段"——规则 1/6 的跳过对象)。
// - bores: 1 个通孔(cyl,r=8,z0-60)——规则 1 的直径序列应把它也算进去(steps∪bores)。
// - holeGroups: 2 组,BCD 特意避开 steps/bores 的半径(55/32,不与 50/35/20/8 冲突)
//   以保持 matchAxialView 的 matchedCircles 归类清晰;hg0 diameter=8.5 命中 TAP_DRILL
//   表(M10),hg1 diameter=11 不命中(threadSpec=null)——覆盖规则 3 的两种文字分支。
// - chamfers: 1 个 45°+ 1 个 30°(P2 修复后两者都应标,不再有"非 45°跳过")。
// - fillets: 1 个 r=6/atZ=15(≥5,规则 5 产出 radius 指令)+ 1 个 r=2/atZ=45
//   (<5,跳过分支)。
const FULL_FEATURE: FeatureReport = {
  revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
  steps: [
    { kind: 'cyl', rStart: 50, rEnd: 50, zStart: 0, zEnd: 20, faceId: 0 },
    { kind: 'cone', rStart: 35, rEnd: 35, zStart: 20, zEnd: 30, faceId: 1 },
    { kind: 'cyl', rStart: 20, rEnd: 20, zStart: 30, zEnd: 60, faceId: 2 },
  ],
  bores: [{ kind: 'cyl', rStart: 8, rEnd: 8, zStart: 0, zEnd: 60, faceId: 3 }],
  holeGroups: [
    {
      count: 6,
      diameter: 8.5,
      boltCircleDiameter: 110,
      center: [0, 0, 10],
      axisDir: [0, 0, 1],
      threadSpec: 'M10',
      faceIds: [10, 11, 12, 13, 14, 15],
    },
    {
      count: 4,
      diameter: 11,
      boltCircleDiameter: 64,
      center: [0, 0, 50],
      axisDir: [0, 0, 1],
      threadSpec: null,
      faceIds: [20, 21, 22, 23],
    },
  ],
  chamfers: [
    { faceId: 30, size: Math.hypot(1, 1), angleDeg: 45, atZ: 60 },
    { faceId: 31, size: 2, angleDeg: 30, atZ: 20 },
  ],
  fillets: [
    { faceId: 40, radius: 6, atZ: 15 },
    { faceId: 41, radius: 2, atZ: 45 },
  ],
};

const SCALE = 0.5;

function buildMatches(): { axial: AxialMatch; section: SectionAnchor } {
  const doc = parseDxf(generateGoldDxf(FULL_FEATURE, { scale: SCALE }));
  const regions = clusterViews(doc);
  const axialRegion = regions.find((r) => r.circles.length >= 3);
  const sectionRegion = regions.find((r) => r.segments.length > 0);
  expect(axialRegion).toBeDefined();
  expect(sectionRegion).toBeDefined();

  const axial = matchAxialView(axialRegion!, FULL_FEATURE);
  expect(axial).not.toBeNull();
  expect(axial!.scale).toBeCloseTo(SCALE, 6);

  const section = anchorSectionView(sectionRegion!, FULL_FEATURE, axial!.scale);
  expect(section).not.toBeNull();

  return { axial: axial!, section: section! };
}

describe('dim-planner: planDims(六类规则,锚定坐标放置)', () => {
  it('规则 1(直径序列):cyl 段(steps∪bores)各一条 diameter_linear,两端点落在该 z 的轴两侧,文字 %%c{值},cone 段跳过', () => {
    const { axial, section } = buildMatches();
    const { dims, skipped } = planDimsDetailed(FULL_FEATURE, [axial], [section]);

    // 限定剖视视图(section.viewId):P1c Task 4 新增规则 3.5 也产 kind='diameter'
    // (孔组分布圆直径,放轴向视图),按 viewId 隔开,不与本规则(cyl 段剖视直径)
    // 的断言混在一起——两者是不同视图的不同尺寸,详见 dim-planner.ts 规则 3.5。
    const diameterDims = dims.filter((d) => d.kind === 'diameter' && d.viewId === section.viewId);
    // cyl 段:steps 的 r=50/r=20 + bores 的 r=8,共 3 条;cone 段(r=35)不在其中。
    expect(diameterDims.length).toBe(3);

    const zMin = 0;
    for (const d of diameterDims) {
      expect(d.instr.type).toBe('diameter_linear');
      if (d.instr.type !== 'diameter_linear') continue;
      const r = d.value! / 2;
      // 找到对应段以取 zMid(diameter 值 → r → 段)
      const seg = [...FULL_FEATURE.steps, ...FULL_FEATURE.bores].find(
        (s) => s.kind === 'cyl' && Math.abs(s.rStart - r) < 1e-6,
      )!;
      const zMid = (seg.zStart + seg.zEnd) / 2;
      const expectedP1 = sectionPoint(section, r, zMid, zMin);
      const expectedP2 = sectionPoint(section, -r, zMid, zMin);
      expect(d.instr.p1[0]).toBeCloseTo(expectedP1[0], 6);
      expect(d.instr.p1[1]).toBeCloseTo(expectedP1[1], 6);
      expect(d.instr.p2[0]).toBeCloseTo(expectedP2[0], 6);
      expect(d.instr.p2[1]).toBeCloseTo(expectedP2[1], 6);
      // 轴两侧:p1/p2 在垂轴方向严格异号(跨轴两侧的字面含义)。
      expect(d.instr.p1[1] * d.instr.p2[1]).toBeLessThan(0);
      expect(d.instr.text).toBe(`%%c${Number.isInteger(d.value) ? d.value : d.value!.toFixed(1)}`);
      expect(d.viewId).toBe(section.viewId);
    }

    // 阶梯排列:按直径升序取 base 的 along 分量(axisDir=horizontal→x),应严格单调。
    const sortedByDiameter = [...diameterDims].sort((a, b) => a.value! - b.value!);
    const alongs = sortedByDiameter.map((d) => {
      if (d.instr.type !== 'diameter_linear') throw new Error('unreachable');
      return section.axisDir === 'horizontal' ? d.instr.base[0] : d.instr.base[1];
    });
    for (let i = 1; i < alongs.length; i++) {
      expect(alongs[i]).not.toBeCloseTo(alongs[i - 1], 6);
    }
    const isMonotonicInc = alongs.every((v, i) => i === 0 || v > alongs[i - 1]);
    const isMonotonicDec = alongs.every((v, i) => i === 0 || v < alongs[i - 1]);
    expect(isMonotonicInc || isMonotonicDec).toBe(true);

    // cone 段(faceId=1)被规则 1 跳过,且理由记录在 skipped。
    const coneSkip = skipped.find((s) => s.kind === 'diameter' && s.reason.includes('faceId=1'));
    expect(coneSkip).toBeDefined();
    expect(coneSkip!.reason).toContain('锥面近似半径');
  });

  // P1c 收敛(单一链式,见 dim-planner.ts 规则 2 头注释与
  // 内部清理报告):FULL_FEATURE 的边界集(steps∪bores
  // 的 zStart/zEnd 去重排序)= {0,20,30,60}(bore 是 z0-60,与 steps 的
  // zMin/zMax 重合,不引入新边界)——4 个边界,链式给相邻 3 段:(0,20)=20 /
  // (20,30)=10 / (30,60)=30,外加总长 (0,60)=60,共 4 条,不再多基准并联。
  it('规则 2(轴向长度单一链式):边界集 4 个 → 3 段链式 + 1 总长 = 4 条 linear,值/位置/阶梯不交叉均正确', () => {
    const { axial, section } = buildMatches();
    const { dims } = planDimsDetailed(FULL_FEATURE, [axial], [section]);
    const linearDims = dims.filter((d) => d.kind === 'linear');

    // 边界数 n=4 → 链式 n-1=3 条 + 总长 1 条 = 4 条(不再是 3n-6 的多基准近超集)。
    expect(linearDims.length).toBe(4);

    const values = linearDims.map((d) => d.value).sort((a, b) => a! - b!);
    expect(values).toEqual([10, 20, 30, 60]);

    // invertZ:sectionPoint 的逆(r=0 时 along 分量只依赖 z),用来从 p1/p2
    // 反推每条 linear 的两端 z——独立验证"位置经 sectionPoint 落在对应 z"、
    // "text=真值 z 差",不是照抄实现。
    const boundaries = [0, 20, 30, 60];
    const zMin = 0;
    const invertZ = (p: [number, number]): number => {
      const along = section.axisDir === 'horizontal' ? p[0] : p[1];
      const originAlong = section.axisDir === 'horizontal' ? section.origin[0] : section.origin[1];
      return (along - originAlong) / (section.scale * section.zPos) + zMin;
    };
    const closestBoundary = (z: number): number =>
      boundaries.reduce((best, b) => (Math.abs(b - z) < Math.abs(best - z) ? b : best));

    for (const d of linearDims) {
      expect(d.viewId).toBe(section.viewId);
      expect(d.instr.type).toBe('linear');
      if (d.instr.type !== 'linear') continue;
      // text 是真值 z 差(显式传,诚实铁律)。
      expect(d.instr.text).toBe(String(d.value));
      const z1raw = invertZ(d.instr.p1);
      const z2raw = invertZ(d.instr.p2);
      const z1 = closestBoundary(z1raw);
      const z2 = closestBoundary(z2raw);
      // p1/p2 精确落在边界集里的两个 z 上(容差吸收浮点)。
      expect(Math.abs(z1raw - z1)).toBeLessThan(1e-6);
      expect(Math.abs(z2raw - z2)).toBeLessThan(1e-6);
      // 值 = 3D z 差真值。
      expect(Math.abs(d.value! - Math.abs(z2 - z1))).toBeLessThan(1e-6);
    }

    // 单一链式:恰 3 条"相邻链式"(边界数-1)+ 1 条"总长"(source 标注了组别,
    // 见 dim-planner.ts AXIAL_GROUP_LABEL),总长的两端精确落在 zMin(0)/zMax(60)。
    const chainDims = linearDims.filter((d) => d.source.includes('相邻链式'));
    expect(chainDims.length).toBe(3);
    const totalDims = linearDims.filter((d) => d.source.includes('总长'));
    expect(totalDims.length).toBe(1);
    const total = totalDims[0];
    if (total.instr.type === 'linear') {
      expect(Math.abs(closestBoundary(invertZ(total.instr.p1)) - 0)).toBeLessThan(1e-6);
      expect(Math.abs(closestBoundary(invertZ(total.instr.p2)) - 60)).toBeLessThan(1e-6);
      expect(total.value).toBe(60);
    }
    // 不再有多基准并联:除总长外,没有其他条同时以 zMin 或 zMax 作为非相邻基准
    // (链式段本身天然可能挨到 zMin/zMax 端,但那是"相邻"不是"并联基准",
    // 用条数核对即是最直接的回归防线——3 链式 + 1 总长 = 4,不多不少)。

    // 阶梯单调不交叉:同一"行"(source 里的"第 N 行")内任意两条的 z 区间
    // 不得真重叠;行号越大,base 离轮廓(cross 方向)越远——单调外推。
    const rowOf = new Map<(typeof linearDims)[number], number>();
    for (const d of linearDims) {
      const m = /第 (\d+) 行/.exec(d.source);
      expect(m).not.toBeNull();
      rowOf.set(d, Number(m![1]));
    }
    const byRow = new Map<number, { z1: number; z2: number }[]>();
    for (const d of linearDims) {
      if (d.instr.type !== 'linear') continue;
      const z1 = closestBoundary(invertZ(d.instr.p1));
      const z2 = closestBoundary(invertZ(d.instr.p2));
      const lo = Math.min(z1, z2);
      const hi = Math.max(z1, z2);
      const row = rowOf.get(d)!;
      const list = byRow.get(row) ?? [];
      list.push({ z1: lo, z2: hi });
      byRow.set(row, list);
    }
    for (const intervals of byRow.values()) {
      intervals.sort((a, b) => a.z1 - b.z1);
      for (let i = 1; i < intervals.length; i++) {
        // 共享端点不算交叉,真重叠(严格)才算——同行内必须不重叠。
        expect(intervals[i].z1).toBeGreaterThanOrEqual(intervals[i - 1].z2 - 1e-6);
      }
    }
    // 行号越大,base 相对轮廓的 cross 偏移(垂轴方向离 origin 的距离)越大
    // (单调外推,不交叉的另一半含义:不同行之间在视觉上也不会撞在一起)。
    const crossAbsByRow = new Map<number, number>();
    for (const d of linearDims) {
      if (d.instr.type !== 'linear') continue;
      const row = rowOf.get(d)!;
      const crossComp = section.axisDir === 'horizontal' ? d.instr.base[1] : d.instr.base[0];
      const originCross = section.axisDir === 'horizontal' ? section.origin[1] : section.origin[0];
      crossAbsByRow.set(row, Math.abs(crossComp - originCross));
    }
    const rowsSorted = [...crossAbsByRow.keys()].sort((a, b) => a - b);
    for (let i = 1; i < rowsSorted.length; i++) {
      expect(crossAbsByRow.get(rowsSorted[i])!).toBeGreaterThan(crossAbsByRow.get(rowsSorted[i - 1])!);
    }
  });

  it('规则 3(孔组引线):threadSpec 有→{n}-M{x} 螺纹孔均布,无→{n}-%%c{d} 孔均布,视图归属为轴向', () => {
    const { axial, section } = buildMatches();
    const dims = planDims(FULL_FEATURE, [axial], [section]);
    const leaderDims = dims.filter((d) => d.kind === 'leader' && d.instr.type === 'leader');
    const holeLeaders = leaderDims.filter((d) => d.viewId === axial.viewId);
    expect(holeLeaders.length).toBe(2);

    const withThread = holeLeaders.find((d) => d.instr.type === 'leader' && d.instr.text.includes('M10'));
    expect(withThread).toBeDefined();
    expect(withThread!.instr.type === 'leader' && withThread!.instr.text).toBe('6-M10 螺纹孔均布');

    const withoutThread = holeLeaders.find((d) => d.instr.type === 'leader' && d.instr.text.includes('%%c'));
    expect(withoutThread).toBeDefined();
    expect(withoutThread!.instr.type === 'leader' && withoutThread!.instr.text).toBe('4-%%c11 孔均布');
  });

  // P1c Task 4:孔间距角标注 + 孔组编码对齐(见 dim-planner.ts planHoleAngular/
  // planHoleGroupDiameter 头注释与内部特征化报告
  // angular/leader 节)。FULL_FEATURE 2 个孔组:n=6(360/6=60°)/n=4(360/4=90°)。
  it('规则 3.5(孔间距角 + 孔组编码对齐):每孔组 1 条 angular(值=360/n,顶点=轴心,两边夹角精确等于该值)+ 1 条分布圆 diameter(值=BCD),leader 保留不冲突', () => {
    const { axial, section } = buildMatches();
    const dims = planDims(FULL_FEATURE, [axial], [section]);

    // ---- angular:每孔组 1 条,顶点=轴心,值=360/n(度) ----
    const angularDims = dims.filter((d) => d.kind === 'angular');
    expect(angularDims.length).toBe(FULL_FEATURE.holeGroups.length);

    const angleBetween = (
      vertex: [number, number],
      a: [number, number],
      b: [number, number],
    ): number => {
      const v1 = [a[0] - vertex[0], a[1] - vertex[1]];
      const v2 = [b[0] - vertex[0], b[1] - vertex[1]];
      const raw =
        ((Math.atan2(v2[1], v2[0]) - Math.atan2(v1[1], v1[0])) * 180) / Math.PI;
      return ((raw % 360) + 360) % 360;
    };

    for (const d of angularDims) {
      expect(d.instr.type).toBe('angular');
      if (d.instr.type !== 'angular') continue;
      expect(d.instr.vertex[0]).toBeCloseTo(axial.center[0], 6);
      expect(d.instr.vertex[1]).toBeCloseTo(axial.center[1], 6);
      expect(d.viewId).toBe(axial.viewId);
      // 两射线夹角(图面几何,与 scale 无关)精确等于 360/n——构造角,不是量出来的。
      const geomAngle = angleBetween(d.instr.vertex, d.instr.line1End, d.instr.line2End);
      const geomAngleNorm = geomAngle > 180 ? 360 - geomAngle : geomAngle;
      expect(geomAngleNorm).toBeCloseTo(d.value!, 4);
      // text 显式传值(诚实铁律风格一致),度符号 %%d。
      expect(d.instr.text).toBe(`${Number.isInteger(d.value) ? d.value : d.value!.toFixed(1)}%%d`);
    }

    const hg6 = FULL_FEATURE.holeGroups.find((h) => h.count === 6)!;
    const hg4 = FULL_FEATURE.holeGroups.find((h) => h.count === 4)!;
    const angular6 = angularDims.find((d) => Math.abs(d.value! - 360 / hg6.count) < 1e-6);
    const angular4 = angularDims.find((d) => Math.abs(d.value! - 360 / hg4.count) < 1e-6);
    expect(angular6).toBeDefined();
    expect(angular4).toBeDefined();

    // ---- 孔组编码对齐:每孔组 1 条 diameter_linear(分布圆直径 = BCD 真值,文字纯 %%c 前缀,
    // 显式传 angle——P1c bug 修复:文字不再带孔数/规格尾巴(parseDimText 读不出复合尾巴,
    // 孔数/规格已由规则 3 的 leader 表达,见 dim-planner.ts planHoleGroupDiameter 头注释);
    // angle 让 ezdxf 按 p1→p2 弦的真实方向量测,不被水平投影腰斩。) ----
    const bcdDiameterDims = dims.filter(
      (d) =>
        d.kind === 'diameter' &&
        (Math.abs(d.value! - hg6.boltCircleDiameter) < 1e-6 ||
          Math.abs(d.value! - hg4.boltCircleDiameter) < 1e-6),
    );
    expect(bcdDiameterDims.length).toBe(FULL_FEATURE.holeGroups.length);
    for (const d of bcdDiameterDims) {
      expect(d.instr.type).toBe('diameter_linear');
      if (d.instr.type !== 'diameter_linear') continue;
      expect(d.instr.text.startsWith('%%c')).toBe(true);
      expect(d.viewId).toBe(axial.viewId);
      // 文字只有纯 %%c{BCD},不再含孔数/规格尾巴——parseDimText 能完整解析出 BCD 值。
      expect(d.instr.text).toBe(`%%c${Number.isInteger(d.value) ? d.value : d.value!.toFixed(1)}`);
      // angle 显式传入,与 p1→p2 弦方向一致(atan2),不缺省为 0。
      expect(d.instr.angle).toBeDefined();
      const expectedAngle =
        (Math.atan2(d.instr.p2[1] - d.instr.p1[1], d.instr.p2[0] - d.instr.p1[0]) * 180) / Math.PI;
      expect(d.instr.angle!).toBeCloseTo(expectedAngle, 6);
    }
    const bcd6 = bcdDiameterDims.find((d) => Math.abs(d.value! - hg6.boltCircleDiameter) < 1e-6);
    const bcd4 = bcdDiameterDims.find((d) => Math.abs(d.value! - hg4.boltCircleDiameter) < 1e-6);
    expect(bcd6).toBeDefined();
    expect(bcd4).toBeDefined();

    // ---- leader 保留(未被替代)不冲突:仍是 P1c Task 1 刻画前既有的 2 条孔组引线。 ----
    const leaderDims = dims.filter((d) => d.kind === 'leader' && d.viewId === axial.viewId);
    expect(leaderDims.length).toBe(2);
  });

  it('规则 4(倒角):放宽到规划全部 semantics 认定的倒角(任意角度),文字用 ASCII "x"(P2/P1 修复)', () => {
    const { axial, section } = buildMatches();
    const { dims } = planDimsDetailed(FULL_FEATURE, [axial], [section]);
    const chamferLeaders = dims.filter(
      (d) => d.kind === 'leader' && d.instr.type === 'leader' && d.instr.text.includes('%%d') && d.instr.text.includes('x'),
    );
    // 两个倒角(45°/30°)都应被规划,不再只标 45°。
    expect(chamferLeaders.length).toBe(2);

    const forty5 = chamferLeaders.find((d) => d.instr.type === 'leader' && d.instr.text.startsWith(`${Math.hypot(1, 1).toFixed(1)}x`));
    expect(forty5).toBeDefined();
    expect(forty5!.instr.type === 'leader' && forty5!.instr.text).toBe(`${Math.hypot(1, 1).toFixed(1)}x45%%d`);
    expect(forty5!.viewId).toBe(section.viewId);

    const thirty = chamferLeaders.find((d) => d.instr.type === 'leader' && d.instr.text.startsWith('2x'));
    expect(thirty).toBeDefined();
    expect(thirty!.instr.type === 'leader' && thirty!.instr.text).toBe('2x30%%d');
    expect(thirty!.viewId).toBe(section.viewId);

    // 文字不含 Unicode 全角乘号 "×"(P1 修复,编码 round-trip bug)。
    for (const d of chamferLeaders) {
      expect(d.instr.type === 'leader' && d.instr.text.includes('×')).toBe(false);
    }
  });

  it('规则 5(大圆角):r≥5 产出 radius 指令(圆心经 sectionPoint 落在该 atZ),r<5 跳过', () => {
    const { axial, section } = buildMatches();
    const { dims, skipped } = planDimsDetailed(FULL_FEATURE, [axial], [section]);
    const radiusDims = dims.filter((d) => d.kind === 'radius');
    expect(radiusDims.length).toBe(1);

    const rd = radiusDims[0];
    expect(rd.instr.type).toBe('radius');
    expect(rd.value).toBe(6);
    expect(rd.viewId).toBe(section.viewId);
    if (rd.instr.type === 'radius') {
      // 圆心 = sectionPoint(anchor, radius=6, atZ=15, zMin=0),在 +r 侧。
      const expected = sectionPoint(section, 6, 15, 0);
      expect(rd.instr.center[0]).toBeCloseTo(expected[0], 6);
      expect(rd.instr.center[1]).toBeCloseTo(expected[1], 6);
      // 图纸半径 = 真实半径 × scale。
      expect(rd.instr.radius).toBeCloseTo(6 * section.scale, 6);
    }

    // r=2 那个(<5)跳过。
    const smallSkip = skipped.find((s) => s.kind === 'radius' && s.reason.includes('faceId=41'));
    expect(smallSkip).toBeDefined();
    expect(smallSkip!.reason).toContain('<5');
  });

  it('规则 6(角度):cone 段无真锥角,本期跳过并记录理由;angular 类 PlannedDim 只来自规则 3.5 的孔间距角,与 cone 锥角缺口无关', () => {
    const { axial, section } = buildMatches();
    const { dims, skipped } = planDimsDetailed(FULL_FEATURE, [axial], [section]);
    // P1c Task 4 前:cone 段没有锥角可标,angular 类 PlannedDim 恒为 0。P1c Task 4
    // 新增规则 3.5(孔间距角)后,angular 类改为恰好等于孔组数(与 cone 段无关,
    // 规则 3.5/规则 6 各自独立产出/跳过,互不影响)——见本文件"规则 3.5"测试块
    // 的详细断言,这里只需确认两条规则没有互相干扰。
    expect(dims.filter((d) => d.kind === 'angular').length).toBe(FULL_FEATURE.holeGroups.length);
    const angleSkip = skipped.find((s) => s.kind === 'angular' && s.reason.includes('faceId=1'));
    expect(angleSkip).toBeDefined();
    expect(angleSkip!.reason).toContain('锥角缺真值');
  });

  it('planDims 是 planDimsDetailed(...).dims 的薄包装', () => {
    const { axial, section } = buildMatches();
    const viaWrapper = planDims(FULL_FEATURE, [axial], [section]);
    const viaDetailed = planDimsDetailed(FULL_FEATURE, [axial], [section]).dims;
    expect(viaWrapper).toEqual(viaDetailed);
  });

  it('无 axial/sections 输入 → 空结果(不抛错)', () => {
    expect(planDims(FULL_FEATURE, [], [])).toEqual([]);
    const { skipped } = planDimsDetailed(FULL_FEATURE, [], []);
    // 规则 6 与视图无关,即使没有 section/axial 仍应记录 cone 跳过;
    // r≥5 圆角无剖视锚定时也记跳过(无处放置)。
    expect(skipped.some((s) => s.kind === 'angular')).toBe(true);
    expect(skipped.some((s) => s.kind === 'radius')).toBe(true);
  });

  it('textHeight 参数覆盖默认字高:阶梯行距按传入值缩放(base 偏移随字高线性变化)', () => {
    const { axial, section } = buildMatches();
    const small = planDims(FULL_FEATURE, [axial], [section], 2);
    const big = planDims(FULL_FEATURE, [axial], [section], 8);
    // 取最小直径段(rank=0)的 base along 分量偏移:字高翻 4 倍,行距(=2×字高)
    // 翻 4 倍,base 相对 origin 的 along 偏移也应约翻 4 倍(线性)。
    const alongOf = (dims: ReturnType<typeof planDims>): number => {
      const d = dims.filter((x) => x.kind === 'diameter').sort((a, b) => a.value! - b.value!)[0];
      if (d.instr.type !== 'diameter_linear') throw new Error('unreachable');
      return section.axisDir === 'horizontal' ? d.instr.base[0] : d.instr.base[1];
    };
    const originAlong = section.axisDir === 'horizontal' ? section.origin[0] : section.origin[1];
    const smallOffset = alongOf(small) - originAlong;
    const bigOffset = alongOf(big) - originAlong;
    expect(bigOffset / smallOffset).toBeCloseTo(4, 3);
  });
});

// ==================== 规则 1 vertical axisDir ====================
//
// generateGoldDxf 恒把 z 摆成横轴(axisDir='horizontal'),自动锚定测不到 vertical
// 分支。手工构造一个 axisDir='vertical' 的 SectionAnchor(回转轴在图上竖直走向,
// z 沿 y、r 沿 x),断言直径序列两端点跨"竖直轴两侧"(x 异号于 origin_x)、base
// 沿 y 阶梯。这直接覆盖 sectionPoint 的 vertical 分支与 dim-planner 里"along=y/
// cross=x"的取值,防 vertical 场景回归。
describe('dim-planner: vertical axisDir(手工 anchor)', () => {
  const VERTICAL_FEATURE: FeatureReport = {
    revolution: { axisDir: [0, 1, 0], axisPoint: [0, 0, 0], coaxialFraction: 1 },
    steps: [
      { kind: 'cyl', rStart: 40, rEnd: 40, zStart: 0, zEnd: 25, faceId: 0 },
      { kind: 'cyl', rStart: 15, rEnd: 15, zStart: 25, zEnd: 50, faceId: 1 },
    ],
    bores: [],
    holeGroups: [],
    chamfers: [],
    fillets: [],
  };

  const verticalAnchor: SectionAnchor = {
    kind: 'section',
    viewId: 7,
    scale: 0.5,
    axisDir: 'vertical',
    origin: [100, 200], // 3D (r=0, z=zMin) 映射到图面
    zPos: 1,
    rSign: 1,
    confidence: 1,
    source: 'hint',
  };

  it('直径序列两端点跨竖直轴两侧(x 相对 origin_x 异号),base 沿 y 阶梯单调', () => {
    const { dims } = planDimsDetailed(VERTICAL_FEATURE, [], [verticalAnchor]);
    const diameterDims = dims.filter((d) => d.kind === 'diameter');
    expect(diameterDims.length).toBe(2);

    const originX = verticalAnchor.origin[0];
    for (const d of diameterDims) {
      expect(d.instr.type).toBe('diameter_linear');
      if (d.instr.type !== 'diameter_linear') continue;
      const r = d.value! / 2;
      const seg = VERTICAL_FEATURE.steps.find((s) => Math.abs(s.rStart - r) < 1e-6)!;
      const zMid = (seg.zStart + seg.zEnd) / 2;
      const expP1 = sectionPoint(verticalAnchor, r, zMid, 0);
      const expP2 = sectionPoint(verticalAnchor, -r, zMid, 0);
      expect(d.instr.p1).toEqual(expP1);
      expect(d.instr.p2).toEqual(expP2);
      // 竖直轴两侧:两端点 x 相对 origin_x 异号(vertical 时 cross 轴是 x)。
      expect((d.instr.p1[0] - originX) * (d.instr.p2[0] - originX)).toBeLessThan(0);
      // 两端点 y(沿轴)相同——同一 z。
      expect(d.instr.p1[1]).toBeCloseTo(d.instr.p2[1], 6);
    }

    // base 阶梯沿 y(along):按直径升序,y 严格单调。
    const sorted = [...diameterDims].sort((a, b) => a.value! - b.value!);
    const baseYs = sorted.map((d) => {
      if (d.instr.type !== 'diameter_linear') throw new Error('unreachable');
      return d.instr.base[1];
    });
    const inc = baseYs.every((v, i) => i === 0 || v > baseYs[i - 1]);
    const dec = baseYs.every((v, i) => i === 0 || v < baseYs[i - 1]);
    expect(inc || dec).toBe(true);
  });
});
