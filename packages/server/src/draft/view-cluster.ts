// 视图分割共享模块:把一份 DXF 文档的几何实体聚成若干"视图簇"(并查集,阈值=
// 全图对角线的 3%),并对每个簇做粗分类(axial/section/other)。原为
// evaluator.ts 的 buildClusters 私有实现,现迁出为共享模块——evaluator 消费
// 本模块产出聚类结果(assign 逐点找最近簇,用于 DIMENSION/MTEXT 归属),
// P1b 的 view-match.ts 消费 ViewRegion 的 circles/segments/kind 做配准。
//
// 迁移承诺:聚类算法(entityBbox/bboxGap/并查集/CLUSTER_GAP_FRACTION=0.03)与
// evaluator.ts 原实现逐行一致,行为零改变——26 个既有 evaluator 测试 +
// synthetic 的簇断言即回归保障(见 p1b-task-1-report.md)。

import type { DxfBlock, DxfDocument, DxfEntity } from './dxf-model.js';

export type Bbox = [number, number, number, number]; // [minX, minY, maxX, maxY]

export interface ViewCircle {
  cx: number;
  cy: number;
  r: number;
}

export interface ViewSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface ViewRegion {
  id: number;
  bbox: Bbox; // minX,minY,maxX,maxY(展开 INSERT 后)
  // 顶层实体拷贝 + INSERT 展开(平移后坐标)。注意:顶层只含参与聚类的几何
  // 类型(LINE/CIRCLE/ARC/LWPOLYLINE),但 INSERT 展开保留块内全部类型
  // (含 TEXT/MTEXT/DIMENSION)——消费方须按类型开关取用,勿假设纯几何。
  entities: DxfEntity[];
  circles: ViewCircle[]; // CIRCLE + 整圆 ARC(原始起止角差 ≈±360;零扫程弧不计入)
  segments: ViewSegment[]; // LINE + LWPOLYLINE 逐边展开(非整圆 ARC 不进 circles 也不进 segments)
  kind: 'axial' | 'section' | 'other';
}

// 间隙阈值 = 全图对角线的比例 [边研边改]:取 brief 默认的 3%。客户三份实测
// DXF(客户文件 A 已标注/未标注、客户文件 B 未标注)在 parseBlocks 块名/基点修复后
// (INSERT 全部正确展开)于 3% 下均得到"数个大簇(真实视图/标题栏)+ 少量
// 孤立小簇"的合理结果;8%+ 反而会把客户文件 B 全图过度合并成 1 个簇。
// (历史注:块名解析修复前 INSERT 全部展开失败、图框等大块几何缺席,曾据
// 错误数据把阈值调到 8%,该结论已作废——详见 p1a-task-6-report.md
// 「聚类阈值实测(重做)」。)
export const CLUSTER_GAP_FRACTION = 0.03;

// 同心圆判定:圆心聚集半径 < 区域尺寸(bbox 长边)的 2% [边研边改]。
const CONCENTRIC_CENTER_FRACTION = 0.02;
// 同心圆数达到该值 → 判定 'axial'。
const AXIAL_MIN_CONCENTRIC = 3;
// 线段镜像对称判定容差 = 区域尺寸的 2%(与同心圆判定同阶,复用同一量级)。
const SYMMETRY_TOL_FRACTION = 0.02;
// 镜像对称线段占比达到该值 → 判定 'section'。
const SECTION_SYMMETRY_FRACTION = 0.5;
// section 复杂度下限 [边研边改]:镜像对称判定对退化簇恒真(单线段的镜像就是
// 它自身;客户文件实证孤立单线簇会被误判 section),故加两道门槛——
//   1) 线段数 ≥8:最简剖视轮廓(2 段台阶镜像闭合)即 8 条边,单线/三角/矩形
//      等杂簇达不到;
//   2) 簇 bbox 两轴跨度均 > 全图对角线 2%:过滤图纸角落的游离小标记簇与
//      零跨度(单条水平/竖直线)簇。
// 不满足任一门槛直接不参与 section 评估(落 'other')。阈值经三份客户 DXF
// 复测(观察结论见 p1b-task-1-report.md「审查修复」,数值不入库)。
const SECTION_MIN_SEGMENTS = 8;
const SECTION_MIN_SPAN_FRACTION = 0.02;

