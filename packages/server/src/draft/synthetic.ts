// 合成金标生成器:从 FeatureReport(Task 5 特征深化的输出)反向生成"未标注"的
// DXF 图纸——轴向视图(同心圆序列 + 孔组圆阵)与剖视图(母线折线镜像成全剖轮廓),
// 两簇隔开摆放。供 Task 1/2/3/6(dxf-read/dxf-inject/dxf-dim/evaluator)在同一份
// 自产数据上闭环验证:读(parseDxf)→ 注(injectEntities + dxf-dim)→ 评
// (extractAnswers/compareAnnotations),不依赖任何客户文件。
//
// scale 语义:generateGoldDxf({scale}) 的 scale 是"图纸尺寸 = 真实尺寸 × scale"
// (如 1:2 → scale=0.5)。本模块只画未标注的几何(所有坐标均按 scale 缩放);
// 标注(含真实值)由 dxf-dim 构造器另行注入,真值写死在 textOverride 里——
// 评测器侧因此完全不需要知道 scale。

import type { FeatureReport } from './semantics.js';

export interface GoldPart {
  stepPath: string;
  sectionProfile: { r: number; z1: number; z2: number }[];
  expectedDims: { kind: string; value: number }[];
}

const LAYER = '0';

type Pair = [number, string];

/** 6 位小数截断消浮点噪声,再转回数字剥离尾随 0(如 20.000000 → '20')。 */
function fmt(v: number): string {
  return Number(v.toFixed(6)).toString();
}

/** 组码拼装(与 test/draft/dxf-fixtures.ts 的 mk 手段一致,自产自销格式统一)。 */
function mk(pairs: Pair[]): string {
  return pairs.map(([c, v]) => `${String(c).padStart(3)}\n${v}`).join('\n') + '\n';
}

/**
 * 台阶/内孔序列 (r, zStart, zEnd) → 半轮廓折线顶点(局部坐标,z 为横轴/长度方向,
 * r 为纵轴/半径方向,按 zStart 升序排列)→ 镜像(r → −r,逆序拼接)得到闭合
 * 全剖轮廓。LWPOLYLINE 的 closed 标志会自动连接首尾顶点,故左右两处端面封口线
 * 无需显式追加顶点——首尾闭合连线本身就是端面。
 *
 * 注意(与 semantics.ts 已披露的结构性缺口一致):StepSegment.kind==='cone' 时
 * rStart===rEnd(同值近似,FaceInfo 目前不含锥面参数),因此本函数按矩形段处理
 * 每个 segment(用其唯一的 r 值画两条水平边),画不出斜线——若后续 occt-ops.ts
 * 回补锥面参数,这里应改用 (rStart,zStart)→(rEnd,zEnd) 的斜线顶点。
 */
function buildProfilePoints(
  segments: { r: number; zStart: number; zEnd: number }[],
): [number, number][] {
  const sorted = [...segments].sort((a, b) => a.zStart - b.zStart);
  const top: [number, number][] = [];
  for (const s of sorted) {
    top.push([s.zStart, s.r]);
    top.push([s.zEnd, s.r]);
  }
  const bottom: [number, number][] = top
    .slice()
    .reverse()
    .map(([z, r]): [number, number] => [z, -r]);
  return [...top, ...bottom];
}

class EntityBuilder {
  private handleCounter: number;
  readonly texts: string[] = [];

  constructor(seed: number) {
    this.handleCounter = seed;
  }

  private nextHandle(): string {
    const h = this.handleCounter.toString(16).toUpperCase();
    this.handleCounter += 1;
    return h;
  }

  /** 生成结束后,$HANDSEED 应设的下一个可用句柄(十六进制)。 */
  get nextSeedHex(): string {
    return this.handleCounter.toString(16).toUpperCase();
  }

  circle(cx: number, cy: number, r: number): void {
    this.texts.push(
      mk([
        [0, 'CIRCLE'], [5, this.nextHandle()], [8, LAYER],
        [10, fmt(cx)], [20, fmt(cy)], [40, fmt(r)],
      ]).trim(),
    );
  }

