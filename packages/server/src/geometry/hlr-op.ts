// HLR 视图生成原型(路线B实证第一步,spec: 2026-07-08-caliper-hlr-view-prototype-design.md)。
// 独立文件不并入 occt-ops:原型只加不改;HLR 慢/挂经 worker 超时重启隔离,不影响方案 A。
import { getOc, type OpenCascadeInstance } from './occt-init.js';
import { getSession } from './occt-ops.js';
import { CaliperError } from '../errors.js';
import type {
  HlrProjectParams, HlrProjectResult, HlrViewResult, HlrViewDef, HlrEdge, HlrTimings,
} from './protocol.js';
import { chainLoops } from '../draft/hlr/chain.js';

const MAX_POINTS_PER_VIEW = 50_000;

type V3 = [number, number, number];
const cross = (a: V3, b: V3): V3 =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const neg = (a: V3): V3 => [-a[0], -a[1], -a[2]];

function explodeShapes(oc: OpenCascadeInstance, shape: any, type: any): any[] {
  const out: any[] = [];
  if (!shape || shape.IsNull()) return out;
  const ex = new oc.TopExp_Explorer_2(shape, type, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
  for (; ex.More(); ex.Next()) out.push(ex.Current());
  return out;
}

interface ExtractCtx { deflection: number; points: number; warnings: string[] }

// HLR 输出边已在投影坐标系内(XY 即图面坐标)。圆/圆弧保解析参数(俯视孔标直径、
// 特征反查都要真圆);其余曲线 GCPnts 离散折线。返回 false 表示点数预算耗尽。
function extractEdges(
  oc: OpenCascadeInstance, compound: any, cls: HlrEdge['cls'], ctx: ExtractCtx, out: HlrEdge[],
): boolean {
  for (const raw of explodeShapes(oc, compound, oc.TopAbs_ShapeEnum.TopAbs_EDGE)) {
    const edge = oc.TopoDS.Edge_1(raw);
    const c = new oc.BRepAdaptor_Curve_2(edge);
    if (c.GetType() === oc.GeomAbs_CurveType.GeomAbs_Circle) {
      const circ = c.Circle();
      const ax = circ.Axis().Direction();
      if (Math.abs(ax.Z()) > 0.999) {  // 面内圆才可保真;理论上 HLR 输出必然面内
        const loc = circ.Location();
        const cx = loc.X(), cy = loc.Y();
        const p0 = c.Value(c.FirstParameter());
        const span = c.LastParameter() - c.FirstParameter();  // 圆参数=弧角,span>0
        const ccw = ax.Z() > 0;
        const full = Math.abs(span - Math.PI * 2) < 1e-9;
        // a0/a1 归一为视图系绝对角:直接由真实端点反求,消除圆自身局部帧
        // (XDirection 面内旋转/左手系)对下游 cos/sin 端点重建的影响。
        const a0 = full ? 0 : Math.atan2(p0.Y() - cy, p0.X() - cx);
        const a1 = full ? Math.PI * 2 : (ccw ? a0 + span : a0 - span);
        out.push({ kind: 'circle', cls, c: [cx, cy], r: circ.Radius(), a0, a1, ccw });
        continue;
      }
    }
    const q = new oc.GCPnts_QuasiUniformDeflection_2(c, ctx.deflection, oc.GeomAbs_Shape.GeomAbs_C1);
    if (!q.IsDone()) { ctx.warnings.push('某条投影边离散失败,已跳过'); continue; }
    const n = q.NbPoints();
    if (ctx.points + n > MAX_POINTS_PER_VIEW) {
      ctx.warnings.push(`折线点数超 ${MAX_POINTS_PER_VIEW} 上限,输出被截断`);
      return false;
    }
    ctx.points += n;
    const pts: number[] = [];
    for (let i = 1; i <= n; i++) { const p = q.Value(i); pts.push(p.X(), p.Y()); }
    out.push({ kind: 'polyline', cls, pts });
  }
  return true;
}

function projectOne(
  oc: OpenCascadeInstance, shape: any, diag: number,
  def: HlrViewDef, algo: 'exact' | 'poly',
): HlrViewResult {
  const warnings: string[] = [];
  const timings: HlrTimings = { cutMs: 0, meshMs: 0, hlrMs: 0, hideMs: 0, extractMs: 0, totalMs: 0 };
  const tStart = performance.now();

  const zdir = neg(norm(def.dir));                 // 投影系 Z:指向观察者
  const xdir = norm(cross(norm(def.up), zdir));    // X = up × Z ⇒ 图面 Y = up

  let target = shape;
  const sectionLoops: number[][] = [];
  if (def.section) {
    const t = performance.now();
    try {
      const D = diag * 2;
      const ydir = cross(zdir, xdir);
      // 刀具体 = 大包围盒(不用真半空间:OCCT 半空间布尔偶发脆,盒子稳),
      // 从剖切面起沿 +zdir(观察者一侧)延伸 D,横向 ±D 覆盖全形。
      const corner = new oc.gp_Pnt_3(
        def.section.origin[0] - (xdir[0] + ydir[0]) * D,
        def.section.origin[1] - (xdir[1] + ydir[1]) * D,
        def.section.origin[2] - (xdir[2] + ydir[2]) * D);
      const axes = new oc.gp_Ax2_2(corner,
        new oc.gp_Dir_4(zdir[0], zdir[1], zdir[2]),
        new oc.gp_Dir_4(xdir[0], xdir[1], xdir[2]));
      const box = new oc.BRepPrimAPI_MakeBox_5(axes, 2 * D, 2 * D, D).Shape();
      const cut = new oc.BRepAlgoAPI_Cut_3(shape, box, new oc.Message_ProgressRange_1());
      cut.Build(new oc.Message_ProgressRange_1());
      if (cut.IsDone()) target = cut.Shape();
      else warnings.push('剖切布尔失败,该视图降级为不剖外形投影');
    } catch (err) {
      warnings.push('剖切布尔异常,该视图降级为不剖外形投影:' + String(err));
    } finally {
      timings.cutMs = performance.now() - t;
    }
  }

  // 投影器原点固定在世界原点:OCCT HLR 边输出只用投影旋转、忽略原点平移,
  // 而 Project_1 是含平移的完整变换——原点非零时剖面轮廓会相对边整体错位
  // (真件实测差=axisPoint 投影高度)。同帧的唯一稳妥做法是双方都用零平移。
  const ax2 = new oc.gp_Ax2_2(
    new oc.gp_Pnt_3(0, 0, 0),
    new oc.gp_Dir_4(zdir[0], zdir[1], zdir[2]),
    new oc.gp_Dir_4(xdir[0], xdir[1], xdir[2]));
  const projector = new oc.HLRAlgo_Projector_2(ax2);

  const edges: HlrEdge[] = [];
  const ctx: ExtractCtx = { deflection: Math.max(diag * 5e-4, 0.005), points: 0, warnings };

  if (algo === 'exact') {
    let t = performance.now();
    const hlr = new oc.HLRBRep_Algo_1();
    hlr.Add_2(target, 0);
    hlr.Projector_1(projector);
    hlr.Update();
    timings.hlrMs = performance.now() - t;
    t = performance.now();
    hlr.Hide_1();
    timings.hideMs = performance.now() - t;
    const toShape = new oc.HLRBRep_HLRToShape(new oc.Handle_HLRBRep_Algo_2(hlr));
    t = performance.now();
    extractEdges(oc, toShape.VCompound_1(), 'visible', ctx, edges)
      && extractEdges(oc, toShape.Rg1LineVCompound_1(), 'visible', ctx, edges)
      && extractEdges(oc, toShape.OutLineVCompound_1(), 'outline', ctx, edges)
      && extractEdges(oc, toShape.HCompound_1(), 'hidden', ctx, edges)
      && extractEdges(oc, toShape.Rg1LineHCompound_1(), 'hidden', ctx, edges)
      && extractEdges(oc, toShape.OutLineHCompound_1(), 'hidden', ctx, edges);
    timings.extractMs = performance.now() - t;
  } else {
    let t = performance.now();
    // PolyAlgo 基于三角化;剖切产物是新 shape,需自带网格(与 tessellate 同参数)
    new oc.BRepMesh_IncrementalMesh_2(target, Math.max(diag * 0.004, 0.01), false, 0.3, false);
    timings.meshMs = performance.now() - t;
    t = performance.now();
    const poly = new oc.HLRBRep_PolyAlgo_1();
    poly.Load(target);
    poly.Projector_2(projector);
    poly.Update();                      // poly 的隐藏计算含在 Update 内,hideMs 记 0
    timings.hlrMs = performance.now() - t;
    const toShape = new oc.HLRBRep_PolyHLRToShape();
    toShape.Update(new oc.Handle_HLRBRep_PolyAlgo_2(poly));
    t = performance.now();
    extractEdges(oc, toShape.VCompound_1(), 'visible', ctx, edges)
      && extractEdges(oc, toShape.Rg1LineVCompound_1(), 'visible', ctx, edges)
      && extractEdges(oc, toShape.OutLineVCompound_1(), 'outline', ctx, edges)
      && extractEdges(oc, toShape.HCompound_1(), 'hidden', ctx, edges)
      && extractEdges(oc, toShape.Rg1LineHCompound_1(), 'hidden', ctx, edges)
      && extractEdges(oc, toShape.OutLineHCompound_1(), 'hidden', ctx, edges);
    timings.extractMs = performance.now() - t;
  }

  if (def.section && target !== shape) {
    const t = performance.now();
    const segs: number[][] = [];
    const sOrigin = new oc.gp_Pnt_3(
      def.section.origin[0], def.section.origin[1], def.section.origin[2]);
    const planeTol = Math.max(diag * 1e-6, 1e-4);
    for (const rawF of explodeShapes(oc, target, oc.TopAbs_ShapeEnum.TopAbs_FACE)) {
      const face = oc.TopoDS.Face_1(rawF);
      const surf = new oc.BRepAdaptor_Surface_2(face, true);
      if (surf.GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Plane) continue;
      const pln = surf.Plane();
      const pd = pln.Axis().Direction();
      const dot = pd.X() * zdir[0] + pd.Y() * zdir[1] + pd.Z() * zdir[2];
      if (Math.abs(dot) < 0.9999) continue;              // 法向须平行视线
      if (pln.Distance_1(sOrigin) > planeTol) continue;   // 且落在剖切面上
      for (const rawE of explodeShapes(oc, face, oc.TopAbs_ShapeEnum.TopAbs_EDGE)) {
        const c = new oc.BRepAdaptor_Curve_2(oc.TopoDS.Edge_1(rawE));
        const q = new oc.GCPnts_QuasiUniformDeflection_2(
          c, ctx.deflection, oc.GeomAbs_Shape.GeomAbs_C1);
        if (!q.IsDone()) continue;
        const seg: number[] = [];
        const p2d = new oc.gp_Pnt2d_1();
        for (let i = 1; i <= q.NbPoints(); i++) {
          projector.Project_1(q.Value(i), p2d);
          seg.push(p2d.X(), p2d.Y());
        }
        segs.push(seg);
      }
    }
    const { loops, openChains } = chainLoops(segs, Math.max(diag * 1e-5, 1e-3));
    if (openChains > 0) {
      warnings.push(`剖面轮廓有 ${openChains} 条链未闭合,剖面线可能不完整`);
    }
    sectionLoops.push(...loops);
    timings.extractMs += performance.now() - t;
  }

  timings.totalMs = performance.now() - tStart;
  return { id: def.id, edges, sectionLoops, warnings, timings };
}

async function hlrProject(params: HlrProjectParams): Promise<HlrProjectResult> {
  const oc = await getOc();
  const session = getSession(params.modelId);
  if (session.summary.kind === 'mesh') {
    throw new CaliperError('E_UNSUPPORTED_FORMAT',
      'STL 网格模型不支持 HLR 出视图', '请提供 STEP 文件');
  }
  const b = session.summary.bbox;
  const diag = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
  return {
    views: params.views.map((def) => projectOne(oc, session.shape, diag, def, params.algo)),
  };
}

export function registerHlrOp(handlers: Record<string, (p: any) => Promise<unknown>>) {
  handlers.hlrProject = hlrProject;
}