export function unionBbox(a: Bbox, b: Bbox): Bbox {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

// 两个轴对齐矩形之间的最短距离(重叠或相邻则为 0)。
export function bboxGap(a: Bbox, b: Bbox): number {
  const dx = Math.max(b[0] - a[2], a[0] - b[2], 0);
  const dy = Math.max(b[1] - a[3], a[1] - b[3], 0);
  return Math.hypot(dx, dy);
}

export function pointBboxDist(x: number, y: number, b: Bbox): number {
  const dx = Math.max(b[0] - x, 0, x - b[2]);
  const dy = Math.max(b[1] - y, 0, y - b[3]);
  return Math.hypot(dx, dy);
}

/**
 * 几何实体(LINE/CIRCLE/ARC/LWPOLYLINE)的包围盒;INSERT 展开为其引用块内
 * 全部实体包围盒的并集,再按 `插入点 − 块基点`(组码 10/20 − DxfBlock.basePoint)
 * 平移——**不**考虑 sx/sy/rot [边研边改] 简化:客户图纸里视图级 INSERT 通常
 * 不带缩放/旋转,平移已够用于"划定视图大致范围"这个粗粒度目的;若后续客户
 * 实测证明有非平移布局的反例,需回来补完整仿射变换。
 * ARC 用其所在整圆的包围盒近似(不按起止角裁剪)——聚类只需要"够用的"空间
 * 范围,不追求精确轮廓,换来实现简单。
 */
export function entityBbox(e: DxfEntity, blocks: DxfBlock[], seen: ReadonlySet<string> = new Set()): Bbox | null {
  switch (e.type) {
    case 'LINE':
      return [Math.min(e.x1, e.x2), Math.min(e.y1, e.y2), Math.max(e.x1, e.x2), Math.max(e.y1, e.y2)];
    case 'CIRCLE':
      return [e.cx - e.r, e.cy - e.r, e.cx + e.r, e.cy + e.r];
    case 'ARC':
      return [e.cx - e.r, e.cy - e.r, e.cx + e.r, e.cy + e.r];
    case 'LWPOLYLINE': {
      if (e.pts.length === 0) return null;
      const xs = e.pts.map((p) => p[0]);
      const ys = e.pts.map((p) => p[1]);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }
    case 'INSERT': {
      if (seen.has(e.blockName)) return null; // 防御嵌套 INSERT 循环引用
      const block = blocks.find((b) => b.name === e.blockName);
      if (!block) return null;
      const nextSeen = new Set(seen);
      nextSeen.add(e.blockName);
      let merged: Bbox | null = null;
      for (const be of block.entities) {
        const bb = entityBbox(be, blocks, nextSeen);
        if (!bb) continue;
        merged = merged ? unionBbox(merged, bb) : bb;
      }
      if (!merged) return null;
      // 平移量 = 插入点 − 块基点(块内实体坐标相对块自身坐标系,真实块的基点
      // 常为非零:若直接按插入点平移会整体错位 basePoint 的量)。
      const [bpx, bpy] = block.basePoint ?? [0, 0];
      const dx = e.x - bpx;
      const dy = e.y - bpy;
      return [merged[0] + dx, merged[1] + dy, merged[2] + dx, merged[3] + dy];
    }
    default:
      return null; // TEXT/MTEXT/DIMENSION/UNKNOWN 不参与几何聚类
  }
}

interface Dsu {
  find(x: number): number;
  union(a: number, b: number): void;
}

function makeDsu(n: number): Dsu {
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  return {
    find,
    union(a, b) {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    },
  };
}

// ==================== INSERT 展开(平移,供 ViewRegion.entities 用) ====================

function translateEntity(e: DxfEntity, dx: number, dy: number): DxfEntity {
  switch (e.type) {
    case 'LINE':
      return { ...e, x1: e.x1 + dx, y1: e.y1 + dy, x2: e.x2 + dx, y2: e.y2 + dy };
    case 'CIRCLE':
      return { ...e, cx: e.cx + dx, cy: e.cy + dy };
    case 'ARC':
      return { ...e, cx: e.cx + dx, cy: e.cy + dy };
    case 'LWPOLYLINE':
      return { ...e, pts: e.pts.map(([x, y]): [number, number] => [x + dx, y + dy]) };
    case 'TEXT':
      return { ...e, x: e.x + dx, y: e.y + dy };
    case 'MTEXT':
      return { ...e, x: e.x + dx, y: e.y + dy };
    case 'INSERT':
      return { ...e, x: e.x + dx, y: e.y + dy };
    case 'DIMENSION':
      return { ...e, defX: e.defX + dx, defY: e.defY + dy, textMidX: e.textMidX + dx, textMidY: e.textMidY + dy };
    default:
      return e;
  }
}

/** INSERT 递归展开为其引用块(及嵌套块)内实体的平移后浅拷贝;非 INSERT 原样返回单元素数组。 */
function expandEntity(e: DxfEntity, blocks: DxfBlock[], seen: ReadonlySet<string>): DxfEntity[] {
  if (e.type !== 'INSERT') return [e];
  if (seen.has(e.blockName)) return []; // 防御嵌套 INSERT 循环引用(与 entityBbox 一致)
  const block = blocks.find((b) => b.name === e.blockName);
  if (!block) return [];
  const nextSeen = new Set(seen);
  nextSeen.add(e.blockName);
  const [bpx, bpy] = block.basePoint ?? [0, 0];
  const dx = e.x - bpx;
  const dy = e.y - bpy;
  const out: DxfEntity[] = [];
  for (const be of block.entities) {
    for (const expanded of expandEntity(be, blocks, nextSeen)) {
      out.push(translateEntity(expanded, dx, dy));
    }
  }
  return out;
}

// ==================== 分类:circles/segments 提取 + 分类规则 ====================

// 整圆 ARC:起止角跨度(|a2−a1|)≈360°(方向不限,brief 举例 a1≈a2+360 是其中一种符号情形)。
const FULL_CIRCLE_ARC_TOL_DEG = 1e-3;

function isFullCircleArc(a1: number, a2: number): boolean {
  // 显式排除零扫程:a1≡a2 (mod 360) 但原始角度差 ≈0(如 a1=a2=90,或
  // a1=360/a2=0 这类归一化后相等的写法)是退化零弧——某些 CAD 用它当
  // "全周省略写法",但与真正的零长弧无法区分,保守判 false(宁可漏收,
  // 不猜测语义);只有原始差 ≈±360 的显式全周写法才计入 circles。
  const rawSweep = Math.abs(a2 - a1);
  if (rawSweep < FULL_CIRCLE_ARC_TOL_DEG) return false;
  return Math.abs(rawSweep - 360) < FULL_CIRCLE_ARC_TOL_DEG;
}

function circlesOf(entities: DxfEntity[]): ViewCircle[] {
  const circles: ViewCircle[] = [];
  for (const e of entities) {
    if (e.type === 'CIRCLE') circles.push({ cx: e.cx, cy: e.cy, r: e.r });
    else if (e.type === 'ARC' && isFullCircleArc(e.a1, e.a2)) circles.push({ cx: e.cx, cy: e.cy, r: e.r });
  }
  return circles;
}

function segmentsOf(entities: DxfEntity[]): ViewSegment[] {
  const segments: ViewSegment[] = [];
  for (const e of entities) {
    if (e.type === 'LINE') {
      segments.push({ x1: e.x1, y1: e.y1, x2: e.x2, y2: e.y2 });
    } else if (e.type === 'LWPOLYLINE') {
      const n = e.pts.length;
      const edgeCount = e.closed ? n : n - 1;
      for (let i = 0; i < edgeCount; i++) {
        const [x1, y1] = e.pts[i];
        const [x2, y2] = e.pts[(i + 1) % n];
        segments.push({ x1, y1, x2, y2 });
      }
    }
  }
  return segments;
}

function bboxSize(bbox: Bbox): number {
  return Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1]);
}

