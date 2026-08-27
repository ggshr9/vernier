// 标注决策六类规则(P1b Task 6,方案 B 落地):把 3D 真值(FeatureReport)+ 视图
// 配准结果(AxialMatch/SectionAnchor)翻译成标注指令(AnnotationInstr,Task 4
// sidecar 权威类型)。坐标一律经 sectionPoint(剖视类)/AxialMatch.center+scale+
// rotationDeg(轴向类)算出——诚实铁律:不量线框,数值一律来自 FeatureReport。
//
// 六类规则(spec §4④,brief 逐行落地):
//   1. 直径序列(steps∪bores 的 cyl 段)→ 剖视 diameter_linear,轮廓外阶梯排列。
//   2. 轴向长度(P1c 收敛为单一链式,见规则 2 函数头注释)→ 剖视另一侧 linear,
//      相邻边界链式(每段一条)+ 总长(zMin→zMax 一条),不再多基准并联。
//   3. 孔组 → 轴向视图 leader(中文均布语句)。
//   3.5(P1c Task 4 新增,见规则 3.5 函数头注释)孔间距角 → 轴向视图 angular
//      (顶点=轴心,值=360/n);孔组编码对齐 → 轴向视图 diameter_linear(分布圆
//      直径 + 孔数/规格文字),与规则 3 的 leader 并存(新增不替代)。
//   4. 倒角(semantics.ts 认定的任意角度,[15°,75°])→ 剖视 leader
//      `{size}x{angle}%%d`(P2 修复:此前只标 45°±1°,30°/60° 等非 45°倒角有
//      识别无规划,是规则缺口——本期放宽到规划全部 semantics 已识别的倒角,
//      角度文字写实际测得值而非硬编码 45)。乘号用 ASCII "x"(P1 修复,见下方
//      "×编码"节),不用 Unicode 全角乘号 "×"。
//   5. 大圆角(r≥5)→ 剖视 radius(圆心经 sectionPoint(anchor, radius, atZ, zMin))。
//      历史注(审查修复):曾以为 FeatureReport.fillets 缺 z 位置真值而跳过,审查
//      指出缺口在 semantics.ts 的 buildFillets 没调 axisProjectExtent(而非 occt-ops
//      缺数据——FaceInfo.center/extent 对 torus 面本就有)。已在本任务给 fillets
//      补 atZ(与 Chamfer.atZ 同款算法),规则 5 恢复为正常产出 radius 指令。
//   6. 角度(cone 段真锥角)→ 本期跳过(semantics.ts 已披露:cone 段 rStart≈rEnd
//      同值近似,没有真实锥角可标)。孔组的角度类需求已由规则 3.5 覆盖
//      (孔间距角,与 cone 真锥角是两件不同的事,规则 6 仍只管 cone 锥角缺口)。
//
// cone 段特别注意(Task 5 审查转交):cone 段的 rStart≈rEnd 是同值近似,
// sectionPoint 对 cone 落点会偏差(90~1000 单位量级,视具体图纸)。规则 1 因此
// **只对 kind==='cyl' 的段直接放置**;cone 段跳过并记录原因(不猜测位置,
// 诚实优先于覆盖率)。
//
// 返回值设计:brief 权威接口是 `planDims(...): PlannedDim[]`(Task 7 编排层
// 消费的正是这个),但"跳过并记录"的诊断信息(cone 段/非 45°倒角/小圆角/
// 锥角缺真值)不适合硬塞进 PlannedDim(其 instr 字段是必填的 AnnotationInstr,
// 没有"这条没有几何"的表达方式)。用 planDimsDetailed 提供 { dims, skipped }
// 两个数组;planDims 只是它的薄包装(dims 部分),对外接口与 brief 完全一致,
// 跳过诊断通过 planDimsDetailed 可测、可查,不是只存在于代码注释里。

import type { FeatureReport, StepSegment } from './semantics.js';
import type { AxialMatch, SectionAnchor } from './view-match.js';
import { sectionPoint } from './view-match.js';
import type { AnnotationInstr } from './sidecar.js';
import type { AnswerDim } from './evaluator.js';

export interface PlannedDim {
  instr: AnnotationInstr;
  kind: AnswerDim['kind'];
  value: number | null;
  viewId: number;
  source: string;
}

/** 跳过诊断(见文件头"返回值设计"):记录哪类规则、为什么没有生成 PlannedDim。 */
export interface SkippedDim {
  kind: AnswerDim['kind'];
  reason: string;
}

