// 标注评测器:从已标注 DXF 解析出"答案库"(AnswerSet),并把候选标注(通常是本系统
// 自动生成、再注入的标注)与参考答案库比较,得出覆盖率(coverage)与正确率
// (valueAccuracy)两个指标——供 P1b(配准+标注决策)迭代时量化评估用。
//
// 前向约定(Task 3 定死,见 dxf-dim.ts / task-3-brief):kind 分类先看
// textOverride 前缀——`%%c` 开头 → 'diameter'(即使 dimType 本身是 0/线性);
// 否则落到 dimType(低 3 位,dxf-read.ts 已做过 `flags & 7`):0/1→linear,
// 3→diameter,4→radius,2/5→angular。LEADER 本体在当前 DxfEntity 模型里落入
// UNKNOWN(无坐标字段,见 dxf-read.ts 的 buildEntity 默认分支),因此"引线注释"
// 的位置/内容只能取自与之配对的 MTEXT 实体——本模块把 MTEXT 实体统一归为
// 'leader' kind,与 DIMENSION 分开处理(不把普通 TEXT 计入答案库:TEXT 常是
// 图签/技术要求等非测量性文字,没有可靠区分手段前宁可漏收,不误收)。

import type { DxfDocument, DxfEntity } from './dxf-model.js';
import { clusterViews, pointBboxDist } from './view-cluster.js';

export interface AnswerDim {
  kind: 'diameter' | 'linear' | 'radius' | 'angular' | 'leader';
  value: number | null; // 解析优先级: textOverride 数值(剥 %%c/±/公差尾巴) > measurement(42)
  raw: string;
  handle?: string;
  viewCluster: number;
  /**
   * 尺寸线定义点(DIMENSION 组码 10,或 MTEXT 插入点)。仍保留供视图聚类
   * (viewCluster 归属)用——聚类只需"在哪个视图附近",偏移量不影响判定。
   * **不要**用它做位置感知匹配(posTol):偏移量是绘图习惯,同一特征两份
   * 标注(客户 vs 我们)的尺寸线偏移天然不同,见 featureAnchor。
   */
  at: [number, number];
  /**
   * 特征锚点:界线(extension line)实际触到的几何点,与绘图习惯(尺寸线
   * 偏移多远)无关——两个绘图员标同一特征,锚点在几何上重合。
   * linear:ext1/ext2(组码 13/23、14/24)中点,缺失时回退 defpoint(=at);
   * diameter/radius/angular:defpoint(组码 10,在圆上/顶点/轴心);
   * leader:insert 点(=at)。
   * compareAnnotations 的 posTol 位置约束用这个字段,不用 at。
   */
  featureAnchor: [number, number];
  /**
   * value 的来源路径(诊断驱动新增,见 U|angular 弧度 bug 修复):
   * 'text'——parseDimText(textOverride) 命中,值是文字覆盖里的公称数(角度场景下
   * 是"度数",如 "45%%d" → 45);
   * 'measurement'——textOverride 未命中,回落 DIMENSION 组码 42(measurement)。
   * 组码 42 对 angular(dimType 2/5)存的是**弧度**,而非度数(P1c 已考证)——
   * consistency.ts 用这个字段判断 angular 尺寸是否需要弧度→度数换算再比对,
   * 不换算 text 来源的值(那已经是度数,误转会得到错误结果)。对 diameter/
   * linear/radius,text 与 measurement 单位一致,该字段仅供诊断/透明,不影响
   * 匹配逻辑。
   */
  valueSource?: 'text' | 'measurement';
}

export interface AnswerSet {
  dims: AnswerDim[];
  clusters: { center: [number, number]; bbox: [number, number, number, number] }[];
}

export interface EvalResult {
  /**
   * 覆盖率 = (matched + wrongValue.length) / reference 总数。
   * 衡量"该标的位置标了没有"(kind+簇配对成功即算,值对错不影响)——与
   * valueAccuracy 正交:值错只降 valueAccuracy,不降 coverage。
   * reference 为空时视为满覆盖 1(vacuous truth)。
   */
  coverage: number;
  /**
   * 正确率 = matched / (matched + wrongValue.length)。
   * 衡量"标了的里面值对了多少"——分母只含配对成功(找到位置)的标注,
   * 不含 missed。分母为 0(一个位置都没找到)时为 null:"无可评"不是
   * "全对",消费方(如 Task 8 MCP 工具层)展示时须处理 null。
   */
  valueAccuracy: number | null;
  matched: number;
  missed: AnswerDim[];
  extra: AnswerDim[];
  wrongValue: { ref: AnswerDim; got: AnswerDim }[];
}

