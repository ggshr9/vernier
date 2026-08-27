import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getOc, type OpenCascadeInstance } from './occt-init.js';
import { CaliperError } from '../errors.js';
import { encodeGlb, type PartMesh, type FaceRange } from './glb.js';
import type {
  ModelSummary, FaceInfo, PartInfo, TessellateResult, MassProps, InterferencePair,
  ImportModelParams, HasSessionParams,
} from './protocol.js';

export interface Session {
  shape: any;
  solids: any[];
  faces: any[];          // TopoDS_Face,下标即 faceId(全系统权威定义)
  faceInfos?: FaceInfo[]; // tessellate 时填充
  summary: ModelSummary;
  lastAccess: number;     // performance.now(),单调递增,用于 LRU
}

export const sessions = new Map<string, Session>();

const DEFAULT_MAX_SESSIONS = 8;

// 显式释放会话持有的 embind 包装对象:仅 sessions.delete 不会回收 WASM 堆内存,
// 必须逐个 .delete()。OCCT TShape 底层是句柄引用计数,释放包装即减引用,
// 引用归零后底层几何随之回收。best-effort:embind 对象重复 delete 会抛,
// 每个调用都包 try/catch 吞错——释放失败不影响逐出/覆盖本身。
function disposeSession(session: Session): void {
  for (const f of session.faces) {
    try { f?.delete?.(); } catch { /* 已释放,忽略 */ }
  }
  for (const s of session.solids) {
    try { s?.delete?.(); } catch { /* 已释放,忽略 */ }
  }
  try { session.shape?.delete?.(); } catch { /* 已释放,忽略 */ }
}

// 覆盖式 set:同 id 已有会话时先 dispose 旧的,再写入新的
function setSession(modelId: string, session: Session): void {
  const old = sessions.get(modelId);
  if (old) disposeSession(old);
  sessions.set(modelId, session);
}

// 逐出 lastAccess 最旧的会话(不含 excludeId,即刚导入/刚访问的那个)
function evictLru(maxSessions: number, excludeId: string) {
  while (sessions.size > maxSessions) {
    let oldestId: string | undefined;
    let oldestAt = Infinity;
    for (const [id, s] of sessions) {
      if (id === excludeId) continue;
      if (s.lastAccess < oldestAt) {
        oldestAt = s.lastAccess;
        oldestId = id;
      }
    }
    if (oldestId === undefined) break;
    disposeSession(sessions.get(oldestId)!);
    sessions.delete(oldestId);
  }
}

function explode(oc: OpenCascadeInstance, shape: any, type: any): any[] {
  const out: any[] = [];
  const ex = new oc.TopExp_Explorer_2(shape, type, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
  for (; ex.More(); ex.Next()) out.push(ex.Current());
  return out;
}

function readFileGuarded(filePath: string, maxBytes: number): Buffer {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new CaliperError('E_FILE_NOT_FOUND', `找不到文件:${filePath}`, '请确认路径是否正确');
  }
  if (stat.size > maxBytes) {
    const mb = (stat.size / 1024 / 1024).toFixed(1);
    throw new CaliperError('E_FILE_TOO_LARGE',
      `文件 ${mb}MB 超过 ${(maxBytes / 1024 / 1024).toFixed(0)}MB 上限,大模型可能导致内存溢出`,
      '请简化模型或拆分装配后再导入');
  }
  return fs.readFileSync(filePath);
}

