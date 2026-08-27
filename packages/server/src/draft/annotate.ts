// annotate 管线编排(P1b Task 7):把 Task 1-6 的各自独立模块串成一条完整流水线——
// parseDxf → clusterViews →(轴向 matchAxialView 定 scale;剖视 anchorSectionView
// 用该 scale,view_hints 可覆盖分类/方向)→ planDimsDetailed → writeAnnotations
// (sidecar,layer='CALIPER_DIMS')→ 组装 AnnotateReport。本文件只做编排,不重复
// 各模块已有的算法(轴向 RANSAC/剖视 bbox 拟合/六类规则/ezdxf 写出),那些都是
// view-match.ts/dim-planner.ts/sidecar.ts 的关注点。
//
// dimStyle 选择:doc.dimStyles 里含 'GB' 的第一个,否则回退 'ISO-25'(sidecar.ts
// 的 writeAnnotations 对源文件里不存在的 dimStyle 还会再退一层到 ISO-25 并报
// warning——两层回退互不冲突,这里选的只是"优先尝试哪个名字")。
//
// 字高(textHeight)贯通口子([边研边改],决策记报告):dim-planner.ts 的
// planDims/planDimsDetailed 暴露了可选 textHeight 参数,本应从 doc 选中的
// dimStyle 读 DIMTXT(组码 140)真值传入。但 dxf-read.ts 的 parseTables 目前只
// 收 DIMSTYLE 表项的名字(见 DxfDocument.dimStyles: string[]),不解析表项内的
// 任何数值组码(包括 140)——P1a 既定接口只有名字列表这一件事可用。本任务不
// 扩展 dxf-read.ts 去解 DIMTXT(独立的解析器改动,超出本任务"编排"的范围),
// 走 brief 给的 (a) 分支:不传 textHeight,走 planDims 默认值 4.0mm(Task 6 已
// 从客户 DXF 实测 DIMTXT=4.0mm 校正过的默认,与"读真值"路线在数值上恰好一致,
// 只是没有真正接上 DIMTXT 解析这条管线)。DIMTXT 解析留给后续任务(需要先在
// dxf-read.ts 给 DxfDocument 加类似 `dimStyleTextHeights: Record<string, number>`
// 的结构性扩展)。

import fs from 'node:fs';
import { CaliperError } from '../errors.js';
import type { FeatureReport } from './semantics.js';
import { parseDxf } from './dxf-read.js';
import { clusterViews } from './view-cluster.js';
import type { ViewRegion } from './view-cluster.js';
import { matchAxialView, anchorSectionView } from './view-match.js';
import type { AxialMatch, SectionAnchor } from './view-match.js';
import { planDimsDetailed } from './dim-planner.js';
import { writeAnnotations } from './sidecar.js';
import type { AnnotationInstr } from './sidecar.js';

/** 人工视图指定(brief 原文):跳过或误判的视图可由调用方(通常是 MCP 工具的
 * 上层 agent 对话)指定分类/方向后重跑,不必依赖自动判定。 */
export interface ViewHint {
  viewId: number;
  kind: 'axial' | 'section';
  axisDir?: 'horizontal' | 'vertical';
  zPos?: 1 | -1;
}

export interface AnnotateReport {
  outPath: string;
  views: {
    viewId: number;
    kind: string;
    scale: number | null;
    confidence: number;
    status: 'anchored' | 'skipped';
    reason?: string;
  }[];
  planned: { kind: string; count: number }[];
  written: number;
  auditErrors: number;
  warnings: string[];
}

const LAYER = 'CALIPER_DIMS';
const FALLBACK_DIM_STYLE = 'ISO-25';

function readDxfFileGuarded(filePath: string): Buffer {
  try {
    return fs.readFileSync(filePath);
  } catch {
    throw new CaliperError('E_FILE_NOT_FOUND', `找不到文件:${filePath}`, '请确认路径是否正确');
  }
}

/** doc.dimStyles 里含 'GB' 的第一个,否则 'ISO-25'(brief 原文的选择规则)。 */
function pickDimStyle(dimStyles: string[]): string {
  return dimStyles.find((name) => name.includes('GB')) ?? FALLBACK_DIM_STYLE;
}

function hintOf(hints: ViewHint[] | undefined, viewId: number): ViewHint | undefined {
  return hints?.find((h) => h.viewId === viewId);
}

/** hint 存在时以 hint.kind 覆盖 view-cluster.ts 的自动分类结果(brief:"viewHints 覆盖分类/方向")。 */
function effectiveKind(region: ViewRegion, hints: ViewHint[] | undefined): ViewRegion['kind'] {
  return hintOf(hints, region.id)?.kind ?? region.kind;
}

/**
 * annotate 管线编排:把 3D 真值(FeatureReport)标注到客户 DXF 图纸上。
 *
 * 编排顺序(brief 原文):parseDxf → clusterViews →(轴向区域跑 matchAxialView,
 * 取 confidence 最优者的 scale;剖视区域跑 anchorSectionView,用该 scale,
 * hint 覆盖分类/方向)→ planDimsDetailed(六类规则)→ writeAnnotations(sidecar,
 * layer='CALIPER_DIMS')→ 组装 AnnotateReport。
 *
 * 错误判据(brief 原文,顺序即优先级——模型不符比"什么都没匹配上"更具体、更
 * 值得优先报告):
 * - 有轴向区域但全部配准失败(matchAxialView 全 null)→ E_MODEL_MISMATCH
 *   ("该 STEP 与 DXF 可能不是同一零件"):此时必然也没有 scale 可供剖视锚定,
 *   下面的 E_VIEW_MATCH 条件同样会成立,但 E_MODEL_MISMATCH 更能指出问题所在,
 *   优先抛出。
 * - 轴向全 null(或压根没有轴向区域)且没有任何剖视锚定成功 → E_VIEW_MATCH
 *   ("整图无视图可配准")。
 * - E_SIDECAR_MISSING 由 writeAnnotations→locateSidecar 内部抛出,本函数不
 *   拦截,原样透传(brief:"sidecar 缺失 → E_SIDECAR_MISSING 透传")。
 */