// ==================== 文字解析(纯函数,供直测)====================

const DIAMETER_PREFIX = '%%c'; // Ø
const DEGREE_SUFFIX = '%%d'; // °

// 真件已标注图实测——顶层 DIMENSION.textOverride
// 里 \U+2205 出现 0 次(全部走 %%c),但 ZWCAD 为每条 DIMENSION 自动生成的匿名标注块
// (*D24 等)内缓存渲染文本(MTEXT 子实体)大量使用 \U+2205(20 处,对比同类 TEXT
// 子实体的 2 处)——这些块当前不被顶层 extractAnswers 遍历,故对本文件的答案库
// 无直接影响,但 \U+2205 是 ZWCAD 常见的 Ø 转义变体(视觉近似 Ø,∅ EMPTY SET 而
// 非标准直径符号 U+2300,系软件生成产物),后续客户文件或未来若
// 扩展读取匿名标注块都可能直接遇到,提前补上是低风险的健壮性提升(结论见
// p1b-task-8-report.md)。
const DIAMETER_PREFIX_UNICODE = '\\U+2205';

/**
 * 解析标注文字覆盖(DIMENSION 组码 1,或 MTEXT/leader 正文)里的数值。
 *
 * 规则:
 * - 剥离前导直径前缀:"%%c"(AutoCAD 转义)或 "\U+2205"(ZWCAD 常见的 Unicode
 *   转义变体,见上方 DIAMETER_PREFIX_UNICODE 注释)。已知限制:仍未处理
 *   Unicode 字面 Ø(U+00D8)/⌀(U+2300)——实测真实文件里两者均 0 出现,
 *   真实图纸出现时再回补(同时须同步 classifyDimKind 的前缀判断)。
 * - 剥离前导半径前缀 "R"(如 "R6"、"R10.5")——P1b task-8 kickoff 复核第 4 项:
 *   圆角/倒角半径的 DIMENSION 常用 R 前缀覆盖显示文字,不剥离时 parseDimText
 *   直接返回 null(regex 首字符非数字),resolveDimValue 会回落到 e.measurement
 *   ——但 measurement 是图纸(纸面)量出的值,scale≠1 时纸面半径≠真实半径,
 *   回读会得到错误值判成 wrongValue。仅当 R 后紧跟数字才剥离(如
 *   "R1230（距中心线）" 这类"R+数字"实为位置描述而非测量值的复合文字,
 *   剥离 R 后数字后仍跟不可解析的中文尾巴,下面的尾巴白名单会照常拒绝并
 *   整体返回 null,不会被误当成测量值——R 前缀剥离只是换了个入口,并不放宽
 *   尾巴的严格校验)。
 * - 取字符串开头的(可选负号的)数字作为候选值。
 * - 数字之后允许出现的"尾巴"只有:
 *     无(纯数字)
 *     "%%d"(度符号,角度标注,如 "45%%d")
 *     "±NUM" 或 "%%pNUM"(公差,如 "2140±2")
 *     "[+-]NUM/[+-]NUM"(上下偏差,如 "0/-0.5",前面允许空白分隔,如 "50 0/-0.5")
 *   除此之外的任何尾巴(字母、"×" 乘号等)一律判定为"不可解析的复合文字",
 *   整体返回 null——绝不允许"取开头的数字"这种会读出错误值的捷径。典型反例:
 *     "55-M20"(螺纹规格标注,"55" 不是一个测量值)
 *     "3×45%%d"(倒角规格 "3 处 45°",不是单一测量值;若天真地取开头数字 3,
 *       会把"倒角处数"误当成测量值——这正是本函数要杜绝的错误)
 */
