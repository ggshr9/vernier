// 视图配准:把 view-cluster.ts 分类出的 ViewRegion 与 3D 真值(FeatureReport)对齐,
// 解出图纸比例尺(scale)、回转轴在图上的投影(center)与孔阵起始角(rotationDeg)。
// 本文件先落地轴向视图(matchAxialView);剖视配准(matchSectionView/matchViews)
// 是 P1b Task 3,留待后续在本文件继续追加。
//
// 核心算法(brief 原文,一维 RANSAC):图上同心圆的半径序列 R(升序)与 3D 候选
// 半径序列 D(steps∪bores 的 r 去重 + 每个孔组 boltCircleDiameter/2)逐对假设
// scale=R_i/D_j,统计该 scale 下命中的 R 个数(|R−scale·D| < max(0.3·scale,0.15)),
// 取命中数最优的 scale;confidence = 命中数 / 图上同心圆总数;命中率 < 30% 判"两者
// 不是同一零件"(E_MODEL_MISMATCH 的判据,实际抛错在上层编排,本函数只返回 null)。

import type { FeatureReport, HoleGroup, StepSegment } from './semantics.js';
import type { ViewCircle, ViewRegion, ViewSegment } from './view-cluster.js';

export interface AxialMatch {
  kind: 'axial';
  viewId: number;
  scale: number; // 图纸 = 真实 × scale
  center: [number, number]; // 回转轴在图上的投影点
  rotationDeg: number; // 孔阵起始角(解不出时 0 并降置信——见下方"孔阵转角"说明)
  // rotationDeg 由哪个孔组解出(审计用,审查修复新增):该组的 3D 分布圆直径与
  // 图上命中的小圆数。多孔组时取"命中孔数最多的组"(优先规则见 solveRotation
  // 注释);无孔组或图上无命中小圆时缺省(undefined)。
  rotationSource?: { boltCircleDiameter: number; matchedHoles: number };
  confidence: number; // 0..1 = 被解释的同心圆数 / 图上同心圆总数
  // r 取 3D 真值半径(而非图上量出的半径)——matchedCircles 是"这个图上的圆对应
  // 哪个真实特征"的审计记录,下游(dim-planner 等)要的是真值,量图纸没有意义
  // (诚实铁律:数值一律来自 FeatureReport)。
  matchedCircles: { r: number; feature: 'step' | 'bore' | 'boltCircle' | 'hole' }[];
}

// ==================== 常量(RANSAC 参数,[边研边改]——数值来源见文件末尾报告引用) ====================

// 同心圆分组容差 = 区域尺寸(bbox 长边)的 2%——与 view-cluster.ts 的
// CONCENTRIC_CENTER_FRACTION 同量级(分类阶段判"是否 axial"用的同一直觉:圆心
// 聚在一起才算同心)。两处独立定义常量而非共享导出:view-cluster 的分类只需要
// "同心圆数是否 ≥3"这一个布尔判定,view-match 需要的是"哪些圆属于同一个圆心
// 分组"这一更细的分组结果,语义不同,避免跨模块共享一个仅因数值巧合相等的常量。
const CONCENTRIC_CENTER_FRACTION = 0.02;

// 命中判定容差:相对误差 30%(scale 越大容差越宽,补偿小尺寸时的绘图/取整误差)
// 与绝对下限 0.15(图纸单位,通常 mm)——两者取较大值,防止 scale 极小时相对误差
// 趋近 0 导致误判全部失配。数值取自 brief 原文,未经客户图纸实测调参
// (合成金标验证了"能命中该命中的",尚未见到需要收紧的假阳性案例)。
const HIT_TOL_REL = 0.3;
const HIT_TOL_ABS = 0.15;

// 命中率下限:< 30% 判定为"两者不是同一零件"(E_MODEL_MISMATCH 判据),
// 由 matchAxialView 返回 null,上层(Task 6 annotate 编排)负责聚合后决定是否抛错。
const MIN_HIT_RATE = 0.3;
// 命中数绝对下限(审查修复):RANSAC 假设 (R_i, D_j) 自身必然命中(误差恰为 0),
// 任一 scale 假设的命中数下界恒为 1、命中率下界恒为 1/|R|——|R|=3 时下界 33.3%
// ≥ 30%,纯比率门槛对 3 圆视图构成"永不返回 null"的死区。绝对下限 2 消掉纯自证
// 命中;残余风险(接受,记报告):"1 自证 + 1 巧合"的 2 圆命中仍可能骗过门槛,
// 但此时 confidence 已低(2/|R|),上层(Task 6)按置信分二次拦截。
const MIN_HITS_ABS = 2;

// 平局(命中数相同)时,优先取更接近常见制图比例的 scale——1:1/1:2/1:5/1:10/1:15/1:20
// 是国标机械制图常用比例,真实图纸的 scale 大概率落在其中之一,用来打破 RANSAC
// 平局比"任取一个"更可能选对(brief:"平局取 scale 更接近常见制图比例者 [边研边改]")。
const STANDARD_SCALES = [1, 1 / 2, 1 / 5, 1 / 10, 1 / 15, 1 / 20];

function hitTol(scale: number): number {
  return Math.max(HIT_TOL_REL * scale, HIT_TOL_ABS);
}

/** scale 与最近的常见制图比例的相对距离(越小越"标准"),用于打破 RANSAC 命中数平局。 */
function scaleStandardness(scale: number): number {
  return Math.min(...STANDARD_SCALES.map((std) => Math.abs(scale - std) / std));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  return n % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function bboxSize(bbox: ViewRegion['bbox']): number {
  return Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1]);
}

// ==================== 同心圆分组(圆心聚类,取最大组为回转轴) ====================

interface CenterGroup {
  cx: number;
  cy: number;
  circles: ViewCircle[];
}

/** 按圆心距离(< tol)把圆分组;组代表点取组内第一个圆的圆心(仅用于分组判定,
 * 不影响最终 center——最终 center 另外取最大组的圆心中位数,见 matchAxialView)。 */
function groupByCenter(circles: ViewCircle[], tol: number): CenterGroup[] {
  const groups: CenterGroup[] = [];
  for (const c of circles) {
    const g = groups.find((g) => Math.hypot(g.cx - c.cx, g.cy - c.cy) < tol);
    if (g) g.circles.push(c);
    else groups.push({ cx: c.cx, cy: c.cy, circles: [c] });
  }
  return groups;
}

// ==================== 3D 候选半径序列 D ====================

type CandidateFeature = 'step' | 'bore' | 'boltCircle';
interface Candidate {
  r: number;
  feature: CandidateFeature;
}

/** steps∪bores 的 r 去重(同值只保留先出现者的 feature 标签——去重目的是减少
 * RANSAC 假设枚举里的冗余对,不追求"哪个 feature 更优先"这种精细语义)+
 * 每个孔组 boltCircleDiameter/2(孔组候选不与 steps/bores 去重合并——brief 原文
 * "去重 + 每孔组 BCD/2" 已把两者分列)。r<=0 的退化输入过滤掉。 */
