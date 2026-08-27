// 排图纯函数(路线B第二步,spec: 2026-07-08-caliper-hlr-full-drawing-design.md):
// 把 hlrProject 的两个视图(世界原点投影帧)平移到图纸坐标,产出全部图面图元,
// 并直接构造 dim-planner 消费的 AxialMatch/SectionAnchor——投影/比例/摆放自定,
// 自己就是权威,不走 view-match 反解(生成路线相对注入路线的结构性优势)。
// scale 恒为 1(对齐客户 1:1 制式);回转轴竖直(axisDir='vertical',对齐客户)。
import type { HlrViewResult, HlrEdge, FaceInfo } from '../../geometry/protocol.js';
import type { FeatureReport } from '../semantics.js';
import type { AxialMatch, SectionAnchor } from '../view-match.js';
import { hatchLines } from './svg.js';

export type V3 = [number, number, number];
const cross = (a: V3, b: V3): V3 =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export type Prim =
  | { kind: 'circle'; c: [number, number]; r: number }
  | { kind: 'arc'; c: [number, number]; r: number; a0Deg: number; a1Deg: number }
  | { kind: 'polyline'; pts: number[]; closed: boolean }
  | { kind: 'line'; p0: [number, number]; p1: [number, number] };
export interface DrawingPrimitives { solid: Prim[]; hidden: Prim[]; hatch: Prim[]; center: Prim[] }
export interface DrawingLayout {
  primitives: DrawingPrimitives;
  axial: AxialMatch;
  anchor: SectionAnchor;
  zMin: number;
  warnings: string[];
}

const CENTERLINE_EXT = 5; // 中心线超出轮廓外伸(mm,GB 习惯 2-5)
const HATCH_DENOM = 30;   // 剖面线间距 = 剖面轮廓 bbox 短边 / 30(与 svg.ts 同感)

interface Bounds { minX: number; minY: number; maxX: number; maxY: number }
function edgeBounds(view: HlrViewResult): Bounds {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const eat = (x: number, y: number) => {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  };
  for (const e of view.edges) {
    if (e.kind === 'circle') { eat(e.c[0] - e.r, e.c[1] - e.r); eat(e.c[0] + e.r, e.c[1] + e.r); }
    else for (let i = 0; i < e.pts.length; i += 2) eat(e.pts[i], e.pts[i + 1]);
  }
  for (const l of view.sectionLoops) for (let i = 0; i < l.length; i += 2) eat(l[i], l[i + 1]);
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 0; maxY = 0; }
  return { minX, minY, maxX, maxY };
}

// 簇间距闭式解:间距 g 须为布局后全图对角线的 10%(3 倍余量于 evaluator 3% 聚类
// 阈值)。不动点方程与 synthetic.ts solveClusterGap 同源(那边按其自身布局参数化,
// 故本地重解不共享):全图高 = c + g(c = 两视图高度和),宽 = W:
//   g = F·hypot(c+g, W),F=0.1 → (1−F²)g² − 2F²cg − F²(c²+W²) = 0,取正根。
function solveGap(c: number, W: number): number {
  const F = 0.1;
  return (F * (F * c + Math.sqrt(c * c + (1 - F * F) * W * W))) / (1 - F * F);
}

function translateEdge(e: HlrEdge, dx: number, dy: number): Prim {
  if (e.kind === 'circle') {
    const c: [number, number] = [e.c[0] + dx, e.c[1] + dy];
    const full = Math.abs(Math.abs(e.a1 - e.a0) - Math.PI * 2) < 1e-9;
    if (full) return { kind: 'circle', c, r: e.r };
    // DXF ARC 恒逆时针:ccw 时 a0→a1;cw 时端点对调后即为逆时针同一段弧
    const [s, t] = e.ccw ? [e.a0, e.a1] : [e.a1, e.a0];
    const deg = (a: number) => ((a * 180) / Math.PI % 360 + 360) % 360;
    return { kind: 'arc', c, r: e.r, a0Deg: deg(s), a1Deg: deg(t) };
  }
  const pts: number[] = [];
  for (let i = 0; i < e.pts.length; i += 2) pts.push(e.pts[i] + dx, e.pts[i + 1] + dy);
  return { kind: 'polyline', pts, closed: false };
}

