// P1c 验收口径(方案 A,2026-07-06 修订):放弃"复刻客户具体图纸 X% coverage"(界线锚点评测证实真实
// 覆盖仅 ~9%,是约定发散/画法设计意图难题,非我们标错)。改测"我们输出对
// '简单可标特征集'的完整度+正确率"——从 3D FeatureReport 枚举出几何必然推得
// 且画法常规的特征集合(简单集),核对我们的标注产物(outputAnswers)是否把
// 它们都标全、标对。
//
// 简单/复杂分界(计划 §Global Constraints 定):
//   简单 = 直圆柱/内孔直径、孔组(分布圆+规格+数量)、每段轴向长度、倒角、
//         带位置的圆角(r≥5) —— 全部有 3D 真值支撑,画法常规,我们应当标全。
//   复杂/真值缺口(排除,不计入简单集,excluded 逐条列出原因):
//     - cone 段直径:semantics.ts 已披露 rStart≈rEnd 是同值近似(FaceInfo 无
//       锥面参数),标了也可能是错的位置/值,诚实排除。
//     - 圆角半径来自 extent 近似(f.approxRadius===true,semantics.ts buildFillets
//       在 occt-ops.ts 未提供 minorRadius 精确值时的回退路径)——与 cone 段同一套
//       "真值不可靠就诚实排除"口径,不静默计入分母(此前 P0 修复前 cone/fillet
//       两类处理不一致,现已统一)。正常路径(occt-ops.ts 已给 torus 面补精确
//       minorRadius)不会命中这条,fillet 与 cyl 直径一样是精确值,计入简单集。
//     - 无回转轴或 atZ 无意义的圆角、r<5 的圆角:不属"简单可标"范围。
//     - 球面/非 torus 曲面半径、公差/GD&T/粗糙度:FeatureReport 本就不含
//       这些数据(前者是 occt/semantics 提取缺口,后者是判断类留 P2),不在
//       本模块的数据结构里出现,天然不计入 excluded 列表——只在报告里用
//       文字说明这块缺口的存在。
//
// 匹配设计(接口只给了"同 kind+值容差"的框架,细节由本模块决定,见下方各
// 函数注释;取舍已写入 P1c 审计报告):
//   - kind 映射:diameter→AnswerDim 'diameter';holeGroup→'diameter'(我们的
//     孔组编码对齐规则,见 dim-planner.ts 规则 3.5,把孔组分布圆直径写成
//     DIMDIAMETER 类,与客户画法一致);length→'linear';chamfer→'leader'
//     (dim-planner 规则 4 的倒角是引线,不是独立 DIMENSION 类型);radius→'radius'。
//   - chamfer 的特殊之处:dim-planner 规则 4 写出的引线文字是 `{size}x{angle}%%d`
//     (乘号用 ASCII "x",见 dim-planner.ts 规则 4 头注释的编码 round-trip bug
//     说明)——evaluator.ts 的 parseDimText **按设计**拒绝解析这种复合文字(文件头
//     注释明确点名 "3×45%%d" 是要杜绝的反例),因此从真实产物 DXF 回读得到的
//     AnswerDim.value 对 chamfer 恒为 null。本模块不改 parseDimText(那是评测器
//     对"标注文字"的通用契约,不应该为了倒角一个特例放宽,会带来别的误读风险),
//     而是在本模块内直接从 raw 文字提取前导数字(与 dim-planner 的 chamfer 文字
//     格式耦合,已写清楚见 extractChamferSize)。
//   - 两级容差:找"有没有标"(completeness 分子)用较松容差
//     matchTol(v) = max(0.01×|v|, 0.5)(与 brief 给定的公式一致);找"标的值
//     精不精确"(correctness 分子)用更紧的容差 EXACT_TOL=0.06——刚好覆盖
//     dim-planner.ts formatValue 的 1 位小数四舍五入(最大误差 0.05)引入的
//     浮点/取整噪声,不放过真正的数值错误。correctness 只在"松容差内已经
//     找到候选"的子集里算,不含 missing(该字段设计对齐 evaluator.ts 的
//     coverage/valueAccuracy 正交定义)。
//   - 已知局限(诚实记录):SimpleFeature 不带图面位置/视图簇信息(枚举源头
//     FeatureReport 是纯 3D 数据,没有图纸坐标),因此匹配只能按"kind+值"
//     贪心配对,不像 evaluator.ts 的 compareAnnotations 那样有位置感知——
//     理论上存在"同 kind 且值凑巧接近的两个不同简单特征互相误配"的边界情况
//     (如两个刚好等长的独立段、或某个台阶直径恰好等于某孔组分布圆直径且都
//     落在容差内)。真实标注是精确 3D 真值搬运,这类巧合在实测中未出现,记
//     入报告作为已知局限而非掩盖。