/** 同心圆最大簇的大小:圆心聚集半径 < 区域尺寸 2% 的圆并查集分组,取最大组大小。 */
function maxConcentricCount(circles: ViewCircle[], tol: number): number {
  const groups: { cx: number; cy: number; count: number }[] = [];
  for (const c of circles) {
    const g = groups.find((g) => Math.hypot(g.cx - c.cx, g.cy - c.cy) < tol);
    if (g) g.count++;
    else groups.push({ cx: c.cx, cy: c.cy, count: 1 });
  }
  return groups.length > 0 ? Math.max(...groups.map((g) => g.count)) : 0;
}

function segClose(a: ViewSegment, b: ViewSegment, tol: number): boolean {
  const sameDir =
    Math.abs(a.x1 - b.x1) < tol && Math.abs(a.y1 - b.y1) < tol && Math.abs(a.x2 - b.x2) < tol && Math.abs(a.y2 - b.y2) < tol;
  const revDir =
    Math.abs(a.x1 - b.x2) < tol && Math.abs(a.y1 - b.y2) < tol && Math.abs(a.x2 - b.x1) < tol && Math.abs(a.y2 - b.y1) < tol;
  return sameDir || revDir;
}

/** 线段集合关于给定镜像变换的对称占比:每条线段能在集合里找到镜像后的匹配即算对称。 */
function symmetricFraction(segments: ViewSegment[], mirror: (s: ViewSegment) => ViewSegment, tol: number): number {
  if (segments.length === 0) return 0;
  const matched = segments.filter((s) => segments.some((o) => segClose(o, mirror(s), tol))).length;
  return matched / segments.length;
}