async function importModel(params: ImportModelParams): Promise<ModelSummary> {
  const oc = await getOc();
  const ext = path.extname(params.filePath).toLowerCase();
  if (ext !== '.step' && ext !== '.stp') {
    // .stl 在 Task 10 加入;其余格式拒绝
    if (ext === '.stl') return importStl(oc, params);
    throw new CaliperError('E_UNSUPPORTED_FORMAT',
      `不支持的格式 ${ext},当前支持 .step/.stp/.stl`, '请转换为 STEP 格式后导入');
  }
  const bytes = readFileGuarded(params.filePath, params.maxBytes);

  oc.FS.writeFile('/in.step', bytes);
  const reader = new oc.STEPControl_Reader_1();
  const status = reader.ReadFile('/in.step');
  if (status !== oc.IFSelect_ReturnStatus.IFSelect_RetDone) {
    oc.FS.unlink('/in.step');
    throw new CaliperError('E_PARSE_FAILED',
      'STEP 文件解析失败,文件可能损坏或包含不支持的实体',
      '请用原 CAD 软件重新导出 STEP(AP214/AP242),再试一次');
  }
  reader.TransferRoots(new oc.Message_ProgressRange_1());
  oc.FS.unlink('/in.step');
  const shape = reader.OneShape();
  if (shape.IsNull()) {
    throw new CaliperError('E_PARSE_FAILED', 'STEP 文件中没有可用的几何实体', '请检查导出设置');
  }

  const solids = explode(oc, shape, oc.TopAbs_ShapeEnum.TopAbs_SOLID);
  const faces = explode(oc, shape, oc.TopAbs_ShapeEnum.TopAbs_FACE);
  const warnings: string[] = [];
  if (solids.length === 0) {
    warnings.push('几何不封闭(未找到实体),体积/质量结果不可信');
  }

  const bnd = new oc.Bnd_Box_1();
  oc.BRepBndLib.Add(shape, bnd, false);
  const min = bnd.CornerMin(), max = bnd.CornerMax();

  // OCCT 的 STEP 读取默认把长度单位规范化为 mm(xstep.cascade.unit=MM)
  const parts: PartInfo[] =
    solids.length > 0
      ? solids.map((_, i) => ({ name: `Part ${i + 1}`, solids: 1 }))
      : [{ name: 'Part 1', solids: 0 }];

  const summary: ModelSummary = {
    modelId: params.modelId ?? crypto.randomUUID(),
    kind: 'brep',
    fileName: path.basename(params.filePath),
    units: 'mm',
    unitsAssumed: false,
    parts,
    bbox: {
      min: [min.X(), min.Y(), min.Z()],
      max: [max.X(), max.Y(), max.Z()],
    },
    warnings,
  };
  setSession(summary.modelId, { shape, solids, faces, summary, lastAccess: performance.now() });
  evictLru(params.maxSessions ?? DEFAULT_MAX_SESSIONS, summary.modelId);
  return summary;
}

async function importStl(oc: OpenCascadeInstance, params: ImportModelParams): Promise<ModelSummary> {
  const bytes = readFileGuarded(params.filePath, params.maxBytes);
  oc.FS.writeFile('/in.stl', bytes);
  const shape = new oc.TopoDS_Shape();
  const reader = new oc.StlAPI_Reader();
  const ok = reader.Read(shape, '/in.stl');
  oc.FS.unlink('/in.stl');
  if (!ok || shape.IsNull()) {
    throw new CaliperError('E_PARSE_FAILED', 'STL 文件解析失败,文件可能损坏',
      '请重新导出 STL,或改用 STEP 格式');
  }
  const faces = explode(oc, shape, oc.TopAbs_ShapeEnum.TopAbs_FACE);
  const bnd = new oc.Bnd_Box_1();
  oc.BRepBndLib.Add(shape, bnd, false);
  const min = bnd.CornerMin(), max = bnd.CornerMax();
  const summary: ModelSummary = {
    modelId: params.modelId ?? crypto.randomUUID(),
    kind: 'mesh',
    fileName: path.basename(params.filePath),
    units: 'mm',
    unitsAssumed: true,
    parts: [{ name: 'Part 1', solids: 0 }],
    bbox: { min: [min.X(), min.Y(), min.Z()], max: [max.X(), max.Y(), max.Z()] },
    warnings: [
      'STL 不含单位信息,已按 mm 处理',
      'STL 无 B-Rep 几何,不支持仿真与面测量;质量属性为网格近似值',
    ],
  };
  setSession(summary.modelId, { shape, solids: [], faces, summary, lastAccess: performance.now() });
  evictLru(params.maxSessions ?? DEFAULT_MAX_SESSIONS, summary.modelId);
  return summary;
}

export function getSession(modelId: string): Session {
  const s = sessions.get(modelId);
  if (!s) {
    throw new CaliperError('E_MODEL_NOT_FOUND',
      `模型 ${modelId} 不存在(可能因内核重启丢失)`, '请重新 import_model');
  }
  s.lastAccess = performance.now();
  return s;
}

async function hasSession(params: HasSessionParams): Promise<boolean> {
  return sessions.has(params.modelId);
}