import type { FeatureReport, StepSegment } from './semantics.js';
import type { AnswerDim, AnswerSet } from './evaluator.js';

export interface SimpleFeature {
  kind: 'diameter' | 'length' | 'holeGroup' | 'chamfer' | 'radius';
  value: number; // 3D 真值:直径=2r,长度=z 跨,孔组=分布圆直径 BCD,倒角=size,圆角=r
  label: string; // 人读标识(如 "cyl Ø40@z25" / "holeGroup 6×M10")
  faceId?: number;
}

export interface ExcludedItem {
  reason: string;
  label: string;
}

export interface AuditResult {
  simpleFeatures: SimpleFeature[]; // 枚举出的简单可标集
  excluded: ExcludedItem[]; // 归复杂/真值缺口的(逐条)
  dimensioned: SimpleFeature[]; // 我们输出里标到的(含值在容差内的全部,见文件头"匹配设计")
  missing: SimpleFeature[]; // 简单集里没标到的
  completeness: number; // dimensioned.length / simpleFeatures.length
  correctness: number; // dimensioned 里值精确对的比例(松/紧两级容差见文件头)
  overDimensionRatio: number; // 输出总标注数 / simpleFeatures.length(过度标注指标,越接近 1 越干净)
}

const FILLET_MIN_RADIUS = 5; // 与 dim-planner.ts FILLET_MIN_RADIUS 同款门槛(brief 定义"简单集"用同一条线)
const BOUNDARY_EPS = 1e-6;
const EXACT_TOL = 0.06; // 覆盖 dim-planner formatValue 1 位小数四舍五入的最大误差(0.05)+ 浮点噪声余量