export interface DimPlanResult {
  dims: PlannedDim[];
  skipped: SkippedDim[];
}

// ==================== 字高/行距约定([边研边改],报告写选值) ====================
//
// 真实字高(图纸单位,乘 scale 前)。默认 4.0mm——审查从客户 DXF 的 DIMSTYLE
// 读到真值 DIMTXT=4.0mm(GB_LINEAR 等所有样式,$DIMSCALE=1),brief 字面的 "35"
// 是 "3.5"→"35" 的转录错误、"3.5" 也不对。DIMTXT 是绘图规范参数(标注文字多大)、
// 非零件尺寸,读它不违反客户文件纪律(真实尺寸数值才受纪律约束)。
// planDims 暴露可选参 textHeight 覆盖此默认:Task 7 的 annotate 编排会从 doc
// 选中的 dimstyle 读真值传入,本任务先落默认 4.0 + 参数口子。
// 行距 = 2×字高,再乘 scale 缩放到图纸单位。
const DEFAULT_REAL_TEXT_HEIGHT = 4.0;

// 大圆角门槛(brief 原文:"大圆角(fillets r ≥ 5)")。
const FILLET_MIN_RADIUS = 5;

function textHeightPaper(scale: number, realTextHeight: number): number {
  return realTextHeight * scale;
}

function rowSpacingPaper(scale: number, realTextHeight: number): number {
  return 2 * textHeightPaper(scale, realTextHeight);
}