/**
 * 分类规则 [边研边改](task-1-brief):
 * - 同心圆(圆心聚集半径 < 区域尺寸 2%)数 ≥3 → 'axial'。
 * - 否则,复杂度过门槛(线段数 ≥8 且 bbox 两轴跨度均 > 全图对角线 2%)且
 *   水平/竖直镜像对称(匹配占比 ≥50%)→ 'section'。
 * - 其余 → 'other'。
 */
function classifyRegion(
  bbox: Bbox,
  circles: ViewCircle[],
  segments: ViewSegment[],
  globalDiagonal: number,
): ViewRegion['kind'] {
  const size = bboxSize(bbox);
  if (size <= 0) return 'other';

  if (maxConcentricCount(circles, size * CONCENTRIC_CENTER_FRACTION) >= AXIAL_MIN_CONCENTRIC) return 'axial';

  // section 复杂度下限(见常量注释):退化簇(单线段镜像恒等于自身、图角
  // 游离小杂簇)不参与对称性评估,直接落 'other'。
  const minSpan = globalDiagonal * SECTION_MIN_SPAN_FRACTION;
  const spanOk = bbox[2] - bbox[0] > minSpan && bbox[3] - bbox[1] > minSpan;
  if (segments.length >= SECTION_MIN_SEGMENTS && spanOk) {
    const tol = size * SYMMETRY_TOL_FRACTION;
    const cx = (bbox[0] + bbox[2]) / 2;
    const cy = (bbox[1] + bbox[3]) / 2;
    const mirrorHorizontal = (s: ViewSegment): ViewSegment => ({ x1: s.x1, y1: 2 * cy - s.y1, x2: s.x2, y2: 2 * cy - s.y2 });
    const mirrorVertical = (s: ViewSegment): ViewSegment => ({ x1: 2 * cx - s.x1, y1: s.y1, x2: 2 * cx - s.x2, y2: s.y2 });
    const frac = Math.max(
      symmetricFraction(segments, mirrorHorizontal, tol),
      symmetricFraction(segments, mirrorVertical, tol),
    );
    if (frac >= SECTION_SYMMETRY_FRACTION) return 'section';
  }

  return 'other';
}