async function tessellate(params: { modelId: string; glbOutPath: string }): Promise<TessellateResult> {
  const oc = await getOc();
  const session = getSession(params.modelId);
  const { shape, solids, faces } = session;

  // 线性偏差取 bbox 对角线的 0.4%,兼顾观感与体积
  const b = session.summary.bbox;
  const diag = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
  new oc.BRepMesh_IncrementalMesh_2(shape, Math.max(diag * 0.004, 0.01), false, 0.3, false);

  // face → partIndex:按 solid 遍历建立归属;无 solid 时全部归 part 0
  const faceToPart = new Map<number, number>();
  faces.forEach((_, i) => faceToPart.set(i, 0));
  solids.forEach((solid, pi) => {
    const ex = new oc.TopExp_Explorer_2(solid, oc.TopAbs_ShapeEnum.TopAbs_FACE, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
    for (; ex.More(); ex.Next()) {
      const cur = ex.Current();
      faces.forEach((f, fi) => { if (f.IsSame(cur)) faceToPart.set(fi, pi); });
    }
  });

  const faceInfos: FaceInfo[] = [];
  const partCount = Math.max(solids.length, 1);
  const partBuf = Array.from({ length: partCount }, () => ({
    positions: [] as number[], normals: [] as number[], faceMap: [] as FaceRange[], triCount: 0,
  }));
  let totalTris = 0;

  faces.forEach((rawFace, faceId) => {
    const face = oc.TopoDS.Face_1(rawFace);
    const pi = faceToPart.get(faceId)!;
    const buf = partBuf[pi];
    const loc = new oc.TopLoc_Location_1();
    const triHandle = oc.BRep_Tool.Triangulation(face, loc, 0);
    const start = buf.triCount;
    // 顺带在现有顶点循环里累计包围盒,零额外遍历
    const extentMin: [number, number, number] = [Infinity, Infinity, Infinity];
    const extentMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    if (!triHandle.IsNull()) {
      const tri = triHandle.get();
      const trsf = loc.Transformation();
      const reversed = face.Orientation_1() === oc.TopAbs_Orientation.TopAbs_REVERSED;
      for (let t = 1; t <= tri.NbTriangles(); t++) {
        const tr = tri.Triangle(t);
        const idx = [tr.Value(1), tr.Value(2), tr.Value(3)];
        if (reversed) idx.reverse();
        const pts = idx.map((i) => tri.Node(i).Transformed(trsf));
        const [p0, p1, p2] = pts.map((p) => [p.X(), p.Y(), p.Z()]);
        const u = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
        const v = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
        const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const len = Math.hypot(...n) || 1;
        for (const p of [p0, p1, p2]) {
          buf.positions.push(p[0], p[1], p[2]);
          buf.normals.push(n[0] / len, n[1] / len, n[2] / len);
          for (let k = 0; k < 3; k++) {
            if (p[k] < extentMin[k]) extentMin[k] = p[k];
            if (p[k] > extentMax[k]) extentMax[k] = p[k];
          }
        }
        buf.triCount++;
        totalTris++;
      }
    }
    buf.faceMap.push({ faceId, start, count: buf.triCount - start });

    // 面元数据
    const adaptor = new oc.BRepAdaptor_Surface_2(face, true);
    const gp = new oc.GProp_GProps_1();
    oc.BRepGProp.SurfaceProperties_1(face, gp, false, false);
    const c = gp.CentreOfMass();
    const st = adaptor.GetType();
    const T = oc.GeomAbs_SurfaceType;
    const surface =
      st === T.GeomAbs_Plane ? 'plane' :
      st === T.GeomAbs_Cylinder ? 'cylinder' :
      st === T.GeomAbs_Cone ? 'cone' :
      st === T.GeomAbs_Sphere ? 'sphere' :
      st === T.GeomAbs_Torus ? 'torus' : 'other';
    const info: FaceInfo = {
      faceId, partIndex: pi, surface: surface as FaceInfo['surface'],
      area: gp.Mass(), center: [c.X(), c.Y(), c.Z()],
    };
    if (Number.isFinite(extentMin[0])) {
      info.extent = { min: extentMin, max: extentMax };
    }
    if (surface === 'cylinder') {
      const cyl = adaptor.Cylinder();
      info.diameter = cyl.Radius() * 2;
      const d = cyl.Axis().Direction();
      info.axis = [d.X(), d.Y(), d.Z()];
    }
    if (surface === 'torus') {
      // 圆角面的真实半径是 torus 的次半径(管道半径),直接从 B-Rep 几何参数读取,
      // 精确值——不依赖三角化 extent 的近似(修复:semantics.ts buildFillets 此前用
      // extent 三向跨度近似,对象限圆角系统性打五折,见该文件 buildFillets 注释)。
      const torus = adaptor.Torus();
      info.minorRadius = torus.MinorRadius();
    }
    faceInfos.push(info);
  });

  const parts: PartMesh[] = partBuf.map((p, i) => ({
    name: session.summary.parts[i]?.name ?? `Part ${i + 1}`,
    positions: new Float32Array(p.positions),
    normals: new Float32Array(p.normals),
    faceMap: p.faceMap,
  }));
  fs.mkdirSync(path.dirname(params.glbOutPath), { recursive: true });
  fs.writeFileSync(params.glbOutPath, encodeGlb(parts));

  session.faceInfos = faceInfos;
  return { faces: faceInfos, triangles: totalTris };
}

function faceOrThrow(session: Session, faceId: number) {
  const f = session.faces[faceId];
  if (!f) {
    throw new CaliperError('E_FACE_NOT_FOUND',
      `面 ${faceId} 不存在(该模型共 ${session.faces.length} 个面)`,
      '请用 list_faces 查看有效的 faceId');
  }
  return f;
}

async function measureDistance(params: { modelId: string; faceIdA: number; faceIdB: number }): Promise<number> {
  const oc = await getOc();
  const session = getSession(params.modelId);
  if (session.summary.kind === 'mesh') {
    throw new CaliperError('E_UNSUPPORTED_FORMAT',
      'STL 网格模型不支持面到面测量', '如需精确测量请提供 STEP 文件');
  }
  const a = faceOrThrow(session, params.faceIdA);
  const b = faceOrThrow(session, params.faceIdB);
  const dist = new oc.BRepExtrema_DistShapeShape_2(
    a, b, oc.Extrema_ExtFlag.Extrema_ExtFlag_MIN, oc.Extrema_ExtAlgo.Extrema_ExtAlgo_Grad,
    new oc.Message_ProgressRange_1());
  dist.Perform(new oc.Message_ProgressRange_1());
  return dist.Value();
}

async function massProperties(params: { modelId: string; density?: number }): Promise<MassProps> {
  const oc = await getOc();
  const session = getSession(params.modelId);
  const gp = new oc.GProp_GProps_1();
  oc.BRepGProp.VolumeProperties_1(session.shape, gp, false, false, false);
  const volume = gp.Mass();
  const c = gp.CentreOfMass();
  const result: MassProps = {
    volume,
    centroid: [c.X(), c.Y(), c.Z()],
    warnings: [...session.summary.warnings],
  };
  if (params.density !== undefined) {
    result.mass = (volume / 1000) * params.density;
  }
  return result;
}

// 取舍:任何零件对的布尔运算失败都让整个检查报错,而不是静默跳过——
// 干涉检查的假阴性("没检出干涉"实际是"求解器放弃了")比检查失败更危险。
async function checkInterference(params: { modelId: string }): Promise<InterferencePair[]> {
  const oc = await getOc();
  const session = getSession(params.modelId);
  const { solids } = session;
  const pairs: InterferencePair[] = [];
  const failed: [number, number][] = [];
  for (let i = 0; i < solids.length; i++) {
    for (let j = i + 1; j < solids.length; j++) {
      const common = new oc.BRepAlgoAPI_Common_3(
        solids[i], solids[j], new oc.Message_ProgressRange_1());
      common.Build(new oc.Message_ProgressRange_1());
      if (!common.IsDone()) {
        failed.push([i, j]);
        continue;
      }
      const gp = new oc.GProp_GProps_1();
      oc.BRepGProp.VolumeProperties_1(common.Shape(), gp, false, false, false);
      const volume = gp.Mass();
      if (volume > 1) pairs.push({ partA: i, partB: j, volume });
    }
  }
  if (failed.length > 0) {
    throw new CaliperError(
      'E_INTERNAL',
      `零件对 ${failed.map(([a, b]) => `${a}×${b}`).join('、')} 的布尔运算失败,干涉结果不完整`,
      '请检查模型几何质量(退化面/非流形),或简化装配后重试',
    );
  }
  return pairs;
}

async function exportStep(params: { modelId: string; outPath: string }): Promise<{ path: string }> {
  const oc = await getOc();
  const session = getSession(params.modelId);
  if (session.summary.kind === 'mesh') {
    throw new CaliperError('E_UNSUPPORTED_FORMAT', 'STL 网格模型不支持仿真', '请提供 STEP 文件');
  }
  const writer = new oc.STEPControl_Writer_1();
  writer.Transfer(session.shape, oc.STEPControl_StepModelType.STEPControl_AsIs, true,
    new oc.Message_ProgressRange_1());
  writer.Write('/export.step');
  const bytes = oc.FS.readFile('/export.step');
  oc.FS.unlink('/export.step');  // 先清虚拟 FS,宿主写盘失败也不留残留
  fs.mkdirSync(path.dirname(params.outPath), { recursive: true });
  fs.writeFileSync(params.outPath, bytes);
  return { path: params.outPath };
}

export function registerOcctOps(handlers: Record<string, (p: any) => Promise<unknown>>) {
  handlers.importModel = importModel;
  handlers.hasSession = hasSession;
  handlers.tessellate = tessellate;
  handlers.measureDistance = measureDistance;
  handlers.massProperties = massProperties;
  handlers.checkInterference = checkInterference;
  handlers.exportStep = exportStep;
}