/** 整数不带小数,否则 1 位(brief 原文,直径/倒角尺寸文字通用)。 */
function formatValue(v: number): string {
  const rounded = Math.round(v * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** zMin = min over steps∪bores 的 zStart(sectionPoint 的基准,与 anchorSectionView/
 * matchSectionView 的 zMin 定义完全一致——三处独立计算但公式相同,故意不跨模块
 * 共享一个函数:各自的输入契约不同(matchSectionView 只用 steps∪bores,这里也是),
 * 保持每个模块自包含。 */
function computeZMin(features: FeatureReport): number {
  const all = [...features.steps, ...features.bores];
  return all.length > 0 ? Math.min(...all.map((f) => f.zStart)) : 0;
}

function computeRmax(features: FeatureReport): number {
  const all = [...features.steps, ...features.bores];
  return all.reduce((m, f) => Math.max(m, f.rStart, f.rEnd), 0);
}

/** 给定 z,找 steps∪bores 里离它最近的段(在段内则距离 0),取其 rStart——
 * 用于倒角引线落点(Chamfer 类型本身不带 r,只有 atZ/size/angleDeg,见 semantics.ts;
 * 借相邻段的半径近似倒角边的径向位置,[边研边改]:精确倒角边坐标需要 rStart/rEnd
 * 两端插值,这里只取"够用的"落点,不追求逐像素精确)。 */
function nearestSegmentR(segs: StepSegment[], z: number): number {
  let bestR = 0;
  let bestDist = Infinity;
  for (const s of segs) {
    const dist = z < s.zStart ? s.zStart - z : z > s.zEnd ? z - s.zEnd : 0;
    if (dist < bestDist) {
      bestDist = dist;
      bestR = s.rStart;
    }
  }
  return bestR;
}

/** 垂直 axisDir 方向(cross 轴,即 r 方向在图面上的坐标轴)整体平移一个 delta——
 * 供倒角引线"从落点向外挑出一段"复用,不重新推导 axisDir 判断逻辑。 */
function shiftCross(anchor: SectionAnchor, p: [number, number], delta: number): [number, number] {
  return anchor.axisDir === 'horizontal' ? [p[0], p[1] + delta] : [p[0] + delta, p[1]];
}

// ==================== 规则 1:直径序列(剖视,阶梯排列) ====================
//
// 尺寸线跨轴两侧(±r,p1/p2 经 sectionPoint 精确落在该 z 的轴两侧)、沿该段
// zMid 定位;"轮廓外"靠把 base 沿 z 方向推到 zMin 之外实现(base 与 p1/p2 的
// z 不同,对齐/旋转线性尺寸的偏移只取决于 base 到 p1p2 连线的垂距,不要求
// base 落在 p1p2 上)——按直径升序,偏移量 = (rank+1)×行距,行距=2×字高,
// 故 base 的"along"分量(axisDir=horizontal 时是 x,vertical 时是 y——与
// "阶梯排列"的直觉对应上:该分量正是与 p1p2 连线垂直的方向)严格单调。
function planDiameterSeries(
  features: FeatureReport,
  anchor: SectionAnchor,
  zMin: number,
  realTextHeight: number,
): DimPlanResult {
  const dims: PlannedDim[] = [];
  const skipped: SkippedDim[] = [];
  const segs = [...features.steps, ...features.bores];

  for (const s of segs) {
    if (s.kind === 'cone') {
      skipped.push({
        kind: 'diameter',
        reason: `锥面近似半径(faceId=${s.faceId}),跳过直径标注——semantics.ts 已披露 cone 段 rStart≈rEnd 是同值近似,sectionPoint 落点会显著偏差,诚实优先不标错位置`,
      });
    }
  }

  const cylSegs = segs.filter((s) => s.kind === 'cyl' && s.rStart > 0);
  const sorted = [...cylSegs].sort((a, b) => a.rStart - b.rStart);
  const rowSpacing = rowSpacingPaper(anchor.scale, realTextHeight);

  sorted.forEach((seg, rank) => {
    const zMid = (seg.zStart + seg.zEnd) / 2;
    const p1 = sectionPoint(anchor, seg.rStart, zMid, zMin);
    const p2 = sectionPoint(anchor, -seg.rStart, zMid, zMin);
    const offsetPaper = (rank + 1) * rowSpacing;
    const baseZ = zMin - offsetPaper / anchor.scale;
    const base = sectionPoint(anchor, seg.rStart, baseZ, zMin);
    const diameter = seg.rStart * 2;
    dims.push({
      instr: { type: 'diameter_linear', p1, p2, base, text: `%%c${formatValue(diameter)}` },
      kind: 'diameter',
      value: diameter,
      viewId: anchor.viewId,
      source: `剖视直径序列(${seg.kind} faceId=${seg.faceId},阶梯第 ${rank + 1}/${sorted.length} 档)`,
    });
  });

  return { dims, skipped };
}

// ==================== 规则 2:轴向长度(单一链式 + 总长,P1c 收敛冗余) ====================
//
// 收敛决策(此前 P1c Task 3 曾为凑"复刻客户图 coverage"做多基准并联(zMin/zMax
// 两端)+ 相邻链式的近超集:
// 界线锚点评测证实"复刻客户具体画法"真实覆盖仅 ~9%,密化推不动、只带来
// overDimensionRatio 虚高——现按方案 A"干净初稿"验收口径改为单一链式):
// 真实工程师标轴向长度,每段只标一次(相邻边界链式),外加一条总长,不会
// 同一段从两个基准(zMin/zMax)各标一遍——那是冗余,不是"更完整"。
//
// 边界集 = steps∪bores 的所有 zStart/zEnd 去重排序(每个台阶/孔组端面一个
// z)——不是只用 steps(P1b 原实现的缺口):bore 的端面客户也可能标位置。
//
// 产出 = 链式(相邻边界对,boundaries.length−1 条)+ 总长(zMin→zMax,1 条)。
// 边界数=2 时链式唯一一条本身就等于总长,去重后只保留 1 条(不重复标同一件事)。
//
// 放置("另一侧"):规则 1 的直径尺寸线推到 zMin 之外(z 方向);长度尺寸线
// 改在 r 的负方向外侧(profile 之外),与直径尺寸分区不重叠。避让用通用的
// 区间行分配(贪心区间图着色,见 assignRows):按跨度升序,同行内任意两条的
// z 区间不得真重叠(共享端点不算重叠)——链式段(相邻、天然不重叠)自然落
// 同一行,总长与所有链式段嵌套重叠,单独占一行且排在最外层(跨度最大)。
interface AxialLenCandidate {
  z1: number; // < z2
  z2: number;
  group: 'chain' | 'total';
}

const BOUNDARY_EPS = 1e-6;

/** steps∪bores 的 zStart/zEnd 去重排序(见规则 2 头注释"边界集")。 */
function computeBoundaries(segs: StepSegment[]): number[] {
  const raw = segs.flatMap((s) => [s.zStart, s.zEnd]).sort((a, b) => a - b);
  return raw.filter((z, i) => i === 0 || Math.abs(z - raw[i - 1]) > BOUNDARY_EPS);
}

/** 单一链式候选生成(相邻边界各一条 + 总长一条)+ 去重(同 (z1,z2) 只留一条,
 * group 优先级 chain > total 仅决定 source 文案,边界数=2 时避免总长与唯一
 * 链式段重复计数)。 */
function buildAxialLenCandidates(boundaries: number[]): AxialLenCandidate[] {
  const zLo = boundaries[0];
  const zHi = boundaries[boundaries.length - 1];
  const raw: AxialLenCandidate[] = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    raw.push({ z1: boundaries[i], z2: boundaries[i + 1], group: 'chain' });
  }
  raw.push({ z1: zLo, z2: zHi, group: 'total' });

  const priority: Record<AxialLenCandidate['group'], number> = { chain: 0, total: 1 };
  const dedup = new Map<string, AxialLenCandidate>();
  for (const c of raw) {
    const key = `${c.z1.toFixed(6)}:${c.z2.toFixed(6)}`;
    const existing = dedup.get(key);
    if (!existing || priority[c.group] < priority[existing.group]) dedup.set(key, c);
  }
  return [...dedup.values()];
}

/** 贪心区间图着色:按跨度升序把候选分配到最小可用的行,行内区间不得真重叠
 * (共享端点不算重叠)——链式(不重叠)天然同行,并联(嵌套)各占一行且
 * 跨度越大行号越大。返回与 candidates 同序的行号数组。 */
function assignRows(candidates: AxialLenCandidate[]): number[] {
  const order = candidates
    .map((c, idx) => ({ c, idx }))
    .sort((a, b) => a.c.z2 - a.c.z1 - (b.c.z2 - b.c.z1) || a.c.z1 - b.c.z1);
  const rows: { z1: number; z2: number }[][] = [];
  const rowOf = new Array<number>(candidates.length);
  for (const { c, idx } of order) {
    let placed = -1;
    for (let r = 0; r < rows.length; r++) {
      const overlaps = rows[r].some((occ) => c.z1 < occ.z2 - BOUNDARY_EPS && occ.z1 < c.z2 - BOUNDARY_EPS);
      if (!overlaps) {
        placed = r;
        break;
      }
    }
    if (placed === -1) {
      placed = rows.length;
      rows.push([]);
    }
    rows[placed].push({ z1: c.z1, z2: c.z2 });
    rowOf[idx] = placed;
  }
  return rowOf;
}

const AXIAL_GROUP_LABEL: Record<AxialLenCandidate['group'], string> = {
  chain: '相邻链式',
  total: '总长',
};

function planAxialLengths(
  features: FeatureReport,
  anchor: SectionAnchor,
  zMin: number,
  realTextHeight: number,
): DimPlanResult {
  const dims: PlannedDim[] = [];
  const segs = [...features.steps, ...features.bores];
  const boundaries = computeBoundaries(segs);
  if (boundaries.length < 2) return { dims, skipped: [] };

  const candidates = buildAxialLenCandidates(boundaries);
  const rowOf = assignRows(candidates);

  const Rmax = computeRmax(features);
  const rowSpacing = rowSpacingPaper(anchor.scale, realTextHeight);
  const angle = anchor.axisDir === 'horizontal' ? 0 : 90;

  // 输出顺序按 (行, z1) 排列,纯为 source 文案可读,不影响放置/去重逻辑。
  const withRow = candidates.map((c, idx) => ({ c, row: rowOf[idx] }));
  withRow.sort((a, b) => a.row - b.row || a.c.z1 - b.c.z1);

  for (const { c, row } of withRow) {
    const value = c.z2 - c.z1;
    const p1 = sectionPoint(anchor, 0, c.z1, zMin);
    const p2 = sectionPoint(anchor, 0, c.z2, zMin);
    const offsetPaper = (row + 1) * rowSpacing;
    const base = sectionPoint(anchor, -(Rmax + offsetPaper), (c.z1 + c.z2) / 2, zMin);
    dims.push({
      // text 显式写死真实值(诚实铁律,P1b Task 8 教训):不传 text 时 ezdxf
      // 会按 p1/p2 的图纸(纸面/scale 后)坐标自动量出 actual_measurement——
      // scale≠1 时纸面距离 = 真实值×scale ≠ 真实值,回读会得到"缩小/放大后
      // 的错误值"(金标 flanged-shaft scale=0.5 实测:回读 25 而非真值 50,
      // valueAccuracy 判 wrongValue)。
      instr: { type: 'linear', p1, p2, base, angle, text: formatValue(value) },
      kind: 'linear',
      value,
      viewId: anchor.viewId,
      source: `轴向长度(${AXIAL_GROUP_LABEL[c.group]},第 ${row + 1} 行)`,
    });
  }

  return { dims, skipped: [] };
}

// ==================== 规则 3:孔组引线(轴向视图) ====================
//
// 引线起点简化(brief 原文明示的简化路径):center 沿 rotationDeg 方向偏
// scale×BCD/2——不逐孔核对 matchedCircles 的具体位置(matchedCircles 只带
// r 与 feature 标签,没有逐孔的图面坐标,见 AxialMatch 注释),用同一个
// rotationDeg 代表"孔阵起始角"这一个方向即可(引线只需要指向孔阵存在的
// 大致方位,不是精确捕捉某个孔的圆心)。多孔组共用同一 rotationDeg 是已知
// 简化(rotationDeg 只解出"命中孔数最多的那一组"的起始角,见 view-match.ts
// solveRotation 注释),记入报告。BACKLOG(相位):要给每个孔组各自正确的
// 引线方向,需 AxialMatch 逐组解相位;测试侧还需 generateGoldDxf 支持
// per-group startDeg(现在只有一个全局 holeStartDeg,画不出多组不同相位)。
function planHoleLeaders(features: FeatureReport, axial: AxialMatch, realTextHeight: number): DimPlanResult {
  const dims: PlannedDim[] = [];
  const scale = axial.scale;
  const textH = textHeightPaper(scale, realTextHeight);
  const rad = (axial.rotationDeg * Math.PI) / 180;
  const dir: [number, number] = [Math.cos(rad), Math.sin(rad)];

  for (const hg of features.holeGroups) {
    const bcr = (hg.boltCircleDiameter / 2) * scale;
    const start: [number, number] = [axial.center[0] + bcr * dir[0], axial.center[1] + bcr * dir[1]];
    const extend = textH * 4;
    const end: [number, number] = [start[0] + extend * dir[0], start[1] + extend * dir[1]];
    const textPos: [number, number] = [end[0] + textH * 0.5, end[1]];
    const text = hg.threadSpec
      ? `${hg.count}-${hg.threadSpec} 螺纹孔均布`
      : `${hg.count}-%%c${formatValue(hg.diameter)} 孔均布`;
    dims.push({
      instr: { type: 'leader', vertices: [start, end], text, textPos },
      kind: 'leader',
      value: hg.diameter,
      viewId: axial.viewId,
      source: `孔组引线(n=${hg.count},BCD=${hg.boltCircleDiameter},threadSpec=${hg.threadSpec ?? 'null'})`,
    });
  }

  return { dims, skipped: [] };
}

// ==================== 规则 3.5:孔间距角(angular)+ 孔组编码对齐(diameter) ====================
//
// 背景(P1c Task 1 真图刻画):
//   - 客户 angular 类的值是孔组角间距 360/n(n=孔数),存于图上的 DIMENSION
//     group 42——刻画确认那是**弧度**。本模块的产出走一条不同、更稳的路径:
//     不依赖 group 42 单位(客户文件与我们自己写出的文件不是同一份,不共享
//     那个组码的写法),而是显式给 instr.text 传 `{360/n}%%d`(度)——
//     parseDimText 剥 %%d 后原样返回数值,回读得到的正是这个度数,不经过
//     measurement 通道,天然避开单位换算的坑(sidecar.test.ts 的审计闭环
//     测试已实证:即使不传 text,ezdxf 的 actual_measurement 对 angular 类
//     回读到的也是**度**,不是弧度——但显式 text 更贴近客户写法且不依赖这
//     条经验事实,双重保险)。PlannedDim.value 与 instr.text 统一用**度**,
//     全链路(dim-planner→sidecar→evaluator)口径一致,报告记录该决策。
//   - 客户把孔组描述编码成 DIMDIAMETER(分布圆直径 + 孔数文字),不是 leader
//     (真图刻画确认:leader 极少见,孔组主要靠 diameter 类表达)。
//     取舍:**新增而非替代**——现有 planHoleLeaders(规则 3)保留
//     不动(向后兼容,金标/客户 e2e 既有断言不受影响),本规则单独追加一条
//     diameter_linear(分布圆直径,文字含孔数/规格),两者共存不矛盾:leader
//     指向孔阵方位的引线注释,diameter_linear 是分布圆直径线性尺寸,几何角色
//     不同(不是同一条尺寸线的两种画法),不构成"重复标注同一件事"。
//
// 两条规则都消费同一个 AxialMatch(center/scale/rotationDeg),与规则 3 同构
// (per-AxialMatch 循环里一起产出),故合并放在这一节而不拆两个独立编号。
function holeDirection(rotationDeg: number, extraDeg: number): [number, number] {
  const rad = ((rotationDeg + extraDeg) * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad)];
}

/** 孔间距角:每孔组一条 angular,顶点=轴心,两边=相邻两孔方向(center+沿
 * rotationDeg 与 rotationDeg+360/n 方向,半径=scale×BCD/2)——两射线间夹角
 * 由构造保证精确等于 360/n(与 scale 无关,scale 只缩放半径不改变方向),
 * 故 value/text 直接写 360/n,不依赖 sectionPoint 或量测回读。 */
function planHoleAngular(features: FeatureReport, axial: AxialMatch): DimPlanResult {
  const dims: PlannedDim[] = [];
  const [cx, cy] = axial.center;

  for (const hg of features.holeGroups) {
    const stepDeg = 360 / hg.count;
    const bcr = (hg.boltCircleDiameter / 2) * axial.scale;
    const d1 = holeDirection(axial.rotationDeg, 0);
    const d2 = holeDirection(axial.rotationDeg, stepDeg);
    const dMid = holeDirection(axial.rotationDeg, stepDeg / 2);
    const vertex: [number, number] = [cx, cy];
    const line1End: [number, number] = [cx + bcr * d1[0], cy + bcr * d1[1]];
    const line2End: [number, number] = [cx + bcr * d2[0], cy + bcr * d2[1]];
    // base 略超出分布圆(1.15×),沿两射线角平分线方向——ezdxf add_angular_dim_2l
    // 用 base 定位圆弧标注线到顶点的距离/落在哪一侧,取角平分线上、分布圆外
    // 一点是常见惯例(不与孔阵圆重叠)。
    const base: [number, number] = [cx + bcr * 1.15 * dMid[0], cy + bcr * 1.15 * dMid[1]];
    dims.push({
      instr: { type: 'angular', vertex, line1End, line2End, base, text: `${formatValue(stepDeg)}%%d` },
      kind: 'angular',
      value: stepDeg,
      viewId: axial.viewId,
      source: `孔间距角(n=${hg.count},360/n,BCD=${hg.boltCircleDiameter})`,
    });
  }

  return { dims, skipped: [] };
}

/** 孔组编码对齐:每孔组一条 diameter_linear(分布圆直径),与规则 3 的 leader
 * 共存不替代(见本节头注释"leader vs diameter"取舍)。
 * 几何:p1/p2 是过轴心、沿 rotationDeg+90°方向(与孔组引线方向错开,避免视觉
 * 重叠)的分布圆直径两端;base 沿该方向的垂线偏移(rowSpacing×序号,多孔组
 * 错行,同规则 1 的阶梯惯例)。
 *
 * angle(P1c bug 修复):p1/p2 这条弦一般不水平(方向取决于 rotationDeg),
 * diameter_linear 底层是线性尺寸(ezdxf add_linear_dim),缺省按 angle=0 水平
 * 投影量测——不传 angle 时,量出的 actual_measurement 是弦长在水平方向的投影
 * (被 cos(弦方向角) 腰斩),不是弦长本身,回读得到错误值。显式传入 p1→p2 的
 * 实际角度(atan2)让 ezdxf 按弦方向本身量测,量出真实弦长(=BCD)。
 *
 * text(P1c bug 修复):只写纯 "%%c{BCD}",不再把 "{count}-{spec}" 接在同一个
 * text 里——旧写法 "%%c95 6-M10" 的复合尾巴 parseDimText 按设计拒绝解析(规避
 * "55-M20" 这类反例),回读恒得 null,判 missing。孔数/规格信息本就已经由
 * 规则 3(planHoleLeaders)的独立 leader 表达,这里去掉重复的尾巴不丢信息,
 * 换来 BCD 值可被 parseDimText/审计正确读出。 */
function planHoleGroupDiameter(
  features: FeatureReport,
  axial: AxialMatch,
  realTextHeight: number,
): DimPlanResult {
  const dims: PlannedDim[] = [];
  const [cx, cy] = axial.center;
  const rowSpacing = rowSpacingPaper(axial.scale, realTextHeight);

  features.holeGroups.forEach((hg, idx) => {
    const bcr = (hg.boltCircleDiameter / 2) * axial.scale;
    const d = holeDirection(axial.rotationDeg, 90); // 与孔组引线方向(0°偏移)错开
    const perp: [number, number] = [-d[1], d[0]];
    const p1: [number, number] = [cx + bcr * d[0], cy + bcr * d[1]];
    const p2: [number, number] = [cx - bcr * d[0], cy - bcr * d[1]];
    const offset = (idx + 1) * rowSpacing;
    const base: [number, number] = [p1[0] + perp[0] * offset, p1[1] + perp[1] * offset];
    const angle = (Math.atan2(p2[1] - p1[1], p2[0] - p1[0]) * 180) / Math.PI;
    const text = `%%c${formatValue(hg.boltCircleDiameter)}`;
    dims.push({
      instr: { type: 'diameter_linear', p1, p2, base, text, angle },
      kind: 'diameter',
      value: hg.boltCircleDiameter,
      viewId: axial.viewId,
      source: `孔组分布圆直径(n=${hg.count},threadSpec=${hg.threadSpec ?? 'null'})——P1c Task 4 孔组编码对齐,与规则 3 leader 并存;angle 显式传入避免水平投影腰斩(P1c bug 修复)`,
    });
  });

  return { dims, skipped: [] };
}

// ==================== 规则 4:倒角(剖视,semantics 认定的任意角度) ====================
//
// P2 修复(普适性测试 gen-chamfer-angles 发现):此前只标 |angle-45|≤1° 的倒角,
// 与 semantics.ts 的识别区间 [15°,75°] 不对齐——30°/60° 等非 45°倒角有识别无规划,
// 是规则缺口。现放宽到规划全部 features.chamfers(它们已经是 semantics.ts 筛过的
// 倒角,不需要在这里再过滤角度),文字写实际测得角度而非硬编码 45。
//
// P1 修复(编码 round-trip bug,同一 gen-chamfer-angles 发现):文字乘号用 ASCII
// "x",不用 Unicode 全角乘号 "×"(U+00D7)——ezdxf 写 legacy AC1015 DXF 时按
// 单字节 codepage 编码文字,"×" 不在该 codepage 里,写出后再按 UTF-8 回读得到
// U+FFFD 替换字符,extractChamferSize 的正则匹配不到,判 missing。ASCII "x" 是
// 7-bit,任何单字节 codepage 都能原样往返,彻底避开这类编码坑。
function planChamferLeaders(
  features: FeatureReport,
  anchor: SectionAnchor,
  zMin: number,
  realTextHeight: number,
): DimPlanResult {
  const dims: PlannedDim[] = [];
  const skipped: SkippedDim[] = [];
  const segs = [...features.steps, ...features.bores];
  const textH = textHeightPaper(anchor.scale, realTextHeight);

  for (const ch of features.chamfers) {
    const r = nearestSegmentR(segs, ch.atZ);
    const tip = sectionPoint(anchor, r, ch.atZ, zMin);
    const end = shiftCross(anchor, tip, Math.sign(r || 1) * textH * 3);
    const textPos: [number, number] = [end[0], end[1]];
    dims.push({
      instr: { type: 'leader', vertices: [tip, end], text: `${formatValue(ch.size)}x${formatValue(ch.angleDeg)}%%d`, textPos },
      kind: 'leader',
      value: ch.size,
      viewId: anchor.viewId,
      source: `倒角(faceId=${ch.faceId},z≈${ch.atZ},angle≈${ch.angleDeg.toFixed(1)}°)`,
    });
  }

  return { dims, skipped };
}

// ==================== 规则 5:大圆角(剖视 radius,圆心经 sectionPoint) ====================
//
// 审查修复:fillets 现带 atZ(semantics.ts buildFillets 已补,见规则 5 文件头注释),
// r≥5 的圆角在剖视图上放 radius 指令,圆心 = sectionPoint(anchor, radius, atZ, zMin)
// ——圆角在 +r 侧、沿 atZ 定位。angle(引线拾取方向,度)取 45°:圆角尺寸线惯例
// 斜向引出,45° 是不与横竖尺寸线撞方向的稳妥默认 [边研边改]。r<5 记跳过(太小
// 不标,brief 门槛)。需要 anchor(有 anchor 即蕴含有回转轴,fillets.atZ 有效)。
function planFillets(features: FeatureReport, anchor: SectionAnchor, zMin: number): DimPlanResult {
  const dims: PlannedDim[] = [];
  const skipped: SkippedDim[] = [];
  for (const f of features.fillets) {
    // approxRadius=true 表示半径来自 extent 近似回退(occt-ops.ts 未提供精确
    // minorRadius),值不可靠——不标注,避免把错值写进 DXF(feature-audit 也已把
    // 这类排除出简单集)。实时管线 occt-ops 恒补 minorRadius,此分支为防御性。
    if (f.approxRadius) {
      skipped.push({
        kind: 'radius',
        reason: `圆角(faceId=${f.faceId})半径为 extent 近似值(非精确 B-Rep minorRadius),值不可靠,不标注`,
      });
      continue;
    }
    if (f.radius >= FILLET_MIN_RADIUS) {
      const center = sectionPoint(anchor, f.radius, f.atZ, zMin);
      dims.push({
        instr: { type: 'radius', center, radius: f.radius * anchor.scale, angle: 45, text: `R${formatValue(f.radius)}` },
        kind: 'radius',
        value: f.radius,
        viewId: anchor.viewId,
        source: `大圆角(faceId=${f.faceId},r=${f.radius.toFixed(2)},z≈${f.atZ.toFixed(1)})`,
      });
    } else {
      skipped.push({
        kind: 'radius',
        reason: `圆角(faceId=${f.faceId},r=${f.radius.toFixed(2)})<${FILLET_MIN_RADIUS}mm,不标注`,
      });
    }
  }
  return { dims, skipped };
}

// ==================== 规则 6:角度(cone 段真锥角,本期跳过) ====================
function planConeAngles(features: FeatureReport): DimPlanResult {
  const skipped: SkippedDim[] = [];
  for (const s of [...features.steps, ...features.bores]) {
    if (s.kind === 'cone') {
      skipped.push({ kind: 'angular', reason: `锥角缺真值,待 occt-ops 补(faceId=${s.faceId})` });
    }
  }
  return { dims: [], skipped };
}

// ==================== 编排 ====================
//
// 多视图行为([边研边改],记入报告):sections/axial 均为数组,本实现对每个
// 给定的 SectionAnchor 都完整套用规则 1/2/4/5(剖视类,未跨视图去重——若上层
// 传入同一零件的多个有效剖视锚定,每个都会各自获得完整标注);孔组引线(规则 3)
// 对每个 AxialMatch 各自套用。规则 6(cone 角度)与视图无关,结构性跳过。
// 规则 5(圆角)现依赖剖视 anchor(要 sectionPoint 定位),故也移入 per-section
// 循环;若无任何 section 而存在 r≥5 圆角,记一条跳过(无处放置)。
//
// textHeight(可选,缺省 DEFAULT_REAL_TEXT_HEIGHT=4.0):真实字高(乘 scale 前),
// 见常量注释。Task 7 从 doc dimstyle 读真值传入。
export function planDimsDetailed(
  features: FeatureReport,
  axial: AxialMatch[],
  sections: SectionAnchor[],
  textHeight: number = DEFAULT_REAL_TEXT_HEIGHT,
): DimPlanResult {
  const dims: PlannedDim[] = [];
  const skipped: SkippedDim[] = [];
  const zMin = computeZMin(features);

  for (const anchor of sections) {
    const r1 = planDiameterSeries(features, anchor, zMin, textHeight);
    const r2 = planAxialLengths(features, anchor, zMin, textHeight);
    const r4 = planChamferLeaders(features, anchor, zMin, textHeight);
    const r5 = planFillets(features, anchor, zMin);
    dims.push(...r1.dims, ...r2.dims, ...r4.dims, ...r5.dims);
    skipped.push(...r1.skipped, ...r2.skipped, ...r4.skipped, ...r5.skipped);
  }

  // 无 section 时,r≥5 圆角无处放置(需要剖视坐标系),记跳过——诚实优先。
  if (sections.length === 0) {
    for (const f of features.fillets) {
      if (f.radius >= FILLET_MIN_RADIUS) {
        skipped.push({
          kind: 'radius',
          reason: `大圆角(faceId=${f.faceId},r=${f.radius.toFixed(2)})≥${FILLET_MIN_RADIUS}mm,但无剖视锚定,无处放置半径标注,跳过`,
        });
      }
    }
  }

  const r6 = planConeAngles(features);
  skipped.push(...r6.skipped);

  for (const am of axial) {
    const r3 = planHoleLeaders(features, am, textHeight);
    const r3a = planHoleAngular(features, am);
    const r3b = planHoleGroupDiameter(features, am, textHeight);
    dims.push(...r3.dims, ...r3a.dims, ...r3b.dims);
  }

  return { dims, skipped };
}

/** brief 权威接口:六类规则决策 → 标注指令。跳过诊断见 planDimsDetailed。
 * textHeight 可选(缺省 4.0mm,来源见 DEFAULT_REAL_TEXT_HEIGHT 注释)。 */
export function planDims(
  features: FeatureReport,
  axial: AxialMatch[],
  sections: SectionAnchor[],
  textHeight?: number,
): PlannedDim[] {
  return planDimsDetailed(features, axial, sections, textHeight).dims;
}
