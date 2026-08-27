// 图模一致性审计(spec: 2026-07-09-caliper-consistency-audit-design.md):
// feature-audit 掉个头——图上尺寸(源)→ 3D 真值候选(池),六桶分类让漂移可见
// (matched/drifted/nearMatches/orphans/unverifiable/modelOnly;nearMatches 是
// 派生候选的近似命中,见 DERIVED_SOURCES 注释,不算漂移证据)。
// 阈值与 feature-audit 同款(本地复制,故意不跨模块共享——该仓先例见 view-match.ts
// CONCENTRIC_CENTER_FRACTION 注释):紧 0.06 判吻合,松 max(1%|v|,0.5) 判漂移边界。
import type { FeatureReport } from './semantics.js';
import type { AnswerSet, AnswerDim } from './evaluator.js';
import { enumerateSimpleFeatures } from './feature-audit.js';
import { resolveKind } from './tol/habits.js';

const EXACT_TOL = 0.06;
const matchTol = (v: number) => Math.max(0.01 * Math.abs(v), 0.5);

// 向量小工具(与 semantics.ts 的同名函数公式一致,本地复制——理由同文件头
// "阈值本地复制" 注释:该仓先例是宁可各模块各自持有一份纯函数,不跨模块共享)。
type V3 = [number, number, number];
function dot(a: V3, b: V3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function sub(a: V3, b: V3): V3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export interface AuditedDim {
  handle?: string; kind: string; value: number; raw: string;
  /**
   * angular 且来源 measurement(组码 42,弧度制)时,弧度→度数换算后的值——
   * 供报告透明("匹配用的是这个数"),真正参与匹配比较的正是这个值(见
   * matchValueOf)。dim.value 本身保持原始弧度值不变,不在此处被覆盖,
   * 避免报告丢失"图纸原始存的是弧度"这一事实。其余 kind/来源不填。
   */
  normalizedValue?: number;
}
export interface Candidate {
  label: string; value: number;
  source: 'step' | 'bore' | 'holeDiameter' | 'bcd' | 'segment' | 'total' | 'fillet' | 'chamferAngle' | 'holeAngle'
    | 'threadNominal' | 'holePlane';
  /**
   * 轴向位置提示(zMid,仅 step/bore/segment/total/chamferAngle 有明确定义;其余
   * source 留空)。**只做全局排序的平局决胜键,不参与容差判定**——
   * 用途:dim-planner 把同 kind 的直径/长度尺寸线的界线(ext1/ext2)精确钉在
   * 该特征自身的 zMid(见 dim-planner.ts planDiameterSeries/规则2 的
   * sectionPoint(anchor, r, zMid, zMin) 调用),故 AnswerDim.featureAnchor[0]
   * 天然携带"这条标注实际标在哪个物理特征位置"的信息,且不受标注文字被
   * 篡改影响。当两个答案尺寸的文字值巧合相等、同时争抢同一个候选时
   * (如扰动把 Ø40 改成 Ø120,而模型里恰好另有一个真实 Ø120 台阶),纯按数值
   * 匹配无法区分——两者对该候选的 Δ 都是 0,对称、原则上不可判——
   * 但两者的界线位置不同:真正标在 Ø120 台阶上的那条,featureAnchor 天然贴近
   * 该台阶的 zMid;被篡改的那条,界线仍留在它原来(Ø40 台阶)的位置,与
   * Ø120 台阶的 zMid 相距甚远。pos 让排序在 Δ 打平时优先按位置更贴近的一侧
   * 配对,把"数值巧合"和"位置证据"分开,不再靠数组插入顺序碰运气。
   */
  pos?: number;
  /**
   * 方案甲(照 fillets[].approxRadius / semantics.ts Chamfer.approx 先例):该候选
   * 的数值本身经过近似回退计算,固有误差高于同 source 的其余候选——目前只有
   * chamferAngle 会置位(来自 Chamfer.approx,before/after 邻接候选缺失、angleDeg
   * 借不到邻接边界时回退到本面粗糙 extent)。分桶判定与 DERIVED_SOURCES 同等对待
   * (松容差内降级 nearMatches),但只标记这一条候选,不把 chamferAngle 整个
   * source 降级——邻接完整、能借到邻接边界的精确倒角仍是精确源,松容差内的偏差
   * 仍按 drifted 处理。
   */
  approx?: boolean;
  /**
   * 方案 B(远边界精确配对):holePlane 候选恢复"孔组×全部边界"(而非仅 zH 两侧
   * 最近各 1 条),farBoundary=true 标记该边界不是 zH 两侧最近的那一条——这类
   * "远"组合更可能是松容差下凑巧撞上的数值巧合,不代表图纸真的在标这层关系
   * (见 buildCandidates 中 holePlane 段注释)。贪心配对时对 farBoundary 候选加一
   * 道额外闸门:只放行 Δ≤EXACT_TOL 的精确配对,松容差内的配对一律跳过——
   * 精确命中(小概率巧合、大概率真配对)收回,松容差蒙中的漏洞不重开。
   */
  farBoundary?: boolean;
}
export interface ConsistencyReport {
  matched: { dim: AuditedDim; candidate: Candidate; delta: number }[];
  drifted: { dim: AuditedDim; candidate: Candidate; delta: number }[];
  /**
   * 第六桶:配对成功、Δ 在松容差内,但候选来自 DERIVED_SOURCES(派生几何、固有
   * 近似,如孔组轴向定位 holePlane)——这类候选本身就带二次计算误差,松容差内
   * 的偏差不构成"图模不一致"的证据,不算漂移,单独摊开供人工判读。
   */
  nearMatches: { dim: AuditedDim; candidate: Candidate; delta: number }[];
  orphans: { dim: AuditedDim; nearest: (Candidate & { delta: number }) | null }[];
  unverifiable: { dim: AuditedDim; reason: string }[];
  modelOnly: { label: string; value: number; kind: string }[];
  summary: {
    dims: number; verifiable: number; matched: number; drifted: number; nearMatches: number;
    orphans: number; unverifiable: number; modelOnly: number;
    verifiableRatio: number; matchRatio: number;
  };
}

/** 图上 kind → 候选池键。angular 只对倒角角度可核对;radius 只对精确圆角。 */
const KIND_TO_SOURCES: Record<string, Candidate['source'][]> = {
  diameter: ['step', 'bore', 'holeDiameter', 'bcd', 'threadNominal'],
  linear: ['segment', 'total', 'holePlane'],
  radius: ['fillet'],
  angular: ['chamferAngle', 'holeAngle'],
};

// DERIVED_SOURCES:候选值本身来自派生二次计算(而非对单一几何量的直接量得),
// 固有近似误差高于其余"精确源"——配对成功后落在松容差内但超紧容差(EXACT_TOL)
// 时不算漂移证据,归第六桶 nearMatches,单独摊开供人工判读,不计入 matchRatio。
// 目前只有 holePlane(孔组轴向定位:zH 来自孔组质心聚类均值,边界来自 steps/bores
// 端点聚类,两层派生几何各自的量化误差会叠加,松容差内的偏差解释力弱)。
// chamferAngle 不整体列入此表:该 bug(span 借用倒角面自身粗糙 tessellate extent,
// 45° 附近 0.017mm 抖动被 atan2 放大成 0.11°)已在 semantics.ts buildStepsAndChamfers
// 里修复(改借邻接边界 after.zStart−before.zEnd)——但只有 before/after 两侧邻接
// 候选都在时才借得到,序列端点(邻接缺失)的倒角仍回退到本面自身近似,精度不如
// 邻接完整的情形。这部分不该让整个 chamferAngle source 陪绑降级(邻接完整的精确
// 倒角不该被拖累),改用候选级 Candidate.approx 标记(见该字段注释),分桶判定时
// 与本表(source 级)按 OR 合并对待——见下方判定处 `DERIVED_SOURCES.has(source) ||
// candidate.approx === true`。
const DERIVED_SOURCES = new Set<Candidate['source']>(['holePlane']);

/** SimpleFeature.kind → 可认领它的候选来源(与图侧 KIND_TO_SOURCES 对偶)。
 *  用于 modelOnly 过滤:按 kind 对账防跨类误摘。chamfer 不列(词汇表两侧对称:
 *  图上倒角是复合 leader 值不可比归 unverifiable,模型侧对称地不进 modelOnly)。 */
const FEATURE_CLAIM_SOURCES: Record<string, Candidate['source'][]> = {
  diameter: ['step', 'bore', 'holeDiameter', 'bcd'],
  holeGroup: ['bcd'],  // feature-audit 的 holeGroup value=BCD
  length: ['segment', 'total'],
  radius: ['fillet'],
  // chamfer 故意缺席
};

function buildCandidates(f: FeatureReport): Candidate[] {
  const out: Candidate[] = [];
  for (const s of f.steps) {
    if (s.kind === 'cyl') out.push({ label: `Ø${s.rStart * 2} 台阶`, value: s.rStart * 2, source: 'step', pos: (s.zStart + s.zEnd) / 2 });
  }
  for (const b of f.bores) {
    if (b.kind === 'cyl') out.push({ label: `Ø${b.rStart * 2} 内孔`, value: b.rStart * 2, source: 'bore', pos: (b.zStart + b.zEnd) / 2 });
  }
  for (const g of f.holeGroups) {
    out.push({ label: `${g.count}×Ø${g.diameter} 孔径`, value: g.diameter, source: 'holeDiameter' });
    out.push({ label: `BCD${g.boltCircleDiameter}`, value: g.boltCircleDiameter, source: 'bcd' });
    // 均布孔距角:方案A 规则 3.5 会标 360/count,是可推导的 3D 真值(自洽基准要能接住它)
    out.push({ label: `${g.count}×均布孔距角`, value: 360 / g.count, source: 'holeAngle' });
    // B|螺纹公称大径:threadSpec(如 'M30')是 buildHoleGroups 按 GB 粗牙底孔直径表
    // 反推的猜测规格,图上常直接标螺纹公称大径(如 Ø12),而非孔径本身(如 Ø10.2)
    // ——之前词汇表只收孔径/BCD,漏收这条真值,把它误判成 orphan。
    if (g.threadSpec) {
      const m = /^M(\d+(?:\.\d+)?)/.exec(g.threadSpec);
      if (m) {
        out.push({
          label: `${g.count}×${g.threadSpec} 公称大径`, value: Number(m[1]), source: 'threadNominal',
        });
      }
    }
  }
  // 段长与总长:与 feature-audit 的 computeBoundaries 同思路,本地实现(steps∪bores 的 z 边界)
  const zs = [...f.steps, ...f.bores].flatMap((s) => [s.zStart, s.zEnd]).sort((a, b) => a - b);
  const bounds: number[] = [];
  for (const z of zs) if (bounds.length === 0 || Math.abs(z - bounds[bounds.length - 1]) > 1e-6) bounds.push(z);
  for (let i = 0; i + 1 < bounds.length; i++) {
    out.push({
      label: `段长 ${bounds[i]}→${bounds[i + 1]}`, value: bounds[i + 1] - bounds[i], source: 'segment',
      pos: (bounds[i] + bounds[i + 1]) / 2,
    });
  }
  if (bounds.length >= 2) {
    out.push({
      label: '总长', value: bounds[bounds.length - 1] - bounds[0], source: 'total',
      pos: (bounds[0] + bounds[bounds.length - 1]) / 2,
    });
  }
  // C|孔组轴向定位:图上常标"孔组所在端面/台阶 → 某基准边界"的轴向距离,而非孔径/BCD
  // 本身。zH 是孔组中心沿回转轴的坐标(dot(center-axisPoint, axisDir),与
  // semantics.ts perpDistToLine 的 along = dot(v, axisDir) 同一套投影公式,照抄不
  // 自造)。对每个既有边界 b(与段长/总长共用同一份 bounds)给出 |zH - b|,让"孔组
  // 到某端面的轴向距离"这类标注有真值可对。
  if (f.revolution) {
    const { axisPoint, axisDir } = f.revolution;
    for (const g of f.holeGroups) {
      const zH = dot(sub(g.center, axisPoint), axisDir);
      // 候选收回(方案 B,审计裁决修正上一轮收紧的误杀):曾改为只取 zH 两侧最近
      // 各 1 条边界,消除松容差下笛卡尔积的凑巧命中,但也带走了部分精确命中的远
      // 边界配对(真图审计发现被误杀,如 112EB 的 Δ0.017)。现恢复"孔组×全部边界"
      // 的完整候选集,改用 farBoundary 标记 + 配对时的精确闸门(见下方贪心配对
      // 逻辑与 Candidate.farBoundary 注释)控制风险——两侧最近各 1 条(below/above)
      // 是最可能被标注引用的"最近基准面距离",不标 farBoundary;其余边界标
      // farBoundary=true,只放行紧容差配对。
      const below = bounds.filter((b) => b <= zH).sort((a, b) => b - a)[0];
      const above = bounds.filter((b) => b > zH).sort((a, b) => a - b)[0];
      for (const b of bounds) {
        const farBoundary = b !== below && b !== above;
        out.push({
          label: `${g.count}×孔组轴向位(z=${zH})→边界${b}`, value: Math.abs(zH - b), source: 'holePlane',
          ...(farBoundary ? { farBoundary: true } : {}),
        });
      }
    }
  }
  for (const fil of f.fillets) {
    if (!fil.approxRadius) out.push({ label: `R${fil.radius} 圆角`, value: fil.radius, source: 'fillet' });
  }
  for (const c of f.chamfers) {
    out.push({
      label: `倒角 ${c.size}x${c.angleDeg}°(角)`, value: c.angleDeg, source: 'chamferAngle', pos: c.atZ,
      approx: c.approx,
    });
  }
  return out;
}

// K|富文本 %%c 误判:habits.ts 的 resolveKind 已经解决"直径符号藏在场码壳内
// (如 {\A1;%%c<>...})、evaluator 只查字符串开头导致误判成 linear"的问题——
// 复用同一份纯函数(而非在这里重新发明一套探测),让审计词汇表查找与 habits
// 的公差提取共享同一套 kind 修正口径。
function effectiveKindOf(d: AnswerDim): string {
  return resolveKind(d.kind, d.raw);
}

// U|angular 弧度 bug:AnswerDim.value 对 angular 的两条来源路——textOverride 命中
// (valueSource='text')给的是文字里的度数;回落 measurement(valueSource=
// 'measurement',组码 42)给的是**弧度**(P1c 已考证)。只对 measurement 来源
// 做弧度→度数换算,text 来源原样使用——否则会把已经是度数的值再错误地当弧度转
// 一次。非 angular 或非 measurement 来源:原样返回 d.value,不做任何换算。
function matchValueOf(d: AnswerDim): number {
  if (d.kind === 'angular' && d.valueSource === 'measurement') {
    return (d.value as number) * 180 / Math.PI;
  }
  return d.value as number;
}

export function auditConsistency(features: FeatureReport, answers: AnswerSet): ConsistencyReport {
  const candidates = buildCandidates(features).map((c) => ({ c, used: false }));
  const matched: ConsistencyReport['matched'] = [];
  const drifted: ConsistencyReport['drifted'] = [];
  const nearMatches: ConsistencyReport['nearMatches'] = [];
  const orphans: ConsistencyReport['orphans'] = [];
  const unverifiable: ConsistencyReport['unverifiable'] = [];

  // 按 |Δ| 全局从小到大贪心:先给最贴的配对上,防"值差大的先到先得"抢走候选。
  // 平局(Δ 相同,如两条答案尺寸文字值恰好相等、争抢同一候选——扰动测试的
  // "大改×3"就会撞上这种巧合)再按位置秩号决胜,理由见 Candidate.pos 注释。
  //
  // 用"秩号"而非绝对距离:candidate.pos 是模型系 zMid,dim.featureAnchor 是
  // 图纸系坐标,二者的原点/比例尺未知(consistency.ts 故意不知道 dim-planner
  // 的视图布局参数),不能直接相减比较——但只要视图摆放是"沿 z 单调"(平移+
  // 正缩放的仿射变换,dim-planner 的惯例),秩号(第几小)在该变换下不变。
  // 秩号只在同 kind + 同视图簇内比较(不同簇可能是完全不同的视图,坐标不
  // 可比——如孔组 BCD 标注常落在与阶梯直径序列不同的簇)。
  const dimRank = new Map<AnswerDim, number>();
  const candRankByKind = new Map<string, Map<{ c: Candidate; used: boolean }, number>>();

  interface Pair { dim: AnswerDim; entry: { c: Candidate; used: boolean }; delta: number; posDiff: number }
  const dims = answers.dims;
  const verifiableDims: AnswerDim[] = [];
  for (const d of dims) {
    const kind = effectiveKindOf(d);
    const sources = KIND_TO_SOURCES[kind];
    if (!sources || d.value === null || d.value === undefined) {
      unverifiable.push({
        dim: toAudited(d),
        reason: d.value === null || d.value === undefined
          ? '文字不含单一可比数值(复合标注/引线)' : `kind=${kind} 超出审计词汇表`,
      });
      continue;
    }
    verifiableDims.push(d);
  }

  // 秩号:dim 按 (kind, viewCluster) 分桶取序,candidate 按 kind 全局取序(candidate 无视图概念);多簇图纸上 posDiff 是近似启发,仅影响 Δ≤TIE_EPS 平局的决胜质量,不影响五桶归属。
  {
    const buckets = new Map<string, AnswerDim[]>();
    for (const d of verifiableDims) {
      const key = `${effectiveKindOf(d)}:${d.viewCluster}`;
      const arr = buckets.get(key);
      if (arr) arr.push(d); else buckets.set(key, [d]);
    }
    for (const arr of buckets.values()) {
      arr.sort((a, b) => a.featureAnchor[0] - b.featureAnchor[0]);
      arr.forEach((d, i) => dimRank.set(d, i));
    }
  }
  // candidate 秩号:按 kind(经 KIND_TO_SOURCES 圈定的 source 集合)分桶,
  // 桶内只收有 pos 的候选,按 pos 升序。
  for (const kind of Object.keys(KIND_TO_SOURCES)) {
    const sources = KIND_TO_SOURCES[kind]!;
    const withPos = candidates.filter((e) => sources.includes(e.c.source) && e.c.pos !== undefined);
    withPos.sort((a, b) => a.c.pos! - b.c.pos!);
    const m = new Map<{ c: Candidate; used: boolean }, number>();
    withPos.forEach((e, i) => m.set(e, i));
    candRankByKind.set(kind, m);
  }

  const TIE_EPS = 1e-6;  // 注:容差平局使比较器非严格弱序(近似相等不传递),Array.sort 结果实现定义——仅影响 1e-6 级 Δ 链的配对选择,阈值桶判定不依赖排序,可接受。
  const pairs: Pair[] = [];
  for (const d of verifiableDims) {
    const kind = effectiveKindOf(d);
    const sources = KIND_TO_SOURCES[kind]!;
    const cr = candRankByKind.get(kind);
    const dr = dimRank.get(d);
    const dv = matchValueOf(d);
    for (const entry of candidates) {
      if (!sources.includes(entry.c.source)) continue;
      const entryRank = cr?.get(entry);
      const posDiff = entryRank === undefined || dr === undefined ? Infinity : Math.abs(entryRank - dr);
      pairs.push({ dim: d, entry, delta: Math.abs(entry.c.value - dv), posDiff });
    }
  }
  pairs.sort((a, b) => {
    const byDelta = a.delta - b.delta;
    if (Math.abs(byDelta) > TIE_EPS) return byDelta;
    return a.posDiff === b.posDiff ? 0 : a.posDiff - b.posDiff; // Infinity-Infinity 防 NaN
  });
  const dimDone = new Set<AnswerDim>();
  for (const p of pairs) {
    if (dimDone.has(p.dim) || p.entry.used) continue;
    if (p.delta > matchTol(matchValueOf(p.dim))) continue;  // 松容差外不配对
    // 远边界闸门(方案 B):farBoundary 候选只放行 Δ≤EXACT_TOL 的精确配对,松容差
    // 内的配对跳过(不消耗 dim/candidate,留给下一个更合适的候选或落 orphan)——
    // 见 Candidate.farBoundary 注释。
    if (p.entry.c.farBoundary && p.delta > EXACT_TOL) continue;
    p.entry.used = true;
    dimDone.add(p.dim);
    const row = { dim: toAudited(p.dim), candidate: p.entry.c, delta: p.delta };
    if (p.delta <= EXACT_TOL) {
      matched.push(row); // 紧容差内:不论来源,bit 级命中仍可信
    } else if (DERIVED_SOURCES.has(p.entry.c.source) || p.entry.c.approx === true) {
      nearMatches.push(row); // 派生源(source 级)或近似候选(candidate 级)+ 松容差内:固有近似的命中,不算漂移证据
    } else {
      drifted.push(row); // 精确源 + 松容差内:数值漂移
    }
  }
  for (const d of verifiableDims) {
    if (dimDone.has(d)) continue;
    // 无着落:附最近同类候选(含已被占用的)做线索
    const sources = KIND_TO_SOURCES[effectiveKindOf(d)]!;
    const dv = matchValueOf(d);
    let nearest: (Candidate & { delta: number }) | null = null;
    for (const entry of candidates) {
      if (!sources.includes(entry.c.source)) continue;
      const delta = Math.abs(entry.c.value - dv);
      if (!nearest || delta < nearest.delta) nearest = { ...entry.c, delta };
    }
    orphans.push({ dim: toAudited(d), nearest });
  }

  // 模型侧:简单特征中"值未被任何 matched/drifted 认领"的(按值+kind 对账,与
  // enumerateSimpleFeatures 的口径一致;不做 faceId 级追踪——五桶是尺寸级报告)
  const { simpleFeatures } = enumerateSimpleFeatures(features);
  const modelOnly = simpleFeatures
    .filter((sf) => {
      const sources = FEATURE_CLAIM_SOURCES[sf.kind];
      if (!sources) return false;  // chamfer 等:词汇表外,不列
      return !candidates.some((e) =>
        e.used && sources.includes(e.c.source) && Math.abs(e.c.value - sf.value) <= EXACT_TOL);
    })
    .map((sf) => ({ label: sf.label, value: sf.value, kind: sf.kind }));

  const summary = {
    dims: dims.length,
    verifiable: verifiableDims.length,
    matched: matched.length, drifted: drifted.length, nearMatches: nearMatches.length,
    orphans: orphans.length, unverifiable: unverifiable.length,
    modelOnly: modelOnly.length,
    verifiableRatio: dims.length === 0 ? 0 : verifiableDims.length / dims.length,
    // nearMatches 不计入分子:派生候选的近似命中不是"吻合"的证据(见 DERIVED_SOURCES 注释)
    matchRatio: verifiableDims.length === 0 ? 0 : matched.length / verifiableDims.length,
  };
  return { matched, drifted, nearMatches, orphans, unverifiable, modelOnly, summary };
}

function toAudited(d: AnswerDim): AuditedDim {
  const out: AuditedDim = { handle: d.handle, kind: d.kind, value: d.value ?? NaN, raw: d.raw };
  if (d.kind === 'angular' && d.valueSource === 'measurement' && d.value !== null && d.value !== undefined) {
    out.normalizedValue = matchValueOf(d);
  }
  return out;
}