  polyline(pts: [number, number][], closed: boolean): void {
    const pairs: Pair[] = [
      [0, 'LWPOLYLINE'], [5, this.nextHandle()], [8, LAYER],
      // 子类标记(100/AcDbEntity、100/AcDbPolyline):我们自己的 dxf-read.ts 解析器
      // 按组码直取,忽略与已知字段无关的组码,加这两行不影响任何既有测试;但
      // ezdxf(P1b Task 4 sidecar 用它 recover.readfile 读金标 DXF 作为标注底图)
      // 对 LWPOLYLINE 缺 AcDbPolyline 子类标记判定为硬错误(CIRCLE/LINE 等简单
      // 实体不受影响),故补齐以保持金标 DXF 可被 ezdxf 正常读取。
      [100, 'AcDbEntity'], [100, 'AcDbPolyline'],
      [90, String(pts.length)], [70, closed ? '1' : '0'],
    ];
    for (const [x, y] of pts) pairs.push([10, fmt(x)], [20, fmt(y)]);
    this.texts.push(mk(pairs).trim());
  }
}

/**
 * 两簇间距(evaluator 聚类不并簇的保证):间距 g 必须超过 evaluator.ts 的聚类
 * 阈值 CLUSTER_GAP_FRACTION(3%)× 全图对角线,这里取 3 倍余量,令 g 恰为
 * **布局后**全图对角线的 10%。注意 g 加大会反过来增大全图对角线,构成不动点
 * 方程(全图宽 = 轴向视图宽 2A + 间距 g + 剖视图长 L,高 = 2A——A 已含剖视
 * 轮廓最大半径,高不会超过 2A):
 *   g = F × hypot(g + 2A + L, 2A),F = 0.10
 * 两边平方即一元二次,取正根得闭式解(精确解出不动点,无迭代误差):
 *   (1−F²)·g² − 2F²·c·g − F²·(c² + H²) = 0,c = 2A+L,H = 2A
 *   g = F·(F·c + √(c² + (1−F²)·H²)) / (1−F²)
 * 由此无论零件形状多细长(A 小、L 大,固定倍数间距会被大对角线的 3% 阈值
 * 吞并的形状),g/对角线 恒为 10% > 3%,聚类必得 2 簇。
 */
function solveClusterGap(A: number, L: number): number {
  const F = 0.1;
  const c = 2 * A + L;
  const H = 2 * A;
  return (F * (F * c + Math.sqrt(c * c + (1 - F * F) * H * H))) / (1 - F * F);
}

/**
 * 从 FeatureReport 生成未标注 DXF:
 * - 轴向视图(圆心在原点):每个 steps/bores 段一个同心圆(半径 = rStart×scale);
 *   每个孔组一圈均布小圆(分布圆半径 = boltCircleDiameter/2×scale,孔径 = diameter×scale)。
 * - 剖视图(沿 x 正方向偏移):steps 的母线折线镜像成全剖轮廓(见
 *   buildProfilePoints);若存在 bores,额外画一条内孔轮廓折线。
 * - 两簇间距挂钩 evaluator 的聚类阈值(见 solveClusterGap:布局后全图对角线
 *   的 10%,3 倍余量于 3% 阈值),extractAnswers 对任意形状均聚成 2 簇。
 * - opts.holeStartDeg(可选,默认 0,向后兼容):孔阵第一个孔的起始角,供
 *   P1b Task 2(view-match.ts 的孔阵转角求解)测试非零起始角场景——原实现
 *   孔阵恒从 0° 开始画,画不出"转角"这个待解未知量。
 */