export function parseDimText(raw: string): number | null {
  let text = raw.trim();
  if (text === '') return null;
  if (text.startsWith(DIAMETER_PREFIX)) text = text.slice(DIAMETER_PREFIX.length).trim();
  else if (text.startsWith(DIAMETER_PREFIX_UNICODE)) text = text.slice(DIAMETER_PREFIX_UNICODE.length).trim();
  else if (/^R\d/.test(text)) text = text.slice(1).trim();

  const m = /^(-?\d+(?:\.\d+)?)/.exec(text);
  if (!m) return null;
  const value = Number(m[1]);
  const rest = text.slice(m[0].length);

  if (rest === '' || rest === DEGREE_SUFFIX) return value;
  if (/^(±|%%[pP])-?\d+(?:\.\d+)?$/.test(rest)) return value; // 公差尾巴(%%p 大小写不敏感:AutoCAD 转义码实践中两种大小写均可见)
  if (/^\s*[+-]?\d+(?:\.\d+)?\/[+-]?\d+(?:\.\d+)?$/.test(rest)) return value; // 上下偏差尾巴

  return null;
}

type DimensionEntity = Extract<DxfEntity, { type: 'DIMENSION' }>;

function classifyDimKind(e: DimensionEntity): AnswerDim['kind'] {
  const text = e.textOverride.trim();
  if (text.startsWith(DIAMETER_PREFIX) || text.startsWith(DIAMETER_PREFIX_UNICODE)) return 'diameter';
  switch (e.dimType) {
    case 0:
    case 1:
      return 'linear';
    case 3:
      return 'diameter';
    case 4:
      return 'radius';
    case 2:
    case 5:
      return 'angular';
    default:
      // 6(ordinate)等 dimType 未在本 brief 覆盖范围内,保守归线性,不抛错
      return 'linear';
  }
}

function resolveDimValue(e: DimensionEntity): { value: number | null; source: 'text' | 'measurement' } {
  const fromText = parseDimText(e.textOverride);
  if (fromText !== null) return { value: fromText, source: 'text' };
  return { value: e.measurement, source: 'measurement' };
}

function dimRaw(e: DimensionEntity): string {
  if (e.textOverride.trim() !== '') return e.textOverride;
  return e.measurement !== null ? String(e.measurement) : '';
}

/**
 * 特征锚点(featureAnchor):界线触到的几何点,不受尺寸线偏移(绘图习惯)影响。
 * linear(dimType 0/1):ext1/ext2 都有 → 取两者中点(界线交界处);
 *   任一缺失(理论上不该出现,防御性回退)→ defpoint(=at)。
 * diameter/radius(3/4)、angular(2/5)及其余未覆盖的 dimType:defpoint(=at)——
 *   diameter/radius 的 defpoint 在圆上,angular 的 defpoint 是顶点/轴心侧的点,
 *   两者均已是几何点,无需 ext1/ext2。
 */
function featureAnchorOf(e: DimensionEntity): [number, number] {
  if ((e.dimType === 0 || e.dimType === 1) && e.ext1 !== undefined && e.ext2 !== undefined) {
    return [(e.ext1[0] + e.ext2[0]) / 2, (e.ext1[1] + e.ext2[1]) / 2];
  }
  return [e.defX, e.defY];
}

// ==================== 视图聚类(迁至 view-cluster.ts,evaluator 只消费) ====================
//
// 聚类算法(entityBbox/bboxGap/并查集/CLUSTER_GAP_FRACTION=0.03)已迁到
// src/draft/view-cluster.ts 的 clusterViews(共享给 P1b 的视图配准/分类消费)。
// 这里只是把 ViewRegion[] 适配成 extractAnswers 需要的 {clusters, assign} 形状,
// 行为与迁移前逐位一致(clusters 的 bbox/排序、assign 的最近簇判定均来自
// clusterViews 内部同款实现)。

function buildClusters(doc: DxfDocument): {
  clusters: AnswerSet['clusters'];
  assign: (x: number, y: number) => number;
} {
  const regions = clusterViews(doc);
  if (regions.length === 0) {
    return { clusters: [], assign: () => -1 };
  }

  const clusters: AnswerSet['clusters'] = regions.map((r) => ({
    center: [(r.bbox[0] + r.bbox[2]) / 2, (r.bbox[1] + r.bbox[3]) / 2] as [number, number],
    bbox: r.bbox,
  }));

  const assign = (x: number, y: number): number => {
    let best = 0;
    let bestDist = Infinity;
    clusters.forEach((c, idx) => {
      const d = pointBboxDist(x, y, c.bbox);
      if (d < bestDist) {
        bestDist = d;
        best = idx;
      }
    });
    return best;
  };
  return { clusters, assign };
}

// ==================== extractAnswers ====================