function buildCandidates(features: FeatureReport): Candidate[] {
  const stepBore = new Map<number, CandidateFeature>();
  for (const s of features.steps) if (!stepBore.has(s.rStart)) stepBore.set(s.rStart, 'step');
  for (const s of features.bores) if (!stepBore.has(s.rStart)) stepBore.set(s.rStart, 'bore');
  const candidates: Candidate[] = [...stepBore.entries()].map(([r, feature]) => ({ r, feature }));
  for (const hg of features.holeGroups) candidates.push({ r: hg.boltCircleDiameter / 2, feature: 'boltCircle' });
  return candidates.filter((c) => c.r > 0);
}

// ==================== RANSAC:枚举 (R_i, D_j) 假设 scale,取命中数最优 ====================

interface RansacResult {
  scale: number;
  hits: number;
  // 每个命中的 R 对应的最佳(误差最小)候选下标,供 matchedCircles 回填 feature。
  matchedCandidateIdx: (number | null)[]; // 与 R 同序,未命中为 null
}

function evaluateScale(scale: number, R: number[], D: Candidate[]): { hits: number; matchedCandidateIdx: (number | null)[] } {
  const tol = hitTol(scale);
  const matchedCandidateIdx: (number | null)[] = [];
  let hits = 0;
  for (const r of R) {
    let bestIdx: number | null = null;
    let bestErr = Infinity;
    for (let j = 0; j < D.length; j++) {
      const err = Math.abs(r - scale * D[j].r);
      if (err < tol && err < bestErr) {
        bestErr = err;
        bestIdx = j;
      }
    }
    matchedCandidateIdx.push(bestIdx);
    if (bestIdx !== null) hits++;
  }
  return { hits, matchedCandidateIdx };
}

function runRansac(R: number[], D: Candidate[]): RansacResult | null {
  let best: RansacResult | null = null;
  const uniqueR = [...new Set(R)];
  for (const ri of uniqueR) {
    for (const d of D) {
      if (d.r <= 0) continue;
      const scale = ri / d.r;
      if (!(scale > 0) || !Number.isFinite(scale)) continue;
      const { hits, matchedCandidateIdx } = evaluateScale(scale, R, D);
      if (
        !best ||
        hits > best.hits ||
        (hits === best.hits && scaleStandardness(scale) < scaleStandardness(best.scale))
      ) {
        best = { scale, hits, matchedCandidateIdx };
      }
    }
  }
  return best;
}

// ==================== 孔阵转角:小圆 atan2 角集合 mod (360/n) 的众数 ====================
//
// 已知数据缺口(记档,[边研边改]):HoleGroup.center 是组内各孔中心的**平均值**
// (semantics.ts buildHoleGroups),对均布孔阵(n≥2,均布是 buildHoleGroups 的上报
// 前提)而言,径向分量在平均后精确抵消为 0——FeatureReport 结构性地不携带"孔阵
// 起始角"这个 3D 真值,不是本函数没去找,是找不到。因此 rotationDeg 只能是纯
// "读图"量:图上孔阵小圆的 atan2 角对 (360°/count) 取模后的众数,count 取自
// FeatureReport(3D 真值只贡献"有几个孔"这一件事,不贡献起始角)。跟 brief 原文
// "与 3D 孔组起始角差"字面对照有出入,但 3D 无此角可比——记入报告,若后续任务
// 证明确有渠道拿到 3D 起始角(如 HoleGroup 扩展出逐孔 center 数组),需回来改。

interface RotationResult {
  rotationDeg: number;
  rotationSource?: { boltCircleDiameter: number; matchedHoles: number };
  matchedHoles: { r: number; feature: 'hole' }[];
}

function normalizeDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/** 对单个孔组的命中小圆解转角:atan2 角对 (360°/count) 取模的众数(0.5° 聚类容差
 * 吸收浮点噪声,合成金标为精确值;取最大簇的均值)。 */
function solveGroupRotation(matched: ViewCircle[], axisCenter: [number, number], count: number): number {
  const step = 360 / count;
  const modAngles = matched.map((c) => {
    const angle = normalizeDeg((Math.atan2(c.cy - axisCenter[1], c.cx - axisCenter[0]) * 180) / Math.PI);
    return ((angle % step) + step) % step;
  });
  const clusters: { center: number; members: number[] }[] = [];
  for (const a of modAngles) {
    const c = clusters.find((c) => Math.abs(c.center - a) < 0.5);
    if (c) c.members.push(a);
    else clusters.push({ center: a, members: [a] });
  }
  clusters.sort((a, b) => b.members.length - a.members.length);
  const winner = clusters[0];
  return winner.members.reduce((s, v) => s + v, 0) / winner.members.length;
}

/** 找出图上属于孔阵分布圆(圆心离轴心距 ≈ scale×BCD/2 的非同心小圆)的圆,解转角。
 *
 * 多孔组聚合(审查修复):遍历**全部** holeGroups,每个离轴小圆按"到各组预期分布
 * 半径的误差最小"归入至多一个组(两组 BCD 相近时不重复计数),各组的命中小圆全部
 * 进 matchedHoles(真件多圈孔的场景下审计记录须覆盖全部圈,不能首组命中即返回)。
 * rotationDeg 的优先规则(写死):取**命中孔数最多的组**解出的转角;平局取
 * boltCircleDiameter 更大者(外圈孔阵在图上更显著、角分辨率更高);再平局取
 * holeGroups 原顺序在前者(sort 稳定性保证)。
 *
 * 无孔组或图上无命中小圆 → rotationDeg=0、rotationSource 缺省、matchedHoles=[]
 * (brief:"解不出(无孔阵)→ rotationDeg 0 且 confidence 不惩罚")。 */
function solveRotation(
  offAxisCircles: ViewCircle[],
  axisCenter: [number, number],
  scale: number,
  holeGroups: HoleGroup[],
): RotationResult {
  const tol = hitTol(scale);
  interface GroupMatch {
    hg: HoleGroup;
    circles: ViewCircle[];
  }
  const groupMatches: GroupMatch[] = holeGroups
    .filter((hg) => hg.count >= 2) // buildHoleGroups 已过滤,双重防御
    .map((hg) => ({ hg, circles: [] }));

  for (const c of offAxisCircles) {
    const dist = Math.hypot(c.cx - axisCenter[0], c.cy - axisCenter[1]);
    let best: GroupMatch | null = null;
    let bestErr = Infinity;
    for (const gm of groupMatches) {
      const err = Math.abs(dist - scale * (gm.hg.boltCircleDiameter / 2));
      if (err < tol && err < bestErr) {
        bestErr = err;
        best = gm;
      }
    }
    if (best) best.circles.push(c);
  }

  const withHits = groupMatches.filter((gm) => gm.circles.length > 0);
  const matchedHoles = withHits.flatMap((gm) =>
    gm.circles.map(() => ({ r: gm.hg.diameter / 2, feature: 'hole' as const })),
  );
  if (withHits.length === 0) return { rotationDeg: 0, matchedHoles: [] };

  const winner = [...withHits].sort(
    (a, b) => b.circles.length - a.circles.length || b.hg.boltCircleDiameter - a.hg.boltCircleDiameter,
  )[0];
  const rotationDeg = solveGroupRotation(winner.circles, axisCenter, winner.hg.count);

  return {
    rotationDeg,
    rotationSource: { boltCircleDiameter: winner.hg.boltCircleDiameter, matchedHoles: winner.circles.length },
    matchedHoles,
  };
}

