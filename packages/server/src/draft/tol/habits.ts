// 客户公差习惯:从 AnswerSet.raw 结构化提取公差(evaluator 的 parseDimText 只为剥掉
// 公差尾巴取公称值,这里反过来把尾巴留下),按 kind×GB 尺寸段聚类成 HabitProfile。
// 这是"2D 层沉淀的判断"进入建议引擎的通道(spec §1 两层合成)。
import type { AnswerSet } from '../evaluator.js';
import { sizeSegment } from './gb.js';

// 第一期只对长度类尺寸做习惯统计:GB/T 1800 的 IT 体系不覆盖角度,
// 角度公差(angular)与引线(leader)在提取阶段即排除,防止把度数套进 mm 分段表。
const LENGTH_KINDS = new Set(['linear', 'diameter', 'radius']);

export interface TolObservation {
  kind: string; nominal: number; sym: boolean;
  // plus/minus 语义:对堆叠场码(\S<上偏差>^<下偏差>;)取 plus=upper, minus=|lower|。
  // 当 upper/lower 同号(如双正偏差 \S+0.3^+0.1;)时,minus 字段只是下偏差的绝对值,
  // 不再是"下方留量"的直觉含义——spanMm(= upper - lower 代数差)才是唯一可信的统计主量,
  // plus/minus 在这类非常规标注下仅供参考,不应单独消费。
  plus: number; minus: number; spanMm: number; raw: string;
  // 仅非对称观测(STACK_RE 解析处)填:upper/lower 同号(公差带恒在公称之上或恒在
  // 公称之下)。同号时 plus/minus 不是常规"上偏差/下偏差绝对值"的直觉含义,advise
  // 侧据此拒绝把它们当非对称 top1 直接消费(见上方 plus/minus 注释)。
  sameSign?: boolean;
}
export interface HabitBucket {
  kind: string; segMin: number; segMax: number;
  n: number; p25: number; p50: number; p75: number; symRatio: number;
  // 桶内非对称观测(sym===false)各自 plus/minus 的中位数;桶内无非对称观测时不填。
  // 供 advise 在桶主形态为非对称(symRatio<0.5)时输出非对称 top1(客户主力堆叠形态,
  // 而非一律对称化)。
  asymPlusP50?: number; asymMinusP50?: number;
  // 桶内非对称观测中 sameSign===true 的条数;有非对称观测时填(即使为 0)。
  // >0 时 advise 拒绝输出非对称 top1(同号堆叠方向性不可当作常规 plus/minus 消费)。
  asymSameSignCount?: number;
}
export interface HabitProfile {
  buckets: HabitBucket[]; totalObservations: number; warnings: string[];
}

// 对称:±0.5 / %%p0.5 / %%P0.5(允许前置空格);取第一个命中
const SYM_RE = /(?:±|%%[pP])\s*(\d+(?:\.\d+)?)/;
// 非对称:裸 +0.5/-0.2、+0.5 -0.2(显式双符号写法,非 MTEXT 堆叠场码)
const ASYM_RE = /\+\s*(\d+(?:\.\d+)?)\s*[\^/\s]\s*-\s*(\d+(?:\.\d+)?)/;
// AutoCAD MTEXT 堆叠场码:\S<上偏差>^<下偏差>;(如 \S+0.1^ -0.2; / \S 0^ -0.5;)
// 上下偏差各自可带 +/-/无符号;span = 上偏差 − 下偏差(代数差,恒 ≥0 于合法标注)。
const STACK_RE = /\\S\s*([+-]?\d+(?:\.\d+)?)\s*\^\s*([+-]?\d+(?:\.\d+)?)\s*;/;
// 场码壳内也可能藏着直径符号(如 {\A1;%%c<>{\H0.7x;\C2;\S+0.1^ -0.2;}}),
// evaluator 的 classifyDimKind 只查字符串开头(见 evaluator.ts:131 附近的已知缺陷,
// 记 backlog、本任务受"只加不改"保护不修 evaluator),此处在 habits 侧自行绕开:
// raw 中任意位置出现 %%c/Ø/\U+2205 都按 diameter 归桶,而不是全信 d.kind。
const DIAMETER_MARK_RE = /%%c|Ø|\\U\+2205/i;

// 含公差记号(\S 堆叠场码、%%p/%%P、±)但最终未解析出合法观测的记号探测,
// 用于 extractTolerancesDetailed 的 suspects 计数(诚实告警,见 brief)。
const TOL_MARK_RE = /\\S|%%[pP]|±/;