export function extractAnswers(doc: DxfDocument): AnswerSet {
  const { clusters, assign } = buildClusters(doc);
  const dims: AnswerDim[] = [];
  for (const e of doc.entities) {
    if (e.type === 'DIMENSION') {
      const resolved = resolveDimValue(e);
      dims.push({
        kind: classifyDimKind(e),
        value: resolved.value,
        raw: dimRaw(e),
        handle: e.handle,
        viewCluster: assign(e.defX, e.defY),
        at: [e.defX, e.defY],
        featureAnchor: featureAnchorOf(e),
        valueSource: resolved.source,
      });
    } else if (e.type === 'MTEXT') {
      // LEADER 本体在当前模型里落入 UNKNOWN(无坐标),故引线注释以其配对的
      // MTEXT 为准:位置取 MTEXT 插入点,kind 固定 'leader'。featureAnchor
      // 同 at(insert 点本身就是几何锚点,无界线概念)。value 恒来自文字解析
      // (MTEXT 无 measurement 组码可回落),valueSource 固定 'text'。
      dims.push({
        kind: 'leader',
        value: parseDimText(e.text),
        raw: e.text,
        handle: e.handle,
        viewCluster: assign(e.x, e.y),
        at: [e.x, e.y],
        featureAnchor: [e.x, e.y],
        valueSource: 'text',
      });
    }
  }
  return { dims, clusters };
}

// ==================== compareAnnotations ====================

const DEFAULT_TOL_FLOOR = 0.05;
const TOL_RATIO = 0.01;

function toleranceFor(refValue: number, tolFloor: number): number {
  return Math.max(TOL_RATIO * Math.abs(refValue), tolFloor);
}

// 两值是否判定"相等"(供正式匹配用):双方都是 null 才算相等(引线注释值本就
// 不可解析的情形);一方 null 一方非 null 判不相等。
function withinTol(candidateValue: number | null, refValue: number | null, tolFloor: number): boolean {
  if (refValue === null) return candidateValue === null;
  if (candidateValue === null) return false;
  return Math.abs(candidateValue - refValue) <= toleranceFor(refValue, tolFloor);
}

// 供"选最近候选"用的距离度量:null/null 视为距离 0(等同),一方 null 视为
// 无穷大(排到最后,但仍可在没有更优选项时被选中——即"矬子里拔将军")。
function valueDiff(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null || b === null) return Infinity;
  return Math.abs(a - b);
}