export async function annotateDrawing(
  features: FeatureReport,
  dxfPath: string,
  outPath: string,
  opts?: { viewHints?: ViewHint[] },
): Promise<AnnotateReport> {
  const doc = parseDxf(readDxfFileGuarded(dxfPath));
  const regions = clusterViews(doc);
  const hints = opts?.viewHints;

  const axialRegions = regions.filter((r) => effectiveKind(r, hints) === 'axial');
  const sectionRegions = regions.filter((r) => effectiveKind(r, hints) === 'section');
  const otherRegions = regions.filter((r) => {
    const k = effectiveKind(r, hints);
    return k !== 'axial' && k !== 'section';
  });

  const views: AnnotateReport['views'] = [];

  // ---- 轴向:逐区域配准,取 confidence 最优者的 scale 供剖视用 ----
  const matchedAxial: AxialMatch[] = [];
  for (const region of axialRegions) {
    const match = matchAxialView(region, features);
    if (match) {
      matchedAxial.push(match);
      views.push({ viewId: region.id, kind: 'axial', scale: match.scale, confidence: match.confidence, status: 'anchored' });
    } else {
      views.push({
        viewId: region.id,
        kind: 'axial',
        scale: null,
        confidence: 0,
        status: 'skipped',
        reason: '轴向视图配准失败(同心圆直径序列与 3D 特征命中率不足 30%)',
      });
    }
  }
  const bestAxial = matchedAxial.reduce<AxialMatch | null>(
    (best, m) => (!best || m.confidence > best.confidence ? m : best),
    null,
  );
  const bestScale = bestAxial?.scale;

  // ---- 剖视:用轴向定出的 scale 锚定;hint 可覆盖 axisDir/zPos ----
  const matchedSections: SectionAnchor[] = [];
  for (const region of sectionRegions) {
    if (bestScale === undefined) {
      views.push({
        viewId: region.id,
        kind: 'section',
        scale: null,
        confidence: 0,
        status: 'skipped',
        reason: '无轴向配准可提供比例尺,剖视锚定跳过',
      });
      continue;
    }
    const hint = hintOf(hints, region.id);
    const anchor = anchorSectionView(
      region,
      features,
      bestScale,
      hint ? { axisDir: hint.axisDir, zPos: hint.zPos } : undefined,
    );
    if (anchor) {
      matchedSections.push(anchor);
      views.push({ viewId: region.id, kind: 'section', scale: anchor.scale, confidence: anchor.confidence, status: 'anchored' });
    } else {
      views.push({
        viewId: region.id,
        kind: 'section',
        scale: bestScale,
        confidence: 0,
        status: 'skipped',
        reason: '剖视锚定失败(区域 bbox 与 3D 尺寸包络的残差超过阈值,或方向判定不符)',
      });
    }
  }

  for (const region of otherRegions) {
    views.push({ viewId: region.id, kind: 'other', scale: null, confidence: 0, status: 'skipped', reason: '未识别为工程视图' });
  }

  // ---- 错误判据(见函数头注释,顺序即优先级) ----
  if (axialRegions.length > 0 && matchedAxial.length === 0) {
    throw new CaliperError(
      'E_MODEL_MISMATCH',
      '轴向视图的同心圆直径序列与 3D 特征命中率均低于 30%,该 STEP 与 DXF 可能不是同一零件',
      '请确认导入的模型与该 DXF 图纸对应同一零件;如确认对应,可用 view_hints 指定视图分类/方向后重跑',
    );
  }
  if (matchedAxial.length === 0 && matchedSections.length === 0) {
    throw new CaliperError(
      'E_VIEW_MATCH',
      '整张图纸没有任何可配准的视图(无轴向匹配,亦无剖视锚定)',
      '请检查 DXF 是否含有效的工程视图,或用 view_hints 指定视图分类/方向后重跑',
    );
  }

  // ---- 六类规则决策(textHeight 走默认 4.0,见文件头注释) ----
  const { dims, skipped } = planDimsDetailed(features, matchedAxial, matchedSections);
  const instrs: AnnotationInstr[] = dims.map((d) => d.instr);
  const dimStyle = pickDimStyle(doc.dimStyles);

  // ---- sidecar 写出(E_SIDECAR_MISSING 等错误原样透传,不在此处拦截) ----
  const sidecarResult = await writeAnnotations(dxfPath, outPath, instrs, { layer: LAYER, dimStyle });

  const plannedCounts = new Map<string, number>();
  for (const d of dims) plannedCounts.set(d.kind, (plannedCounts.get(d.kind) ?? 0) + 1);
  const planned = [...plannedCounts.entries()].map(([kind, count]) => ({ kind, count }));

  const warnings = [...skipped.map((s) => `[${s.kind}] ${s.reason}`), ...sidecarResult.warnings];

  return {
    outPath: sidecarResult.outPath,
    views,
    planned,
    written: sidecarResult.written,
    auditErrors: sidecarResult.auditErrors,
    warnings,
  };
}