export function generateGoldDxf(features: FeatureReport, opts: { scale: number; holeStartDeg?: number }): Buffer {
  const { scale, holeStartDeg = 0 } = opts;
  const holeStartRad = (holeStartDeg * Math.PI) / 180;
  const builder = new EntityBuilder(0x100);

  const steps = features.steps;
  const allSegs = [...features.steps, ...features.bores];
  const zMin = allSegs.length > 0 ? Math.min(...allSegs.map((s) => s.zStart)) : 0;
  const zMax = allSegs.length > 0 ? Math.max(...allSegs.map((s) => s.zEnd)) : 0;
  // 轴向视图的径向 extent:台阶/内孔同心圆之外,还纳入孔组的最外缘
  // (分布圆半径 + 孔自身半径)——孔阵可能伸出最大台阶圆(如法兰边缘孔)。
  const axialRadiusReal = Math.max(
    0,
    ...allSegs.map((s) => s.rStart),
    ...features.holeGroups.map((h) => h.boltCircleDiameter / 2 + h.diameter / 2),
  );

  // ---- 轴向视图:同心圆(各台阶/内孔直径)+ 孔组圆阵 ----
  const axialCenter: [number, number] = [0, 0];
  for (const s of [...features.steps, ...features.bores]) {
    builder.circle(axialCenter[0], axialCenter[1], s.rStart * scale);
  }
  for (const hg of features.holeGroups) {
    const bcr = (hg.boltCircleDiameter / 2) * scale;
    const hr = (hg.diameter / 2) * scale;
    for (let i = 0; i < hg.count; i++) {
      const theta = holeStartRad + (i * 2 * Math.PI) / hg.count;
      builder.circle(axialCenter[0] + bcr * Math.cos(theta), axialCenter[1] + bcr * Math.sin(theta), hr);
    }
  }

  // ---- 剖视图:母线折线镜像成全剖轮廓,摆在轴向视图右侧,间距见 solveClusterGap ----
  const A = axialRadiusReal * scale;
  const L = (zMax - zMin) * scale;
  const sectionOffsetX = A + solveClusterGap(A, L);
  const outerPts = buildProfilePoints(steps.map((s) => ({ r: s.rStart, zStart: s.zStart, zEnd: s.zEnd })));
  const outerScaled: [number, number][] = outerPts.map(([z, r]) => [
    sectionOffsetX + (z - zMin) * scale,
    r * scale,
  ]);
  if (outerScaled.length > 0) builder.polyline(outerScaled, true);

  if (features.bores.length > 0) {
    const borePts = buildProfilePoints(
      features.bores.map((s) => ({ r: s.rStart, zStart: s.zStart, zEnd: s.zEnd })),
    );
    const boreScaled: [number, number][] = borePts.map(([z, r]) => [
      sectionOffsetX + (z - zMin) * scale,
      r * scale,
    ]);
    builder.polyline(boreScaled, true);
  }

  const entityText = builder.texts.join('\n');
  const handseed = builder.nextSeedHex;

  const doc =
    mk([
      [0, 'SECTION'], [2, 'HEADER'],
      [9, '$ACADVER'], [1, 'AC1015'],
      [9, '$HANDSEED'], [5, handseed],
      [0, 'ENDSEC'],
    ]) +
    mk([
      [0, 'SECTION'], [2, 'TABLES'],
      [0, 'TABLE'], [2, 'LAYER'], [0, 'LAYER'], [2, '0'], [70, '0'], [0, 'ENDTAB'],
      [0, 'TABLE'], [2, 'DIMSTYLE'], [0, 'DIMSTYLE'], [2, 'GB-35'], [70, '0'], [0, 'ENDTAB'],
      [0, 'ENDSEC'],
    ]) +
    mk([[0, 'SECTION'], [2, 'BLOCKS'], [0, 'ENDSEC']]) +
    mk([[0, 'SECTION'], [2, 'ENTITIES']]) +
    (entityText ? entityText + '\n' : '') +
    mk([[0, 'ENDSEC']]) +
    mk([[0, 'EOF']]);

  return Buffer.from(doc, 'ascii');
}

/**
 * 从 FeatureReport 推导"应标注清单"(P1b 的 dim-planner 将复用此推导):
 * - 每个台阶/内孔段一条 diameter(值 = 直径 = rStart×2;kind==='cone' 段
 *   rStart===rEnd 的同值近似同样适用于此)。
 * - 外轮廓(steps)总长一条 linear(zMax−zMin),外轮廓每段长各一条 linear
 *   (内孔深度不计入本清单——bore 的深度标注留给 P1b 按具体图纸惯例决定)。
 * - 每个孔组一条 leader(值 = 孔径,螺纹规格留给 P1b 按 threadSpec 决定文字形式)。
 */
export function expectedDimsOf(features: FeatureReport): { kind: string; value: number }[] {
  const dims: { kind: string; value: number }[] = [];

  for (const s of [...features.steps, ...features.bores]) {
    dims.push({ kind: 'diameter', value: s.rStart * 2 });
  }

  if (features.steps.length > 0) {
    const zMin = Math.min(...features.steps.map((s) => s.zStart));
    const zMax = Math.max(...features.steps.map((s) => s.zEnd));
    dims.push({ kind: 'linear', value: zMax - zMin });
    for (const s of features.steps) {
      dims.push({ kind: 'linear', value: s.zEnd - s.zStart });
    }
  }

  for (const hg of features.holeGroups) {
    dims.push({ kind: 'leader', value: hg.diameter });
  }

  return dims;
}