// ==================== matchAxialView ====================

export function matchAxialView(region: ViewRegion, features: FeatureReport): AxialMatch | null {
  if (region.circles.length === 0) return null;

  const tol = bboxSize(region.bbox) * CONCENTRIC_CENTER_FRACTION;
  const groups = groupByCenter(region.circles, tol);
  if (groups.length === 0) return null;

  // 回转轴 = 圆心分组里circle 数最多的一组(轴向视图的定义即"该组圆同心且数量
  // 最多"——孔阵小圆各有各的圆心,天然分散在别的组里,不会与主轴组混淆)。
  const axisGroup = [...groups].sort((a, b) => b.circles.length - a.circles.length)[0];
  const axisCenter: [number, number] = [median(axisGroup.circles.map((c) => c.cx)), median(axisGroup.circles.map((c) => c.cy))];

  const R = axisGroup.circles.map((c) => c.r).sort((a, b) => a - b);
  const D = buildCandidates(features);
  if (D.length === 0) return null;

  const best = runRansac(R, D);
  if (!best) return null;

  // E_MODEL_MISMATCH 判据(审查修复):命中数 < max(2, ceil(30%×|R|)) → null。
  // 绝对下限 2 消掉自证命中死区(常量注释详述);比率项对多圆视图仍保持 30% 门槛。
  const minHits = Math.max(MIN_HITS_ABS, Math.ceil(MIN_HIT_RATE * R.length));
  if (best.hits < minHits) return null;
  const hitRate = best.hits / R.length;

  const matchedCircles: AxialMatch['matchedCircles'] = [];
  for (const idx of best.matchedCandidateIdx) {
    if (idx === null) continue;
    const cand = D[idx];
    matchedCircles.push({ r: cand.r, feature: cand.feature });
  }

  // 孔阵转角:轴心组以外的圆才可能是孔阵小圆(同心圆分组已把"共享轴心"的圆
  // 全部划进 axisGroup)。
  const offAxisCircles = groups.filter((g) => g !== axisGroup).flatMap((g) => g.circles);
  const { rotationDeg, rotationSource, matchedHoles } = solveRotation(
    offAxisCircles,
    axisCenter,
    best.scale,
    features.holeGroups,
  );
  matchedCircles.push(...matchedHoles);

  return {
    kind: 'axial',
    viewId: region.id,
    scale: best.scale,
    center: axisCenter,
    rotationDeg,
    ...(rotationSource ? { rotationSource } : {}),
    confidence: hitRate,
    matchedCircles,
  };
}

// ============================================================================
// ==================== P1b Task 3:剖视配准(母线-链投票) ====================
// ============================================================================
//
// 核心思路:由 steps∪bores 构造"母线特征串"——每段贡献一条"沿轴边"(r 常量,
// 长度 = z 跨度),图上剖视轮廓因镜像对称而在 +r 与 −r 两侧各画一条(已知护栏:
// "剖视轮廓上下对称,r 与 −r 都存在";半剖只画一侧,故解释时任一侧命中即可)。
// 图上线段按水平/竖直分箱(容差 1°)并做**共线合并**(审查修复 3a:同向、共线
// 坐标差 <0.5mm、间隙 <5mm 的线段合成链——真实图纸的轮廓线被剖面线边界/打断
// 命令切成碎段,单段↔单段模型在真件上实测只剩 6.5% 置信度,合并后按链配对)。
// 枚举 axisDir 两种假设;对每条母线沿轴边,在同分箱、链总跨度差 <25% 的链里找
// 候选配对,由配对反解 origin(纯平移,无旋转/翻转)投票,峰值(容差 = 对角线
// 0.5%)即 origin(取簇内分量中位数,对少数错票鲁棒);再用**位置覆盖**判定
// (审查修复 3b:预期横/竖坐标 ±0.3mm 处存在同向线材料、且预期 z 窗口内累计
// 覆盖 ≥ 期望长度 40% 即算被解释——对断线鲁棒,不再要求端点一一对应);
// confidence = 被解释母线段的 z 跨度之和 / 全部母线段(含 cone)z 跨度之和。
//
// scale 来源(审查修复 2,"宁可漏标绝不标错"的直接执行):**必须**由调用方给
// scaleHint(matchViews 里由轴向配准定出;Task 6 的 view_hints 是人工通道)。
// 无 hint 的自由搜索已删除——审查实证:轴向失败时自由搜索会让表格区域在错误
// scale 下投出 0.77 的假阳性直接进 matches。
//
// 已知护栏(Task 1/2 留档,本实现的落地点):
// - view-cluster.ts 的 section 分类有表格网格残余误报——本函数不信任上游 kind
//   标签,完全靠"一致的 origin 峰值 + confidence ≥0.5"自证:网格线在给定 scale
//   下至多让一条母线边巧合对齐,confidence 到不了 0.5。
// - 匹配互斥(审查修复 1):每条图上线段(经由其所属链)至多"解释"一条母线边
//   ——greedy 按预期位置误差升序全局唯一分配,消掉"一条图线段被多条不同 r 的
//   母线边重复认领导致 confidence 虚高"的实证问题。
// - cone 段不参与匹配但计入 confidence 分母:semantics.ts 的结构性缺口使 cone
//   段 rStart===rEnd(同值近似),真实图纸上锥面是斜线,"r 常量沿轴边"模型
//   画不出来——让它参与只会产生噪声票;分母保留是诚实处理(真件实测 cone
//   占总 z 跨度 48.4%,confidence 结构性上限 51.6%,见报告)。
// - 非整圆 ARC(圆角弧)不进 view-cluster.ts 的 region.segments,母线特征串也
//   不含 fillets(torus)——confidence 分母只计 cyl/cone 段。

