import type { FeatureReport } from '../semantics.js';
import type { HabitProfile } from './habits.js';
import { lookupHabit } from './habits.js';
import { itTolUm, nearestIT, sizeSegment } from './gb.js';
import type { FaceStress } from '../../sim/face-stress.js';

export interface AdviceDim { kind: string; nominal: number; label?: string; handle?: string }
export interface ToleranceCard {
  dim: AdviceDim & { faceIds: number[] };
  suggestion: { top1: { plus: number; minus: number }; range: [number, number]; itRef: string };
  evidence: {
    habit: { n: number; p50: number; segMin: number; segMax: number } | null;
    fea: { margin: number; maxVM: number } | null;
    gb: { grade: number; tolUm: number };
  };
  caveats: string[];
}

const HABIT_MIN_SAMPLES = 3;
const FALLBACK_GRADE = 11 as const;   // 无习惯时的 GB 回退档(机加工中档)
const FEA_CRITICAL_MARGIN = 1.5;
const NOMINAL_MATCH_TOL = 0.5;        // 尺寸→特征关联的数值容差(mm)

/** 尺寸值 → 3D 特征 faceIds(确定性数值匹配,与 feature-audit 的 kind+值配对同思路)。 */
function faceIdsOf(kind: string, nominal: number, f: FeatureReport): number[] {
  const near = (a: number, b: number) => Math.abs(a - b) <= NOMINAL_MATCH_TOL;
  if (kind === 'diameter') {
    const seg = [...f.steps, ...f.bores].find((s) => near(s.rStart * 2, nominal));
    if (seg) return [seg.faceId];
    const grp = f.holeGroups.find((g) => near(g.boltCircleDiameter, nominal) || near(g.diameter, nominal));
    if (grp) return grp.faceIds ?? [];
  }
  if (kind === 'radius') {
    const fil = f.fillets.find((x) => near(x.radius, nominal));
    if (fil) return [fil.faceId];
  }
  if (kind === 'linear') {
    const seg = [...f.steps, ...f.bores].find((s) => near(s.zEnd - s.zStart, nominal));
    if (seg) return [seg.faceId];
  }
  return [];
}

export interface SkippedAdvice { kind: string; nominal: number; reason: string }

export function adviseTolerances(args: {
  dims: AdviceDim[]; features: FeatureReport;
  habits?: HabitProfile | null; faceStress?: FaceStress[] | null;
}): ToleranceCard[] {
  return adviseTolerancesDetailed(args).cards;
}

export function adviseTolerancesDetailed(args: {
  dims: AdviceDim[]; features: FeatureReport;
  habits?: HabitProfile | null; faceStress?: FaceStress[] | null;
}): { cards: ToleranceCard[]; skipped: SkippedAdvice[] } {
  const stressByFace = new Map((args.faceStress ?? []).map((s) => [s.faceId, s]));
  const skipped: SkippedAdvice[] = [];
  const cards: ToleranceCard[] = [];
  for (const dim of args.dims) {
    try {
      sizeSegment(dim.nominal);
    } catch {
      skipped.push({
        kind: dim.kind, nominal: dim.nominal,
        reason: '超出 GB/T 1800 覆盖范围(0,3150]mm,第一期不给建议',
      });
      continue;
    }
    const caveats: string[] = [];
    const faceIds = faceIdsOf(dim.kind, dim.nominal, args.features);
    if (faceIds.length === 0) caveats.push('未关联到 3D 特征,FEA 依据不可用');

    // 依据一:习惯
    const bucket = args.habits ? lookupHabit(args.habits, dim.kind, dim.nominal) : null;
    let top1Span: number;
    let top1: { plus: number; minus: number };
    let range: [number, number];
    if (bucket && bucket.n >= HABIT_MIN_SAMPLES) {
      top1Span = bucket.p50;
      range = [bucket.p25, bucket.p75];
      if (bucket.symRatio < 0.5 && bucket.asymPlusP50 !== undefined && bucket.asymMinusP50 !== undefined
        && (bucket.asymSameSignCount ?? 0) === 0) {
        top1 = { plus: bucket.asymPlusP50, minus: bucket.asymMinusP50 };  // 桶主形态非对称:按客户习惯出非对称建议
      } else {
        top1 = { plus: top1Span / 2, minus: top1Span / 2 };
        if (bucket.symRatio < 0.5 && (bucket.asymSameSignCount ?? 0) > 0) {
          // 同号堆叠(公差带恒在公称之上/之下):plus/minus 不是常规上下偏差的直觉含义,
          // 非对称建议在此形态下方向性不可靠——降级对称并显式告警,交由人工按图核实。
          caveats.push('桶内含同号偏差标注(公差带不跨公称),非对称建议暂缓——请按客户图形态人工定向');
        }
      }
    } else {
      const gbSpan = itTolUm(dim.nominal, FALLBACK_GRADE) / 1000;
      top1Span = gbSpan;
      top1 = { plus: top1Span / 2, minus: top1Span / 2 };
      range = [itTolUm(dim.nominal, 10) / 1000, itTolUm(dim.nominal, 12) / 1000];
      caveats.push(args.habits
        ? (bucket ? `习惯样本不足(n=${bucket.n}),仅 GB 参照` : '该尺寸段无习惯样本,仅 GB 参照')
        : '无习惯档案,仅 GB 参照');
    }

    // 依据二:FEA(证据与告警,不改值)
    const stressRows = faceIds
      .map((id) => stressByFace.get(id))
      .filter((s): s is FaceStress => !!s && s.margin !== null);
    const worst = [...stressRows].sort((a, b) => a.margin! - b.margin!)[0] ?? null;
    if (args.faceStress && faceIds.length > 0 && stressRows.length < faceIds.length) {
      caveats.push(`应力证据仅覆盖 ${stressRows.length}/${faceIds.length} 个关联面,余量可能被低估`);
    }
    if (worst && worst.margin! < FEA_CRITICAL_MARGIN) {
      caveats.push(`应力关键面(margin=${worst.margin!.toFixed(2)}),建议公差从紧并复核`);
    }

    // 依据三:GB 参照(与 top1 卡片同源:非对称分支 top1Span 是全桶 span 中位数,
    // 与实际输出的 plus+minus 并非同一个量,可能跨 IT 档自相矛盾——统一取
    // top1.plus+top1.minus,使 itRef 与卡片实际建议永远同源)。
    const it = nearestIT(dim.nominal, top1.plus + top1.minus);

    cards.push({
      dim: { ...dim, faceIds },
      suggestion: {
        top1,
        range,
        itRef: `IT${it.grade}(≈${(it.tolUm / 1000).toFixed(3)}mm)`,
      },
      evidence: {
        habit: bucket && bucket.n >= HABIT_MIN_SAMPLES
          ? { n: bucket.n, p50: bucket.p50, segMin: bucket.segMin, segMax: bucket.segMax }
          : null,
        fea: worst ? { margin: worst.margin!, maxVM: worst.maxVM! } : null,
        gb: { grade: it.grade, tolUm: it.tolUm },
      },
      caveats,
    });
  }
  return { cards, skipped };
}