/** 供 label 展示用的数值格式化(与 dim-planner.ts formatValue 同款规则:整数不带小数,否则 1 位)。 */
function fmtNum(v: number): string {
  const rounded = Math.round(v * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** steps∪bores 的 zStart/zEnd 去重排序(与 dim-planner.ts computeBoundaries 同款逻辑,
 * 本模块自包含一份小拷贝而非跨模块导入未导出的内部函数——两处独立维护,契约相同)。 */
function computeBoundaries(segs: StepSegment[]): number[] {
  const raw = segs.flatMap((s) => [s.zStart, s.zEnd]).sort((a, b) => a - b);
  return raw.filter((z, i) => i === 0 || Math.abs(z - raw[i - 1]) > BOUNDARY_EPS);
}

/**
 * 从 FeatureReport 枚举"简单可标特征集"(见文件头分界定义)。
 * 返回值与 excluded 逐条列出(供报告透明展示,不允许把该做的划成复杂凑数)。
 */
export function enumerateSimpleFeatures(features: FeatureReport): {
  simpleFeatures: SimpleFeature[];
  excluded: ExcludedItem[];
} {
  const simpleFeatures: SimpleFeature[] = [];
  const excluded: ExcludedItem[] = [];

  // ---- 1. 圆柱/内孔直径(steps∪bores 的 cyl 段);cone 段真值缺口,排除 ----
  for (const s of [...features.steps, ...features.bores]) {
    if (s.kind === 'cone') {
      excluded.push({
        reason: '锥面近似无真值(semantics.ts:FaceInfo 无锥面参数,rStart≈rEnd 是同值近似,标了也可能位置/值都错)',
        label: `cone faceId=${s.faceId} z${s.zStart.toFixed(1)}-${s.zEnd.toFixed(1)}`,
      });
      continue;
    }
    const value = s.rStart * 2;
    simpleFeatures.push({
      kind: 'diameter',
      value,
      label: `cyl Ø${fmtNum(value)}@z${s.zStart.toFixed(1)}-${s.zEnd.toFixed(1)}`,
      faceId: s.faceId,
    });
  }

  // ---- 2. 孔组(分布圆直径 BCD,与我们孔组编码对齐规则的 diameter 类一致) ----
  features.holeGroups.forEach((hg, idx) => {
    const spec = hg.threadSpec ?? `Ø${fmtNum(hg.diameter)}`;
    simpleFeatures.push({
      kind: 'holeGroup',
      value: hg.boltCircleDiameter,
      label: `holeGroup#${idx} ${hg.count}×${spec} BCD${fmtNum(hg.boltCircleDiameter)}`,
    });
  });

  // ---- 3. 每段轴向长度:steps∪bores 相邻边界的唯一段长(链式相邻对,不算
  //    Task3 密化用的多基准超集——那是"标注策略",这里只算"该有一条"的分母) ----
  const boundaries = computeBoundaries([...features.steps, ...features.bores]);
  for (let i = 0; i < boundaries.length - 1; i++) {
    const value = boundaries[i + 1] - boundaries[i];
    simpleFeatures.push({
      kind: 'length',
      value,
      label: `length z${boundaries[i].toFixed(1)}-${boundaries[i + 1].toFixed(1)}=${fmtNum(value)}`,
    });
  }

  // ---- 4. 倒角 ----
  for (const ch of features.chamfers) {
    simpleFeatures.push({
      kind: 'chamfer',
      value: ch.size,
      label: `chamfer faceId=${ch.faceId} size=${fmtNum(ch.size)}@z${ch.atZ.toFixed(1)}`,
      faceId: ch.faceId,
    });
  }

  // ---- 5. 圆角(有意义的 atZ 且 r≥5;无回转轴时 atZ=0 是哑值,排除) ----
  if (features.revolution === null) {
    for (const f of features.fillets) {
      excluded.push({
        reason: '无回转轴(revolution=null),圆角 atZ 是哑值(0),无法定位,不计入简单集',
        label: `fillet faceId=${f.faceId}`,
      });
    }
  } else {
    for (const f of features.fillets) {
      // 半径来源不精确(approxRadius=true,semantics.ts buildFillets 的 extent 近似
      // 回退路径)——与 cone 段真值缺口同一套处理口径:诚实排除,不静默计入
      // "简单可标特征集"污染 correctness 分母(此前 cone 诚实排除、fillet 静默计入
      // 是不一致的两套标准,本次统一)。正常路径(occt-ops.ts 提供精确 minorRadius)
      // 不会走到这里。
      if (f.approxRadius) {
        excluded.push({
          reason: `圆角半径来自 extent 近似(faceId=${f.faceId},r≈${f.radius.toFixed(2)}),非精确 B-Rep 值(occt-ops.ts 未提供 minorRadius),标了也可能值不准,与 cone 段真值缺口同口径诚实排除`,
          label: `fillet faceId=${f.faceId}`,
        });
        continue;
      }
      if (f.radius >= FILLET_MIN_RADIUS) {
        simpleFeatures.push({
          kind: 'radius',
          value: f.radius,
          label: `fillet faceId=${f.faceId} R${fmtNum(f.radius)}@z${f.atZ.toFixed(1)}`,
          faceId: f.faceId,
        });
      } else {
        excluded.push({
          reason: `圆角半径<${FILLET_MIN_RADIUS}mm(r=${f.radius.toFixed(2)}),不属简单可标范围(与 dim-planner.ts FILLET_MIN_RADIUS 门槛一致)`,
          label: `fillet faceId=${f.faceId}`,
        });
      }
    }
  }

  return { simpleFeatures, excluded };
}

/** SimpleFeature.kind → AnswerDim.kind 映射(见文件头"匹配设计")。 */
function mappedKind(kind: SimpleFeature['kind']): AnswerDim['kind'] {
  switch (kind) {
    case 'diameter':
    case 'holeGroup':
      return 'diameter';
    case 'length':
      return 'linear';
    case 'chamfer':
      return 'leader';
    case 'radius':
      return 'radius';
  }
}

/** 倒角引线文字提取 size(格式 `{size}x{angle}%%d`,与 dim-planner.ts
 * planChamferLeaders 的 text 生成格式一致,乘号用 ASCII "x")。parseDimText
 * 按设计拒绝解析这种复合文字(见文件头注释),本函数绕过它直接从 raw 文字
 * 开头提取数字。 */
function extractChamferSize(raw: string): number | null {
  const m = /^(-?\d+(?:\.\d+)?)x/.exec(raw.trim());
  return m ? Number(m[1]) : null;
}

/** 取某条候选 AnswerDim 相对该简单特征的"可比数值":chamfer 特殊处理(见
 * extractChamferSize),其余类型直接用 AnswerDim.value(parseDimText 已解析好)。 */
function candidateValue(kind: SimpleFeature['kind'], d: AnswerDim): number | null {
  if (kind === 'chamfer') {
    return d.value !== null ? d.value : extractChamferSize(d.raw);
  }
  return d.value;
}

/** 松容差(找"有没有标"):与 brief 给定公式一致。 */
function matchTol(v: number): number {
  return Math.max(0.01 * Math.abs(v), 0.5);
}

/**
 * 贪心一对一匹配(按 simpleFeatures 顺序):每个简单特征在 outputAnswers 里找
 * 同 kind(经 mappedKind 映射)+ 值差最小的未用候选;若值差 ≤ matchTol → 判
 * dimensioned(同时用更紧的 EXACT_TOL 判是否"精确对",供 correctness 分子);
 * 否则(找不到候选,或最近的候选值差超容差)判 missing。
 *
 * 已知局限:不带位置信息,见文件头"匹配设计"最后一段。
 */
function matchFeatures(
  simpleFeatures: SimpleFeature[],
  outputAnswers: AnswerSet,
): { dimensioned: SimpleFeature[]; missing: SimpleFeature[]; exactCount: number } {
  const used = new Array<boolean>(outputAnswers.dims.length).fill(false);
  const dimensioned: SimpleFeature[] = [];
  const missing: SimpleFeature[] = [];
  let exactCount = 0;

  for (const sf of simpleFeatures) {
    const wantKind = mappedKind(sf.kind);
    let bestIdx = -1;
    let bestDiff = Infinity;
    outputAnswers.dims.forEach((d, i) => {
      if (used[i] || d.kind !== wantKind) return;
      const v = candidateValue(sf.kind, d);
      if (v === null) return;
      const diff = Math.abs(v - sf.value);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    });
    if (bestIdx >= 0 && bestDiff <= matchTol(sf.value)) {
      used[bestIdx] = true;
      dimensioned.push(sf);
      if (bestDiff <= EXACT_TOL) exactCount++;
    } else {
      missing.push(sf);
    }
  }

  return { dimensioned, missing, exactCount };
}

/**
 * 方案 A 验收度量:features(3D 真值)与 outputAnswers(我们标注产物折算的
 * AnswerSet——通常是 extractAnswers(产物 DXF) 或 PlannedDim[] 直接折算)比较,
 * 度量"简单可标特征集"的完整度(completeness)、正确率(correctness)与
 * 过度标注比(overDimensionRatio)。
 */
export function auditDimensioning(features: FeatureReport, outputAnswers: AnswerSet): AuditResult {
  const { simpleFeatures, excluded } = enumerateSimpleFeatures(features);
  const { dimensioned, missing, exactCount } = matchFeatures(simpleFeatures, outputAnswers);

  const completeness = simpleFeatures.length === 0 ? 1 : dimensioned.length / simpleFeatures.length;
  const correctness = dimensioned.length === 0 ? 1 : exactCount / dimensioned.length;
  const overDimensionRatio =
    simpleFeatures.length === 0 ? (outputAnswers.dims.length === 0 ? 1 : Infinity) : outputAnswers.dims.length / simpleFeatures.length;

  return { simpleFeatures, excluded, dimensioned, missing, completeness, correctness, overDimensionRatio };
}