export interface SectionMatch {
  kind: 'section';
  viewId: number;
  scale: number; // 图纸 = 真实 × scale
  origin: [number, number]; // 3D (r=0, z=zMin) 在图上的点
  axisDir: 'horizontal' | 'vertical'; // 回转轴在剖视图上的走向
  confidence: number; // 0..1 = 母线段被图上线段解释的长度(z 跨度)占比
  // 母线段(steps∪bores 的每一段)↔ region.segments 下标;只列"被解释"的段
  // (与 AxialMatch.matchedCircles 同款审计语义——只记证据充分的匹配,未匹配的
  // 段不在这个数组里,但仍计入 confidence 分母,故 array.length < steps.length+bores.length
  // 是正常情形,不代表实现遗漏)。互斥保证(审查修复):同一个 segs 下标在整个
  // segmentMap 里至多出现一次。
  segmentMap: { feature: StepSegment; segs: number[] }[];
}

// 水平/竖直分箱容差(度)——brief 原文"容差 1°"。
const AXIS_ANGLE_TOL_DEG = 1;

// 母线边与图上线段链的长度差判据。brief 原始值 10%(单段↔单段模型);审查修复
// 后配对对象升级为共线合并链(见 buildChains),真实图纸的剖面线边界/打断仍会让
// 链有缺口,长度容忍放宽到 25% [边研边改]。
const SECTION_LENGTH_REL_TOL = 0.25;

// 共线合并(审查修复 3a):同向线段的横/竖坐标差 < 0.5mm 判共线;共线且沿轴
// 间隙 < 5mm(字高量级 [边研边改])合并成链,链总跨度参与长度配对。
const CHAIN_COLLINEAR_TOL = 0.5;
const CHAIN_GAP_TOL = 5;

// origin 投票直方图的聚类容差 = 区域尺寸(对角线)的 0.5%——brief 原文
// "峰值(容差=对角线 0.5%)即 origin"。
const ORIGIN_CLUSTER_FRACTION = 0.005;

// 投票峰值并列/近似并列时不只看最大簇:按票数取前若干簇分别解释一遍,取
// confidence 最优者——真实图纸碎线多、正确峰未必是票数最大峰(实测见报告)。
const ORIGIN_TOP_CLUSTERS = 8;

// 位置覆盖判定(审查修复 3b):给定 origin 后,母线边"被解释"= 预期横/竖坐标
// (±0.3mm)存在同向链、且预期 z 窗口内成员线段累计覆盖 ≥ 期望长度的 40%。
const COVER_CROSS_TOL = 0.3;
const COVER_MIN_FRACTION = 0.4;

// confidence 下限——brief 原文"confidence < 0.5 → skipped"。真实图天花板见
// 文件本节顶部注释与 p1b-task-3-report.md,0.5 不是卡着金标调出来的数字。
const SECTION_MIN_CONFIDENCE = 0.5;

function bboxDiagonal(bbox: ViewRegion['bbox']): number {
  return Math.hypot(bbox[2] - bbox[0], bbox[3] - bbox[1]);
}

function segAngleDeg(s: ViewSegment): number {
  const raw = (Math.atan2(s.y2 - s.y1, s.x2 - s.x1) * 180) / Math.PI;
  return ((raw % 180) + 180) % 180; // 线段无方向性,归一化到 [0,180)
}

function isHorizontalSeg(s: ViewSegment): boolean {
  const a = segAngleDeg(s);
  return Math.min(a, 180 - a) < AXIS_ANGLE_TOL_DEG;
}

function isVerticalSeg(s: ViewSegment): boolean {
  return Math.abs(segAngleDeg(s) - 90) < AXIS_ANGLE_TOL_DEG;
}

// ==================== 母线特征串:steps∪bores 的"沿轴边"(r 常量,长度=z 跨度) ====================

interface GeneratrixEdge {
  feature: StepSegment;
  zSpan: number; // zEnd − zStart(> 0,退化段已过滤)
  zA: number; // zStart − zMin(局部坐标,origin 对应 zA=0)
  zB: number; // zEnd − zMin
  r: number; // rStart(cyl 精确;cone 段不参与匹配,见本节顶部注释)
}

/** steps∪bores 里 z 跨度 >0、r>0 的段构造母线沿轴边;zMin 取全部段的最小 zStart
 * (origin 的定义基准——interface 注释:"3D (r=0, z=zMin) 在图上的点")。
 * cone 段也进 edges(分母要用它的 zSpan),匹配阶段按 feature.kind 过滤。 */
function buildGeneratrixEdges(features: FeatureReport, zMin: number): GeneratrixEdge[] {
  const edges: GeneratrixEdge[] = [];
  for (const f of [...features.steps, ...features.bores]) {
    const zSpan = f.zEnd - f.zStart;
    if (!(zSpan > 0) || !(f.rStart > 0)) continue;
    edges.push({ feature: f, zSpan, zA: f.zStart - zMin, zB: f.zEnd - zMin, r: f.rStart });
  }
  return edges;
}

// ==================== 共线链(审查修复 3a):同向线段合并 ====================
//
// 坐标系约定:along = 沿轴坐标(axisDir='horizontal' 时为 x,'vertical' 时为 y),
// cross = 垂轴坐标(相应地为 y / x)。变换模型(纯平移,无旋转/翻转——已知
// 范围限制,见报告):paper_along = origin_along + scale·(z−zMin),
// paper_cross = origin_cross + scale·(±r)。

interface ChainMember {
  idx: number; // region.segments 下标
  a1: number; // 沿轴区间(a1 < a2)
  a2: number;
}

interface Chain {
  cross: number; // 垂轴坐标(成员均值)
  aMin: number;
  aMax: number;
  members: ChainMember[];
}

function buildChains(segments: ViewSegment[], axisDir: 'horizontal' | 'vertical'): Chain[] {
  interface Item {
    idx: number;
    cross: number;
    a1: number;
    a2: number;
  }
  const items: Item[] = [];
  segments.forEach((s, idx) => {
    const ok = axisDir === 'horizontal' ? isHorizontalSeg(s) : isVerticalSeg(s);
    if (!ok) return;
    const cross = axisDir === 'horizontal' ? (s.y1 + s.y2) / 2 : (s.x1 + s.x2) / 2;
    const a1 = axisDir === 'horizontal' ? Math.min(s.x1, s.x2) : Math.min(s.y1, s.y2);
    const a2 = axisDir === 'horizontal' ? Math.max(s.x1, s.x2) : Math.max(s.y1, s.y2);
    if (!(a2 - a1 > 0)) return; // 零长线段(点)不参与
    items.push({ idx, cross, a1, a2 });
  });

  // 先按 cross 增量分组(与 groupByCenter 同款手法)……
  const lines: { cross: number; items: Item[] }[] = [];
  for (const it of items) {
    const l = lines.find((l) => Math.abs(l.cross - it.cross) < CHAIN_COLLINEAR_TOL);
    if (l) l.items.push(it);
    else lines.push({ cross: it.cross, items: [it] });
  }

  // ……组内按沿轴坐标排序,间隙 < CHAIN_GAP_TOL 的相邻线段并入同一条链。
  const chains: Chain[] = [];
  for (const line of lines) {
    const sorted = [...line.items].sort((a, b) => a.a1 - b.a1);
    let cur: Chain | null = null;
    for (const it of sorted) {
      if (cur && it.a1 - cur.aMax < CHAIN_GAP_TOL) {
        cur.aMax = Math.max(cur.aMax, it.a2);
        cur.members.push({ idx: it.idx, a1: it.a1, a2: it.a2 });
      } else {
        cur = { cross: 0, aMin: it.a1, aMax: it.a2, members: [{ idx: it.idx, a1: it.a1, a2: it.a2 }] };
        chains.push(cur);
      }
    }
    // 链的 cross 代表值:成员 cross 均值(分组代表点是"第一个碰到的",均值更准)。
    for (const c of chains) {
      if (c.cross === 0 && line.items.some((it) => it.idx === c.members[0].idx)) {
        const crossVals = c.members.map((m) => line.items.find((it) => it.idx === m.idx)!.cross);
        c.cross = crossVals.reduce((s, v) => s + v, 0) / crossVals.length;
      }
    }
  }
  return chains;
}