// ==================== clusterViews:聚类(evaluator 同款)+ 分类 ====================

/**
 * 把 DXF 文档的几何实体(LINE/CIRCLE/ARC/LWPOLYLINE/INSERT)聚成视图簇
 * (并查集,间隙阈值 = 全图对角线 × CLUSTER_GAP_FRACTION),并对每簇做
 * axial/section/other 粗分类。簇下标按包围盒左下角排序(确定性输出,
 * 与原 evaluator.buildClusters 行为一致)。
 */
export function clusterViews(doc: DxfDocument): ViewRegion[] {
  interface GeomItem {
    bbox: Bbox;
    entity: DxfEntity;
  }
  const items: GeomItem[] = [];
  for (const e of doc.entities) {
    const bb = entityBbox(e, doc.blocks);
    if (bb) items.push({ bbox: bb, entity: e });
  }
  if (items.length === 0) return [];

  let globalBbox = items[0].bbox;
  for (const it of items.slice(1)) globalBbox = unionBbox(globalBbox, it.bbox);
  const diagonal = Math.hypot(globalBbox[2] - globalBbox[0], globalBbox[3] - globalBbox[1]);
  const threshold = diagonal * CLUSTER_GAP_FRACTION;

  const dsu = makeDsu(items.length);
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (bboxGap(items[i].bbox, items[j].bbox) < threshold) dsu.union(i, j);
    }
  }

  const groups = new Map<number, { bbox: Bbox; entities: DxfEntity[] }>();
  for (let i = 0; i < items.length; i++) {
    const root = dsu.find(i);
    const existing = groups.get(root);
    if (existing) {
      existing.bbox = unionBbox(existing.bbox, items[i].bbox);
      existing.entities.push(items[i].entity);
    } else {
      groups.set(root, { bbox: items[i].bbox, entities: [items[i].entity] });
    }
  }

  // 按左下角排序,使簇的下标在测试/报告里可预期(非算法要求,纯为确定性输出)
  const sortedGroups = [...groups.values()].sort((a, b) => a.bbox[0] - b.bbox[0] || a.bbox[1] - b.bbox[1]);

  return sortedGroups.map((g, id) => {
    // entities:顶层实体拷贝保留,INSERT 替换为其展开(平移后)的内部实体。
    // 注意语义差异:顶层只收参与聚类的几何类型(entityBbox 非 null 者),但
    // INSERT 展开会把块内**全部**类型带进来(含 TEXT/MTEXT/DIMENSION——
    // 客户文件实证块内有大量 MTEXT),消费方按类型开关取用(circlesOf/
    // segmentsOf 即如此),勿假设 entities 纯几何。
    // LWPOLYLINE 的 pts 数组深拷贝:浅拷贝 {...e} 仍共享 pts 内层数组,
    // 消费方原地改坐标会污染 doc(与 translateEntity 的重建 pts 一致)。
    const entities: DxfEntity[] = [];
    for (const e of g.entities) {
      if (e.type === 'INSERT') entities.push(...expandEntity(e, doc.blocks, new Set()));
      else if (e.type === 'LWPOLYLINE') entities.push({ ...e, pts: e.pts.map(([x, y]): [number, number] => [x, y]) });
      else entities.push({ ...e });
    }
    const circles = circlesOf(entities);
    const segments = segmentsOf(entities);
    const kind = classifyRegion(g.bbox, circles, segments, diagonal);
    return { id, bbox: g.bbox, entities, circles, segments, kind };
  });
}