// 导出:mcp/tools.ts 的 dimToAdvice 复用同一份 kind 修正逻辑,避免产品路径
// (advise_tolerances)与评测路径(本文件的习惯提取)各查各的、口径不一致
// ——习惯提取召回的样本与产品实际吃进的 kind 判定必须是同一套代码。
// 注:leader(引线)本不在 LENGTH_KINDS 白名单内,但若其 raw 含 %%c 等直径记号
// 且可解析出公差,resolveKind 会把 kind 改判为 diameter,从而绕开 leader 的
// 排除、进入长度类统计——语义上这类引线标的是孔组的直径规格(如"4×%%c8 均布"),
// 按 diameter 计入公差习惯是有意保留的行为,非疏漏。
export function resolveKind(rawKind: string, raw: string): string {
  if (DIAMETER_MARK_RE.test(raw)) return 'diameter';
  return rawKind;
}

export function extractTolerancesDetailed(answers: AnswerSet): { obs: TolObservation[]; suspects: number } {
  const out: TolObservation[] = [];
  let suspects = 0;
  for (const d of answers.dims) {
    const kind = resolveKind(d.kind, d.raw ?? '');
    if (!LENGTH_KINDS.has(kind)) continue;
    if (d.value === null || d.value === undefined) continue;
    const raw = d.raw ?? '';

    const stack = STACK_RE.exec(raw);
    if (stack) {
      const upper = Number(stack[1]);
      const lower = Number(stack[2]);
      const spanMm = upper - lower;
      if (spanMm <= 0) { suspects++; continue; } // 不合法堆叠场码(上偏差不高于下偏差)
      const sameSign = (upper > 0 && lower > 0) || (upper < 0 && lower < 0);
      out.push({
        kind, nominal: d.value, sym: false, plus: upper, minus: Math.abs(lower),
        spanMm, raw, sameSign,
      });
      continue;
    }

    const asym = ASYM_RE.exec(raw);
    if (asym) {
      const plus = Number(asym[1]);
      const minus = Number(asym[2]);
      out.push({ kind, nominal: d.value, sym: false, plus, minus,
        spanMm: plus + minus, raw });
      continue;
    }
    const sym = SYM_RE.exec(raw);
    if (sym) {
      const plus = Number(sym[1]);
      out.push({ kind, nominal: d.value, sym: true, plus, minus: plus,
        spanMm: 2 * plus, raw });
      continue;
    }
    if (TOL_MARK_RE.test(raw)) suspects++;
  }
  return { obs: out, suspects };
}

export function extractTolerances(answers: AnswerSet): TolObservation[] {
  return extractTolerancesDetailed(answers).obs;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function buildHabitProfile(obs: TolObservation[]): HabitProfile {
  const warnings: string[] = [];
  if (obs.length === 0) warnings.push('参考图纸中未提取到任何公差标注,习惯档案为空');
  const byKey = new Map<string, TolObservation[]>();
  let outOfRange = 0;
  for (const o of obs) {
    let seg;
    try { seg = sizeSegment(o.nominal); } catch { outOfRange++; continue; } // 超出 GB 分段范围的值(<=0 或 >3150mm)防御性跳过(长度类白名单已在提取阶段过滤)
    const key = `${o.kind}|${seg.min}|${seg.max}`;
    (byKey.get(key) ?? byKey.set(key, []).get(key)!).push(o);
  }
  if (outOfRange > 0) {
    warnings.push(`${outOfRange} 条观测超出 GB/T 1800 覆盖范围(>3150mm 或 ≤0),未入桶`);
  }
  const buckets: HabitBucket[] = [];
  for (const [key, list] of byKey) {
    const [kind, segMin, segMax] = key.split('|');
    const spans = list.map((o) => o.spanMm).sort((a, b) => a - b);
    const asym = list.filter((o) => !o.sym);
    const asymPlus = asym.map((o) => o.plus).sort((a, b) => a - b);
    const asymMinus = asym.map((o) => o.minus).sort((a, b) => a - b);
    buckets.push({
      kind, segMin: Number(segMin), segMax: Number(segMax), n: list.length,
      p25: quantile(spans, 0.25), p50: quantile(spans, 0.5), p75: quantile(spans, 0.75),
      symRatio: list.filter((o) => o.sym).length / list.length,
      ...(asym.length > 0
        ? {
            asymPlusP50: quantile(asymPlus, 0.5), asymMinusP50: quantile(asymMinus, 0.5),
            asymSameSignCount: asym.filter((o) => o.sameSign).length,
          }
        : {}),
    });
  }
  buckets.sort((a, b) => a.kind.localeCompare(b.kind) || a.segMin - b.segMin);
  return { buckets, totalObservations: obs.length, warnings };
}

export function lookupHabit(profile: HabitProfile, kind: string, nominal: number): HabitBucket | null {
  let seg;
  try { seg = sizeSegment(nominal); } catch { return null; }
  return profile.buckets.find(
    (b) => b.kind === kind && b.segMin === seg.min && b.segMax === seg.max) ?? null;
}