/** 成员区间与窗口 [w1,w2] 的交的并集长度(重叠成员去重),及有贡献的线段下标。 */
function coveredLength(members: ChainMember[], w1: number, w2: number): { len: number; idxs: number[] } {
  const clipped = members
    .map((m) => ({ idx: m.idx, a1: Math.max(m.a1, w1), a2: Math.min(m.a2, w2) }))
    .filter((m) => m.a2 - m.a1 > 0)
    .sort((a, b) => a.a1 - b.a1);
  let len = 0;
  let curEnd = -Infinity;
  const idxs: number[] = [];
  for (const m of clipped) {
    idxs.push(m.idx);
    if (m.a2 <= curEnd) continue;
    len += m.a2 - Math.max(m.a1, curEnd);
    curEnd = m.a2;
  }
  return { len, idxs };
}

/** 把 2D 点按"离最近已有簇心 < tol 即归入"增量分组(与 matchAxialView 的
 * groupByCenter 同款手法),簇按成员数降序排列;返回每簇的成员下标数组。 */
function clusterPointIndices(points: [number, number][], tol: number): number[][] {
  const clusters: { cx: number; cy: number; members: number[] }[] = [];
  points.forEach((p, i) => {
    const c = clusters.find((c) => Math.hypot(c.cx - p[0], c.cy - p[1]) < tol);
    if (c) c.members.push(i);
    else clusters.push({ cx: p[0], cy: p[1], members: [i] });
  });
  clusters.sort((a, b) => b.members.length - a.members.length);
  return clusters.map((c) => c.members);
}

// ==================== 解释(审查修复 1+3b):位置覆盖 + 全局互斥 ====================

interface ExplainResult {
  confidence: number;
  segmentMap: { feature: StepSegment; segs: number[] }[];
}

/** 给定 origin(along/cross 分量)后判定每条 cyl 母线边是否被图上材料解释。
 *
 * 互斥(审查修复 1):候选 (母线边×镜像侧×链) 按垂轴误差升序 greedy 分配,
 * 每条链(从而每条图上线段——一条线段只属于一条链)至多贡献一条母线边的
 * 一侧;同一条长链不能同时"解释"两条不同的母线边(实证问题:idx112 曾被
 * 3 条不同半径的边重复认领,confidence 虚高)。
 *
 * 覆盖(审查修复 3b):(边,侧) 分到的链的成员线段裁剪到预期 z 窗口后取区间
 * 并集,累计长度 ≥ 期望长度 40% 即该侧被解释;任一侧被解释则该边计入
 * confidence 分子(半剖只画一侧,双侧强制会把半剖全判失配)。 */
function explainEdges(
  chains: Chain[],
  cylEdges: GeneratrixEdge[],
  allEdges: GeneratrixEdge[],
  totalZSpan: number,
  scale: number,
  alongOrigin: number,
  crossOrigin: number,
): ExplainResult {
  interface Cand {
    edgeIdx: number;
    sign: 1 | -1;
    chain: Chain;
    err: number;
  }
  const cands: Cand[] = [];
  cylEdges.forEach((edge, edgeIdx) => {
    const w1 = alongOrigin + scale * edge.zA;
    const w2 = alongOrigin + scale * edge.zB;
    for (const sign of [1, -1] as const) {
      const expCross = crossOrigin + scale * sign * edge.r;
      for (const chain of chains) {
        const err = Math.abs(chain.cross - expCross);
        if (err >= COVER_CROSS_TOL) continue;
        if (chain.aMax <= w1 || chain.aMin >= w2) continue; // 与窗口无交,分配无意义
        cands.push({ edgeIdx, sign, chain, err });
      }
    }
  });
  cands.sort((a, b) => a.err - b.err); // 稳定排序:并列时保持 边序×(+,−)×链序 的生成顺序

  const usedChains = new Set<Chain>();
  const perSide = new Map<string, Chain[]>();
  for (const c of cands) {
    if (usedChains.has(c.chain)) continue;
    usedChains.add(c.chain);
    const key = `${c.edgeIdx}:${c.sign}`;
    const list = perSide.get(key);
    if (list) list.push(c.chain);
    else perSide.set(key, [c.chain]);
  }

  const segmentMap: { feature: StepSegment; segs: number[] }[] = [];
  let explainedZSpan = 0;
  cylEdges.forEach((edge, edgeIdx) => {
    const w1 = alongOrigin + scale * edge.zA;
    const w2 = alongOrigin + scale * edge.zB;
    const expectedLen = scale * edge.zSpan;
    const segs = new Set<number>();
    let explained = false;
    for (const sign of [1, -1] as const) {
      const assigned = perSide.get(`${edgeIdx}:${sign}`);
      if (!assigned) continue;
      const { len, idxs } = coveredLength(
        assigned.flatMap((ch) => ch.members),
        w1,
        w2,
      );
      if (len >= COVER_MIN_FRACTION * expectedLen) {
        explained = true;
        for (const i of idxs) segs.add(i);
      }
    }
    if (explained) {
      segmentMap.push({ feature: edge.feature, segs: [...segs].sort((a, b) => a - b) });
      explainedZSpan += edge.zSpan;
    }
  });

  // 分母 = 全部母线边(含不参与匹配的 cone 段)的 z 跨度——诚实处理,
  // 见本节顶部注释与报告的定量分解。allEdges 仅用于自文档化,分母直接用
  // totalZSpan(调用方已算好),这里断言语义一致性由类型系统外的约定保证。
  void allEdges;
  return { confidence: explainedZSpan / totalZSpan, segmentMap };
}

interface SectionHypothesisResult {
  axisDir: 'horizontal' | 'vertical';
  origin: [number, number];
  confidence: number;
  segmentMap: { feature: StepSegment; segs: number[] }[];
}