// 图面欧氏距离(候选 featureAnchor ↔ 参考 featureAnchor)——posTol 位置感知匹配用。
function posDist(a: [number, number], b: [number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/**
 * 比较候选标注(candidate,通常来自本系统自动生成后注入的 DXF)与参考答案库
 * (reference,通常来自客户已标注 DXF)。
 *
 * 匹配规则:同 kind + 同 viewCluster + 位置在 posTol 内,贪心一对一,分两轮:
 *   第一轮(matched):值在容差内(withinTol)的候选,按值差从小到大优先配对
 *     (值差相同再按位置差从小到大——联合排序)。
 *   第二轮(wrongValue):第一轮未配对的参考标注,在剩余候选里找同 kind+簇+
 *     位置在 posTol 内、值差最小的一个(无论是否在值容差内)配对,计入
 *     wrongValue——即"该标的标了,但值不对"。
 * 两轮结束后仍未配对的参考标注 → missed;仍未使用的候选 → extra。
 *
 * posTol(位置容差,图面欧氏距离上限,缺省 Infinity = 不限制 = 旧行为):
 *   P1b Task 8 审查证实,旧实现两轮匹配都只看 kind+簇+值,不看位置——低覆盖
 *   或密化后同簇同 kind 项一多,会把图面上空间无关的候选/参考"凑近值"硬配
 *   到一起,本来对的东西被错配成 wrongValue(或反过来,错位的东西凑巧值
 *   接近被误判成 matched),人为扭曲 valueAccuracy。posTol 生效时两轮都额外
 *   要求 dist(candidate.featureAnchor, reference.featureAnchor) <= posTol——
 *   用 featureAnchor(界线锚点)而非 at(尺寸线定义点):at 的偏移量是绘图
 *   习惯(两个绘图员标同一特征,尺寸线偏移天然不同),用它做位置约束会把
 *   同一特征误判成"位置对不上";featureAnchor 是界线触到的几何点,两坐标系
 *   共享同一份几何,同特征的锚点天然重合,不受绘图习惯影响。这不放宽验收,
 *   反而更严(位置也要对),目的是让 valueAccuracy 反映真实:正确标注的
 *   特征配到正确参考项,不再被最近值噪声、也不再被尺寸线偏移噪声污染。
 *
 * 指标定义(两指标正交,报告里有完整推导):
 *   coverage = (matched + wrongValue 条数) / reference 总数——"该标的位置
 *     标了没有",值对错不影响(reference 为空时视为满覆盖 1)。
 *   valueAccuracy = matched / (matched + wrongValue 条数)——"标了的里面值
 *     对了多少",分母不含 missed;分母为 0 时为 null("无可评"≠"全对")。
 *
 * opts.tol:容差下限(默认 0.05),实际每一对比较用的容差 = max(0.01×|参照值|, tol)。
 * opts.posTol:位置容差(默认 Infinity,见上)。
 */
export function compareAnnotations(
  candidate: AnswerSet,
  reference: AnswerSet,
  opts?: { tol?: number; posTol?: number },
): EvalResult {
  const tolFloor = opts?.tol ?? DEFAULT_TOL_FLOOR;
  const posTol = opts?.posTol ?? Infinity;
  const usedCandidate = new Array<boolean>(candidate.dims.length).fill(false);
  const matchedRef = new Array<boolean>(reference.dims.length).fill(false);
  const wrongValue: { ref: AnswerDim; got: AnswerDim }[] = [];
  let matched = 0;

  // 第一轮:值在容差内 + 位置在 posTol 内的严格匹配
  reference.dims.forEach((r, ri) => {
    let bestIdx = -1;
    let bestDiff = Infinity;
    let bestPosDiff = Infinity;
    candidate.dims.forEach((c, ci) => {
      if (usedCandidate[ci]) return;
      if (c.kind !== r.kind || c.viewCluster !== r.viewCluster) return;
      if (posDist(c.featureAnchor, r.featureAnchor) > posTol) return;
      if (!withinTol(c.value, r.value, tolFloor)) return;
      const d = valueDiff(c.value, r.value);
      const p = posDist(c.featureAnchor, r.featureAnchor);
      // 联合排序:值差优先,值差相同再比位置差(posTol=Infinity 时位置差不
      // 参与筛选但仍可平局判定,不影响旧行为——旧测试值差从不出现平局)。
      if (d < bestDiff || (d === bestDiff && p < bestPosDiff)) {
        bestDiff = d;
        bestPosDiff = p;
        bestIdx = ci;
      }
    });
    if (bestIdx >= 0) {
      usedCandidate[bestIdx] = true;
      matchedRef[ri] = true;
      matched++;
    }
  });

  // 第二轮:同 kind+簇+位置在 posTol 内但值超容差的最近配对 → wrongValue
  reference.dims.forEach((r, ri) => {
    if (matchedRef[ri]) return;
    let bestIdx = -1;
    let bestDiff = Infinity;
    let bestPosDiff = Infinity;
    candidate.dims.forEach((c, ci) => {
      if (usedCandidate[ci]) return;
      if (c.kind !== r.kind || c.viewCluster !== r.viewCluster) return;
      if (posDist(c.featureAnchor, r.featureAnchor) > posTol) return;
      const d = valueDiff(c.value, r.value);
      const p = posDist(c.featureAnchor, r.featureAnchor);
      // 值差可能是 Infinity(一方 null 一方非 null)——用 bestIdx===-1 判断
      // "还没选中任何候选",而非依赖 `d < bestDiff` 在两者都是 Infinity 时
      // 恒假的陷阱(否则唯一候选也会被跳过,永远选不出配对)。
      if (bestIdx === -1 || d < bestDiff || (d === bestDiff && p < bestPosDiff)) {
        bestDiff = d;
        bestPosDiff = p;
        bestIdx = ci;
      }
    });
    if (bestIdx >= 0) {
      usedCandidate[bestIdx] = true;
      matchedRef[ri] = true;
      wrongValue.push({ ref: r, got: candidate.dims[bestIdx] });
    }
  });

  const missed = reference.dims.filter((_, ri) => !matchedRef[ri]);
  const extra = candidate.dims.filter((_, ci) => !usedCandidate[ci]);

  const referenceTotal = reference.dims.length;
  const foundTotal = matched + wrongValue.length;
  const coverage = referenceTotal === 0 ? 1 : foundTotal / referenceTotal;
  const valueAccuracy = foundTotal === 0 ? null : matched / foundTotal;

  return { coverage, valueAccuracy, matched, missed, extra, wrongValue };
}
