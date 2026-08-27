// 路线B第二步编排:生成视图 → 排图 → 几何DXF → dim-planner 自动标注(经 ezdxf
// sidecar 追加)→ 完整标注图。配准环节不存在:layout 直接构造 AxialMatch/
// SectionAnchor,几何与标注共用同一套图纸坐标,天然同帧。
import fs from 'node:fs';
import path from 'node:path';
import type { GeometryClient } from '../../geometry/client.js';
import type { FaceInfo, HlrViewDef } from '../../geometry/protocol.js';
import type { FeatureReport } from '../semantics.js';
import { planDimsDetailed } from '../dim-planner.js';
import { writeAnnotations } from '../sidecar.js';
import { layoutDrawing, type V3 } from './layout.js';
import { buildDrawingDxf } from './dxf-geom.js';

export interface ComposeReport {
  planned: number;
  skipped: { kind: string; reason: string }[];
  written: number;
  auditErrors: number;
  outPath: string;
  geomDxfPath: string;
  warnings: string[];
}

const cross = (a: V3, b: V3): V3 =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const neg = (a: V3): V3 => [-a[0], -a[1], -a[2]];
const anyPerp = (a: V3): V3 => norm(cross(a, Math.abs(a[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));

export async function composeDrawing(args: {
  client: GeometryClient; modelId: string;
  features: FeatureReport; faces: FaceInfo[];
  outPath: string; timeoutMs?: number;
}): Promise<ComposeReport> {
  const { client, modelId, features, faces, outPath } = args;
  if (!features.revolution) {
    throw new Error('composeDrawing 需要回转体模型(revolution 为空)');
  }
  const axis = norm(features.revolution.axisDir as V3);
  const origin = features.revolution.axisPoint as V3;
  const n = anyPerp(axis);

  const views: HlrViewDef[] = [
    { id: 'front-section', dir: neg(n), up: axis, section: { origin, normal: n } },
    { id: 'top', dir: neg(axis), up: n },
  ];
  const res = await client.hlrProject(
    { modelId, algo: 'exact', views }, args.timeoutMs ?? 600_000);
  // 按 id 取对应结果,不依赖数组顺序(hlrProject 契约只用 id 关联输入/输出)。
  const sectionView = res.views.find((v) => v.id === 'front-section');
  const topView = res.views.find((v) => v.id === 'top');
  if (!sectionView || !topView) {
    throw new Error(
      `hlrProject 返回视图缺失(期望 front-section/top,实得 ${res.views.map((v) => v.id).join(',')})`);
  }

  const layout = layoutDrawing({
    sectionView, topView, axisDir: axis, axisPoint: origin, n, features, faces,
  });

  const geomDxfPath = outPath.replace(/\.dxf$/i, '') + '.geom.dxf';
  fs.mkdirSync(path.dirname(geomDxfPath), { recursive: true });
  fs.writeFileSync(geomDxfPath, buildDrawingDxf(layout.primitives));

  const plan = planDimsDetailed(features, [layout.axial], [layout.anchor]);
  const side = await writeAnnotations(
    geomDxfPath, outPath, plan.dims.map((d) => d.instr),
    { layer: 'CALIPER_DIMS', dimStyle: 'ISO-25' });

  return {
    planned: plan.dims.length,
    skipped: plan.skipped,
    written: side.written,
    auditErrors: side.auditErrors,
    outPath: side.outPath,
    geomDxfPath,
    warnings: [...layout.warnings, ...side.warnings],
  };
}