/** 单个 axisDir 假设下的完整求解(scale 恒来自 scaleHint):共线合并成链 →
 * 母线边×链 长度配对(<25%)投票 origin(镜像双侧各投一票)→ 票数前
 * ORIGIN_TOP_CLUSTERS 簇分别取分量中位数为 origin、解释一遍 → confidence 最优。 */
function evaluateSectionHypothesis(
  region: ViewRegion,
  edges: GeneratrixEdge[],
  totalZSpan: number,
  scale: number,
  axisDir: 'horizontal' | 'vertical',
): SectionHypothesisResult | null {
  const chains = buildChains(region.segments, axisDir);
  if (chains.length === 0) return null;
  const cylEdges = edges.filter((e) => e.feature.kind === 'cyl');
  if (cylEdges.length === 0) return null;

  // 投票:vote = (origin_along, origin_cross) = (链起点 − scale·zA, 链 cross − scale·(±r))
  const votes: [number, number][] = [];
  for (const edge of cylEdges) {
    const candLen = scale * edge.zSpan;
    if (!(candLen > 0)) continue;
    for (const chain of chains) {
      const span = chain.aMax - chain.aMin;
      if (Math.abs(span - candLen) / candLen >= SECTION_LENGTH_REL_TOL) continue;
      for (const sign of [1, -1] as const) {
        votes.push([chain.aMin - scale * edge.zA, chain.cross - scale * sign * edge.r]);
      }
    }
  }
  if (votes.length === 0) return null;

  const tol = bboxDiagonal(region.bbox) * ORIGIN_CLUSTER_FRACTION;
  const clusters = clusterPointIndices(votes, tol);

  let best: SectionHypothesisResult | null = null;
  for (const cluster of clusters.slice(0, ORIGIN_TOP_CLUSTERS)) {
    // 分量中位数:簇内多数票来自 CAD 精确几何时中位数即精确值,对混入簇容差
    // (对角线 0.5%,真实图可达 20mm+)内的少数错票鲁棒——位置覆盖判定的
    // ±0.3mm 垂轴容差远小于簇容差,均值会被错票拖偏到覆盖判定失效。
    const alongOrigin = median(cluster.map((i) => votes[i][0]));
    const crossOrigin = median(cluster.map((i) => votes[i][1]));
    const { confidence, segmentMap } = explainEdges(chains, cylEdges, edges, totalZSpan, scale, alongOrigin, crossOrigin);
    const origin: [number, number] =
      axisDir === 'horizontal' ? [alongOrigin, crossOrigin] : [crossOrigin, alongOrigin];
    if (!best || confidence > best.confidence) {
      best = { axisDir, origin, confidence, segmentMap };
    }
  }
  return best;
}

/**
 * 剖视配准:见文件本节顶部注释。**scaleHint 必给**(审查修复 2):缺省直接
 * 返回 null——scale 只能来自轴向配准(matchViews)或人工 view_hints(Task 6),
 * 剖视自由搜索比例尺已删除("宁可漏标绝不标错":自由搜索在轴向失败时会把
 * 表格区域在错误 scale 下的巧合对齐当成配准结果,审查实证 0.77 假阳性)。
 * 两种 axisDir 假设都试,取 confidence 最优者;confidence < 0.5 → null。
 */
export function matchSectionView(
  region: ViewRegion,
  features: FeatureReport,
  scaleHint?: number,
): SectionMatch | null {
  if (scaleHint === undefined || !(scaleHint > 0)) return null;

  const allRaw = [...features.steps, ...features.bores];
  if (allRaw.length === 0) return null;
  const zMin = Math.min(...allRaw.map((f) => f.zStart));

  const edges = buildGeneratrixEdges(features, zMin);
  if (edges.length === 0) return null;
  const totalZSpan = edges.reduce((s, e) => s + e.zSpan, 0);
  if (!(totalZSpan > 0)) return null;

  let best: SectionHypothesisResult | null = null;
  for (const axisDir of ['horizontal', 'vertical'] as const) {
    const result = evaluateSectionHypothesis(region, edges, totalZSpan, scaleHint, axisDir);
    if (result && (!best || result.confidence > best.confidence)) best = result;
  }

  if (!best || best.confidence < SECTION_MIN_CONFIDENCE) return null;

  return {
    kind: 'section',
    viewId: region.id,
    scale: scaleHint,
    origin: best.origin,
    axisDir: best.axisDir,
    confidence: best.confidence,
    segmentMap: best.segmentMap,
  };
}

// ============================================================================
// ==================== P1b Task 5:剖视锚定(bbox 对称拟合,方案 B 核心) ====================
// ============================================================================
//
// 方案 B 转向(见本文件顶部导入点上方 P1b Task 3 起始处的历史说明,以及计划文档
// 「2026-07-05 方案 B 转向」节):真件剖视(matchSectionView 的母线-线段
// 投票)在真实碎线剖视上覆盖不足(正确 scale 下 confidence 6.5%,见
// p1b-task-3-report.md)——"识别"这条路走不通。转向"锚定":剖视图不再要求
// 逐段母线与图上线段精确配对,只求三要素——{比例(由调用方给定,一般来自轴向
// 配准)、原点、方向},靠"3D 尺寸包络 vs 区域 bbox"这个粗粒度但稳健的几何
// 事实来解,再用 3D 真值(FeatureReport)直接算出标注坐标(sectionPoint),
// 完全不依赖图上线段与母线段的逐段对应关系——识别做不到的事,变换能做到。
//
// 算法(brief 原文):
//   1. 3D 包络:L = zMax−zMin(轴向长),Rmax = max(遍历 steps∪bores 的
//      rStart/rEnd)。cone 段的 rStart===rEnd 同值近似(semantics.ts 已披露的
//      结构性缺口)在这里不是问题——本算法只要"最大半径"这一个标量,不需要
//      逐段精确几何,cone 近似对 Rmax 的影响顶多是"取到了近似值而非精确值",
//      不影响算法结构。
//   2. 区域 bbox W×H(已由 view-cluster.ts 展开 INSERT 后算好)。
//   3. 两种 axisDir 假设各算一个残差:'horizontal' 期望 W≈scale·L、
//      H≈scale·2Rmax;'vertical' 反之。残差 = 两轴相对误差之和
//      (|W−expW|/expW + |H−expH|/expH),取残差小者为 axisDir。
//   4. confidence = clamp(1−残差, 0, 1);残差 > 0.15 → null——这就是诚实铁律
//      在本任务的落地点:表格/图框区域的 bbox 与零件包络的比例天差地别,
//      自动被这道残差门槛拒绝,不需要额外的"是不是表格"特征工程。
//   5. origin/zPos/rSign([边研边改],见 determineZPos 注释详述判据来源):
//      origin 落在区域"垂直 axisDir 方向"的对称中线上(bbox 该方向的中点——
//      全剖视图上下/左右镜像对称,中线即回转轴投影)、"轴向 zMin 端"
//      (bbox 沿 axisDir 方向的哪一端对应 z=zMin,由 zPos 决定);rSign 恒为
//      +1(brief:"对称,标注放该侧,Task 6 可两侧"——不消歧,留给下游按需
//      两侧都标)。