export function layoutDrawing(args: {
  sectionView: HlrViewResult; topView: HlrViewResult;
  axisDir: V3; axisPoint: V3; n: V3;
  features: FeatureReport; faces: FaceInfo[];
}): DrawingLayout {
  const { sectionView, topView, features, faces } = args;
  const axis = norm(args.axisDir);
  const n = norm(args.n);
  const warnings: string[] = [...sectionView.warnings, ...topView.warnings];

  // ── 帧(与第一步 hlrProject 的 viewDef 一一对应,世界原点投影)──
  // 全剖:dir=−n → zdir=n;xdir=norm(up×zdir)=norm(axis×n);v 轴=up=axis
  const xdirS = norm(cross(axis, n));
  const uAxis = dot(args.axisPoint, xdirS); // 轴线在全剖视图的 u 坐标
  const zA = dot(args.axisPoint, axis);     // 轴向坐标零点(features 的 z 相对 axisPoint)
  // 俯视:dir=−axis → zdir=axis;xdir=norm(up×zdir)=norm(n×axis);v 轴=n
  const xdirT = norm(cross(n, axis));
  const centerT: [number, number] = [dot(args.axisPoint, xdirT), dot(args.axisPoint, n)];

  // ── zMin(与 dim-planner.ts:93 同款公式)──
  const segs = [...features.steps, ...features.bores];
  if (features.revolution === null || segs.length === 0) {
    throw new Error('layoutDrawing 需要回转体特征(revolution + steps/bores)');
  }
  const zMin = Math.min(...segs.map((s) => s.zStart));

  // ── 排图:全剖不动(translate 0),俯视置于下方、圆心 x 对齐轴线 ──
  const bS = edgeBounds(sectionView);
  const bT = edgeBounds(topView);
  const gap = solveGap((bS.maxY - bS.minY) + (bT.maxY - bT.minY),
    Math.max(bS.maxX - bS.minX, bT.maxX - bT.minX));
  const dxT = uAxis - centerT[0];
  const dyT = bS.minY - gap - bT.maxY;

  // ── 图元 ──
  const prims: DrawingPrimitives = { solid: [], hidden: [], hatch: [], center: [] };
  for (const [view, dx, dy] of [[sectionView, 0, 0], [topView, dxT, dyT]] as const) {
    for (const e of view.edges) {
      (e.cls === 'hidden' ? prims.hidden : prims.solid).push(translateEdge(e, dx, dy));
    }
  }
  // 剖面线:轮廓在全剖帧,translate=[0,0],直接喂 hatchLines
  if (sectionView.sectionLoops.length > 0) {
    let w = Infinity, h = Infinity;
    { // 轮廓自身 bbox 定间距
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const l of sectionView.sectionLoops) for (let i = 0; i < l.length; i += 2) {
        minX = Math.min(minX, l[i]); maxX = Math.max(maxX, l[i]);
        minY = Math.min(minY, l[i + 1]); maxY = Math.max(maxY, l[i + 1]);
      }
      w = maxX - minX; h = maxY - minY;
    }
    const spacing = Math.max(Math.min(w, h) / HATCH_DENOM, 0.5);
    for (const [x0, y0, x1, y1] of hatchLines(sectionView.sectionLoops, spacing)) {
      prims.hatch.push({ kind: 'line', p0: [x0, y0], p1: [x1, y1] });
    }
  } else {
    warnings.push('全剖视图无剖面轮廓,剖面线缺失');
  }
  // 中心线:全剖轴线(竖)、俯视十字、孔组分布圆
  prims.center.push({ kind: 'line',
    p0: [uAxis, bS.minY - CENTERLINE_EXT], p1: [uAxis, bS.maxY + CENTERLINE_EXT] });
  const cT: [number, number] = [centerT[0] + dxT, centerT[1] + dyT];
  prims.center.push({ kind: 'line',
    p0: [bT.minX + dxT - CENTERLINE_EXT, cT[1]], p1: [bT.maxX + dxT + CENTERLINE_EXT, cT[1]] });
  prims.center.push({ kind: 'line',
    p0: [cT[0], bT.minY + dyT - CENTERLINE_EXT], p1: [cT[0], bT.maxY + dyT + CENTERLINE_EXT] });
  for (const g of features.holeGroups) {
    prims.center.push({ kind: 'circle', c: cT, r: g.boltCircleDiameter / 2 });
  }

  // ── 自构造配准结构体(字段消费面见 Global Constraints;配准审计字段填占位)──
  const anchor: SectionAnchor = {
    kind: 'section', viewId: 0, scale: 1, axisDir: 'vertical',
    origin: [uAxis, zA + zMin], zPos: 1, rSign: 1, confidence: 1, source: 'auto',
  };
  // rotationDeg:取孔数最多的孔组第一孔面心的图面相位(3D 真值直接投影,确定性)。
  // 多孔组相位不同时其余组引线可能略偏——与方案 A 单 rotationDeg 的既有限制一致。
  let rotationDeg = 0;
  const grp = [...features.holeGroups].sort((a, b) => b.count - a.count)[0];
  if (grp && grp.faceIds.length > 0) {
    const f = faces.find((x) => x.faceId === grp.faceIds[0]);
    if (f) {
      const hu = dot(f.center as V3, xdirT) + dxT;
      const hv = dot(f.center as V3, n) + dyT;
      rotationDeg = (Math.atan2(hv - cT[1], hu - cT[0]) * 180) / Math.PI;
    } else warnings.push(`孔组首孔 face ${grp.faceIds[0]} 不在 faces 里,rotationDeg 回退 0`);
  }
  const axial: AxialMatch = {
    kind: 'axial', viewId: 1, scale: 1, center: cT, rotationDeg,
    confidence: 1, matchedCircles: [],
  };

  return { primitives: prims, axial, anchor, zMin, warnings };
}