export interface SectionAnchor {
  kind: 'section';
  viewId: number;
  scale: number; // 图纸 = 真实 × scale(调用方给定,通常来自 matchAxialView)
  axisDir: 'horizontal' | 'vertical'; // 回转轴在图上的走向
  origin: [number, number]; // 3D (r=0, z=zMin) 映射到图面的点
  zPos: 1 | -1; // 沿 axisDir 正方向对应 z 增大(1)还是减小(-1)
  rSign: 1 | -1; // 垂直 axisDir 的哪一侧为 +r(标注放该侧)——本实现恒为 +1
  confidence: number; // 1 − bbox 相对拟合误差(clamp 0..1)
  source: 'auto' | 'hint'; // hint 提供 axisDir/zPos 时跳过对应自动判定
}

// 残差门槛——brief 原文"残差 > 0.15 → null"。与 SECTION_MIN_CONFIDENCE(Task 3
// 的 matchSectionView 用,语义是"母线段被解释的比例")是两个独立常量:数值形式
// 恰好互补(0.15 残差 ⇔ 0.85 confidence)只是巧合,不代表两套算法共享判据——
// 本任务的 confidence 定义是"1−bbox 拟合残差",与 Task 3 的"被解释母线段占比"
// 是完全不同的量,不应合并成一个常量。
const SECTION_ANCHOR_MAX_RESIDUAL = 0.15;

// zPos 判定的"区域端点径向延展"扫描窗口——沿 axisDir 方向,bbox 两端各取
// 25% 范围内的线段,比较哪端的垂直方向延展(离对称中线的最大距离)更大
// [边研边改]:25% 是"足够窄以分辨两端、足够宽以在真实碎线剖视上采到样"的
// 折中,未经客户图纸精调(金标测试验证了"能分辨该分辨的两端悬殊情形")。
const ZPOS_END_WINDOW_FRACTION = 0.25;

interface PartEnvelope {
  zMin: number;
  zMax: number;
  L: number;
  Rmax: number;
  // Rmax 取自的那个(r,z)对的 z 坐标——用于 zPos 判定"最大直径所在 z 更靠
  // 区域哪端"(见 determineZPos)。多段并列取到 Rmax 时取先遍历到的一个
  // (steps 在前、bores 在后,段内先 rStart 后 rEnd)——已知范围限制,极端
  // 情况下(两端半径恰好相等)结果依赖遍历顺序,记档不特殊处理。
  rMaxZ: number;
}

/** 3D 尺寸包络:遍历 steps∪bores 的 zStart/zEnd/rStart/rEnd(brief 原文)。
 * 无 steps∪bores(退化 FeatureReport)→ null。 */
function computePartEnvelope(features: FeatureReport): PartEnvelope | null {
  const all = [...features.steps, ...features.bores];
  if (all.length === 0) return null;
  const zMin = Math.min(...all.map((f) => f.zStart));
  const zMax = Math.max(...all.map((f) => f.zEnd));
  let Rmax = 0;
  let rMaxZ = zMin;
  for (const f of all) {
    if (f.rStart > Rmax) {
      Rmax = f.rStart;
      rMaxZ = f.zStart;
    }
    if (f.rEnd > Rmax) {
      Rmax = f.rEnd;
      rMaxZ = f.zEnd;
    }
  }
  return { zMin, zMax, L: zMax - zMin, Rmax, rMaxZ };
}

/** 单一 axisDir 假设的残差(两轴相对误差之和);expW/expH 非正(退化包络/scale)
 * 时判定"无法拟合"(残差 = Infinity),让上层自然拒绝而不是除零得 NaN。 */
function sectionResidual(
  axisDir: 'horizontal' | 'vertical',
  W: number,
  H: number,
  scale: number,
  envelope: PartEnvelope,
): number {
  const expAlong = scale * envelope.L; // 沿轴方向期望尺寸
  const expCross = scale * 2 * envelope.Rmax; // 垂轴方向期望尺寸(直径,双侧)
  const [expW, expH] = axisDir === 'horizontal' ? [expAlong, expCross] : [expCross, expAlong];
  if (!(expW > 0) || !(expH > 0)) return Infinity;
  return Math.abs(W - expW) / expW + Math.abs(H - expH) / expH;
}

/**
 * zPos 判定([边研边改],brief:"zMin 端用最大直径所在 z 更靠区域哪端判定
 * (真件大端 vs 小端)")。
 *
 * 判据的几何直觉:全剖视图画的是零件母线的实体轮廓,大直径端在图上"看起来
 * 更粗"(垂直 axisDir 方向的线段延展更大),小直径端更"细"。3D 侧知道 Rmax
 * 所在的 z 更靠 zMin 还是 zMax 端(rmaxNearZMin);图面侧靠扫描 bbox 沿轴向
 * 两端各 25% 窗口内的线段,比较哪端的垂直延展更大(bboxWideNearMinEnd,
 * "沿 axisDir 方向坐标小的那一端是否更宽")。两个布尔一致 → 沿轴坐标增大
 * 方向与 z 增大方向相同(zPos=+1,zMin 端落在 bbox 沿轴方向坐标小的一端);
 * 不一致 → 相反(zPos=−1,zMin 端落在坐标大的一端)。
 *
 * 退化输入(region.segments 为空,如手工构造的极简测试 region)时两端延展
 * 都是 0,判定 bboxWideNearMinEnd=true(0>=0 恒真),等价于"仅按 3D 侧的
 * rmaxNearZMin 决定",不是缺陷——这类输入本就没有几何证据可用,退化到
 * 一个确定但可能不准的默认值好于抛异常;真实场景 region.segments 非空。
 */
function determineZPos(region: ViewRegion, envelope: PartEnvelope, axisDir: 'horizontal' | 'vertical'): 1 | -1 {
  const rmaxNearZMin = envelope.rMaxZ - envelope.zMin <= envelope.zMax - envelope.rMaxZ;

  const [alongMin, alongMax, crossMin, crossMax] =
    axisDir === 'horizontal'
      ? [region.bbox[0], region.bbox[2], region.bbox[1], region.bbox[3]]
      : [region.bbox[1], region.bbox[3], region.bbox[0], region.bbox[2]];
  const centerline = (crossMin + crossMax) / 2;
  const alongSpan = alongMax - alongMin;
  const window = ZPOS_END_WINDOW_FRACTION * alongSpan;

  let maxExtentNearMin = 0;
  let maxExtentNearMax = 0;
  for (const s of region.segments) {
    const [a1, a2, c1, c2] = axisDir === 'horizontal' ? [s.x1, s.x2, s.y1, s.y2] : [s.y1, s.y2, s.x1, s.x2];
    const mid = (a1 + a2) / 2;
    const extent = Math.max(Math.abs(c1 - centerline), Math.abs(c2 - centerline));
    if (mid <= alongMin + window) maxExtentNearMin = Math.max(maxExtentNearMin, extent);
    if (mid >= alongMax - window) maxExtentNearMax = Math.max(maxExtentNearMax, extent);
  }
  const bboxWideNearMinEnd = maxExtentNearMin >= maxExtentNearMax;

  return rmaxNearZMin === bboxWideNearMinEnd ? 1 : -1;
}

/**
 * 剖视锚定:见文件本节顶部注释。scale 必给(调用方职责,通常来自
 * matchAxialView 的结果——本函数不做比例尺搜索,那是 matchSectionView/
 * matchViews 的关注点,与本函数正交)。
 *
 * hint 提供 axisDir 时跳过两假设比较、直接用该方向(仍过残差门槛,诚实铁律
 * 对人工 hint 同样适用——hint 只是免去"选哪个方向"的猜测,不代表"这个区域
 * 一定是这个零件的剖视",错配的人工 hint 依然会被 bbox 残差挡下);提供
 * zPos 时跳过 determineZPos 判定、直接用该值。source 只要调用方传了 hint
 * 参数(不论其内部字段是否为空)即记 'hint',否则 'auto'——如实反映"这次
 * 调用是否引用了外部指定"，而不是"外部指定是否真的改变了结果"。
 */
export function anchorSectionView(
  region: ViewRegion,
  features: FeatureReport,
  scale: number,
  hint?: { axisDir?: 'horizontal' | 'vertical'; zPos?: 1 | -1 },
): SectionAnchor | null {
  if (!(scale > 0)) return null;

  const envelope = computePartEnvelope(features);
  if (!envelope || !(envelope.L > 0) || !(envelope.Rmax > 0)) return null;

  const W = region.bbox[2] - region.bbox[0];
  const H = region.bbox[3] - region.bbox[1];
  if (!(W > 0) || !(H > 0)) return null;

  const axisDirCandidates: ('horizontal' | 'vertical')[] = hint?.axisDir ? [hint.axisDir] : ['horizontal', 'vertical'];
  let bestAxisDir: 'horizontal' | 'vertical' | null = null;
  let bestResidual = Infinity;
  for (const axisDir of axisDirCandidates) {
    const residual = sectionResidual(axisDir, W, H, scale, envelope);
    if (residual < bestResidual) {
      bestResidual = residual;
      bestAxisDir = axisDir;
    }
  }
  if (!bestAxisDir || !(bestResidual <= SECTION_ANCHOR_MAX_RESIDUAL)) return null;

  const confidence = Math.max(0, Math.min(1, 1 - bestResidual));
  const zPos: 1 | -1 = hint?.zPos ?? determineZPos(region, envelope, bestAxisDir);

  const [alongMin, alongMax, crossMin, crossMax] =
    bestAxisDir === 'horizontal'
      ? [region.bbox[0], region.bbox[2], region.bbox[1], region.bbox[3]]
      : [region.bbox[1], region.bbox[3], region.bbox[0], region.bbox[2]];
  const alongOrigin = zPos === 1 ? alongMin : alongMax;
  const crossOrigin = (crossMin + crossMax) / 2;
  const origin: [number, number] = bestAxisDir === 'horizontal' ? [alongOrigin, crossOrigin] : [crossOrigin, alongOrigin];

  return {
    kind: 'section',
    viewId: region.id,
    scale,
    axisDir: bestAxisDir,
    origin,
    zPos,
    rSign: 1,
    confidence,
    source: hint ? 'hint' : 'auto',
  };
}

/**
 * 图面坐标变换(dim-planner 复用):3D (r, z) → 图面点。纯平移+缩放模型
 * (与 matchSectionView 的假设一致,见该函数顶部注释"纯平移求解"):
 *   沿轴分量 = origin 的沿轴分量 + scale·zPos·(z−zMin)
 *   垂轴分量 = origin 的垂轴分量 + scale·rSign·r
 * r 允许为负(标注另一侧,Task 6 可两侧——直接翻 rSign 号即可,不必调用方
 * 自己算 anchor.rSign×2 的符号)。
 */
export function sectionPoint(anchor: SectionAnchor, r: number, z: number, zMin: number): [number, number] {
  const alongDelta = anchor.scale * anchor.zPos * (z - zMin);
  const crossDelta = anchor.scale * anchor.rSign * r;
  return anchor.axisDir === 'horizontal'
    ? [anchor.origin[0] + alongDelta, anchor.origin[1] + crossDelta]
    : [anchor.origin[0] + crossDelta, anchor.origin[1] + alongDelta];
}

// ==================== matchViews:编排(先轴向定 scale,剖视用 scaleHint) ====================

export interface ViewMatchReport {
  matches: (AxialMatch | SectionMatch)[];
  skipped: { viewId: number; reason: string }[];
}

/**
 * 编排:全部 'axial' 区域先跑 matchAxialView,取 confidence 最优者的 scale 作为
 * 'section' 区域的 scaleHint(轴向全无匹配 → scaleHint 缺省,剖视按自己的
 * STANDARD_SCALES∪{1} 自估);'other' 区域直接跳过(理由"未识别为工程视图");
 * 每个区域配不上都记入 skipped(理由中文)。不抛错——E_VIEW_MATCH 的判据
 * (整图无视图可配准)由 Task 6 的 annotate 编排层在聚合本报告后决定是否抛,
 * 本函数只负责如实报告,不越层判断"这算不算失败"。
 */
export function matchViews(regions: ViewRegion[], features: FeatureReport): ViewMatchReport {
  const matches: (AxialMatch | SectionMatch)[] = [];
  const skipped: { viewId: number; reason: string }[] = [];

  const axialResults = regions
    .filter((r) => r.kind === 'axial')
    .map((region) => ({ region, match: matchAxialView(region, features) }));
  for (const { region, match } of axialResults) {
    if (match) matches.push(match);
    else skipped.push({ viewId: region.id, reason: '轴向视图配准失败(同心圆直径序列与 3D 特征命中不足)' });
  }

  const bestAxial = axialResults
    .map((r) => r.match)
    .filter((m): m is AxialMatch => m !== null)
    .reduce<AxialMatch | null>((best, m) => (!best || m.confidence > best.confidence ? m : best), null);
  const scaleHint = bestAxial?.scale;

  for (const region of regions.filter((r) => r.kind === 'section')) {
    const match = matchSectionView(region, features, scaleHint);
    if (match) matches.push(match);
    else skipped.push({ viewId: region.id, reason: '剖视配准失败(母线段与图上线段的平移投票置信度不足 0.5)' });
  }

  for (const region of regions.filter((r) => r.kind === 'other')) {
    skipped.push({ viewId: region.id, reason: '未识别为工程视图' });
  }

  return { matches, skipped };
}
