// 特征深化:纯 TS,输入 tessellate 产出的 FaceInfo[](geometry/protocol.ts),不做任何 OCCT 调用。
// 输出回转轴/台阶序列/孔组/倒角/圆角,供出图标注决策(P1b)与 MCP 工具消费。
//
// 关键限制(已知精度缺口,记入报告):occt-ops.ts 的 tessellate 目前只对 'cylinder' 面
// 填充 diameter/axis,'cone' 面只有 surface/area/center/extent。因此:
//   - cone 面拿不到两端半径:完整 360° 锥面的 AABB(extent)只含最大端半径信息,
//     不含斜率方向,从 extent 无法诚实推出 rStart≠rEnd——非倒角锥段在 steps/bores 里
//     rStart===rEnd(同值近似,见 StepSegment 注释);倒角路径例外,借 z 端点邻接的
//     相邻候选反推两端半径(见 buildStepsAndChamfers)。
// 若后续任务(如 Task 8 客户冒烟)证明近似不够用,应在 occt-ops.ts 里比照 cylinder
// 分支给 cone 补 diameter/axis(gp_Cone 的 RefRadius/SemiAngle/Axis)。
//
// torus 面(圆角)半径:occt-ops.ts 已比照 cylinder 给 torus 面填充 minorRadius
// (gp_Torus.MinorRadius(),精确 B-Rep 参数,见该文件 tessellate 注释)——buildFillets
// 优先用它,只有该字段缺失(如上游数据来自更旧的会话缓存)时才回退到 extent 近似
// (见 buildFillets 注释,fillets[].approxRadius 标记回退发生与否)。
//
// 已知限制(未修复,记档):detectRevolution/buildHoleGroups/buildStepsAndChamfers 全部
// 假设回转面是"全周"(360°)面——质心/面心落在轴线所在平面内、到轴的垂距即半径的
// 几何前提均依赖这一点。部分角度(非全周,如半圆柱缺口、扇形回转面)的质心并不在
// 轴上,perpDistToLine 等计算会得到有偏差的半径/共轴判定,当前算法未处理这种输入
// (若后续真实零件出现非全周回转面,需要回来专门处理)。

import type { FaceInfo } from '../geometry/protocol.js';

export interface RevolutionInfo {
  axisDir: [number, number, number];
  axisPoint: [number, number, number];
  coaxialFraction: number;
}

export interface HoleGroup {
  count: number;
  diameter: number;
  boltCircleDiameter: number;
  center: [number, number, number];
  axisDir: [number, number, number];
  // 'M10' 等,由孔径按 GB 粗牙底孔直径表反推;纯几何无法区分"光孔"与"螺纹底孔",
  // 命中表则给出"可能的螺纹规格"(语义上是猜测,非几何事实),无匹配为 null。
  threadSpec: string | null;
  faceIds: number[];
}

export interface StepSegment {
  kind: 'cyl' | 'cone';
  // 注意:kind==='cone' 时 rStart/rEnd 为同值近似(取该面 extent 角点到轴线的最大垂距),
  // 并非精度误差而是结构性缺口——FaceInfo 目前不含锥面参数(RefRadius/SemiAngle),
  // 完整回转锥面的 AABB 无法区分哪端更粗。P1b 消费方应把 cone 段的 r 视为"最大端半径",
  // 精确锥面参数待真件实测后决定是否回补 occt-ops.ts。kind==='cyl' 时两值精确相等。
  rStart: number;
  rEnd: number;
  zStart: number;
  zEnd: number;
  faceId: number;
}

export interface Chamfer {
  faceId: number;
  size: number;
  angleDeg: number;
  atZ: number;
  // 近似标记(照 fillets[].approxRadius 先例):before/after 任一侧邻接候选缺失时,
  // rStart/rEnd/span 至少有一项没能借到邻接边界,只能回退用这张倒角面自身粗糙的
  // tessellate extent(radialExtentApprox 或 rawSpan)——45° 附近 atan2 对小 span
  // 高度敏感,~0.01mm 级的三角化抖动就会被放大成 0.1° 级的角度偏差(见
  // buildStepsAndChamfers 中 before/after 完整时借邻接边界的注释,及该 bug 的真件
  // 真图审计根因排查)。两侧邻接都在(before && after)时角度是精确源,不置位。
  approx?: boolean;
}

export interface FeatureReport {
  revolution: RevolutionInfo | null;
  steps: StepSegment[]; // 沿轴排序的外轮廓台阶序列
  bores: StepSegment[]; // 内孔序列(同 z 区间内半径更小者)
  holeGroups: HoleGroup[];
  chamfers: Chamfer[];
  // torus 面圆角。radius 优先取 FaceInfo.minorRadius(occt-ops.ts 提供的精确 B-Rep
  // 次半径值);该字段缺失时回退到 extent 近似,approxRadius=true 标记这条是回退近似
  // (修复:此前恒用 extent 近似,对 90°象限圆角系统性打五折,见 buildFillets 注释)。
  // atZ = 该面 extent 沿回转轴投影的中点(与 Chamfer.atZ 同款算法,buildFillets 复用
  // axisProjectExtent)——供剖视标注(dim-planner 规则 5)经 sectionPoint(anchor,
  // radius, atZ, zMin) 定位圆心。无回转轴(revolution===null)时 atZ=0(此时 fillets
  // 也无从沿轴定位,标注侧不会用到)。
  fillets: { faceId: number; radius: number; atZ: number; approxRadius?: boolean }[];
}

// ---- GB 粗牙螺纹底孔直径 → 螺纹规格(M3-M64 全表)----
// 表值统一按"底孔直径 ≈ 公称直径 − 螺距"(GB/T 193 粗牙螺距)计算,圆整到一位小数,
// 键即一位小数字符串(如 M8×1.25 → 6.75 → '6.8')。
export const TAP_DRILL_TO_THREAD: Record<string, string> = {
  '2.5': 'M3', // ×0.5
  '3.3': 'M4', // ×0.7
  '4.2': 'M5', // ×0.8
  '5.0': 'M6', // ×1
  '6.0': 'M7', // ×1
  '6.8': 'M8', // ×1.25(6.75 圆整)
  '7.8': 'M9', // ×1.25(7.75 圆整)
  '8.5': 'M10', // ×1.5
  '9.5': 'M11', // ×1.5
  '10.2': 'M12', // ×1.75(10.25 圆整)
  '12.0': 'M14', // ×2
  '14.0': 'M16', // ×2
  '15.5': 'M18', // ×2.5
  '17.5': 'M20', // ×2.5
  '19.5': 'M22', // ×2.5
  '21.0': 'M24', // ×3
  '24.0': 'M27', // ×3
  '26.5': 'M30', // ×3.5
  '29.5': 'M33', // ×3.5
  '32.0': 'M36', // ×4
  '35.0': 'M39', // ×4
  '37.5': 'M42', // ×4.5
  '40.5': 'M45', // ×4.5
  '43.0': 'M48', // ×5
  '47.0': 'M52', // ×5
  '50.5': 'M56', // ×5.5
  '54.5': 'M60', // ×5.5
  '58.0': 'M64', // ×6
};

const THREAD_MATCH_TOL = 0.2; // mm,孔径与表值差 ≤0.2mm 判该规格

function lookupThreadSpec(diameter: number): string | null {
  let best: string | null = null;
  let bestDiff = Infinity;
  for (const [drillStr, spec] of Object.entries(TAP_DRILL_TO_THREAD)) {
    const diff = Math.abs(Number(drillStr) - diameter);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = spec;
    }
  }
  return bestDiff <= THREAD_MATCH_TOL ? best : null;
}

// ---- 向量小工具 ----
type V3 = [number, number, number];

function dot(a: V3, b: V3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function sub(a: V3, b: V3): V3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function cross(a: V3, b: V3): V3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function norm(a: V3): number {
  return Math.hypot(a[0], a[1], a[2]);
}
function normalize(a: V3): V3 {
  const l = norm(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}

// 点到(axisPoint,axisDir)确定的无限直线的垂距
function perpDistToLine(p: V3, axisPoint: V3, axisDir: V3): number {
  const v = sub(p, axisPoint);
  const along = dot(v, axisDir);
  const perp: V3 = [v[0] - along * axisDir[0], v[1] - along * axisDir[1], v[2] - along * axisDir[2]];
  return norm(perp);
}

// 取任意一对与 axisDir 正交的单位基向量(用于孔组角度计算的局部 2D 坐标系)
function perpBasis(axisDir: V3): [V3, V3] {
  const ref: V3 = Math.abs(axisDir[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = normalize(cross(axisDir, ref));
  const v = normalize(cross(axisDir, u));
  return [u, v];
}

function extentCorners(extent: { min: V3; max: V3 }): V3[] {
  const { min: mn, max: mx } = extent;
  const corners: V3[] = [];
  for (const x of [mn[0], mx[0]]) {
    for (const y of [mn[1], mx[1]]) {
      for (const z of [mn[2], mx[2]]) corners.push([x, y, z]);
    }
  }
  return corners;
}

// extent 沿轴方向的投影区间(对 Z 对齐的轴即字面 z 区间;对任意轴方向亦成立)
function axisProjectExtent(extent: { min: V3; max: V3 }, axisPoint: V3, axisDir: V3): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const c of extentCorners(extent)) {
    const proj = dot(sub(c, axisPoint), axisDir);
    if (proj < lo) lo = proj;
    if (proj > hi) hi = proj;
  }
  return [lo, hi];
}

// cone/torus 无 diameter 字段时的半径近似(P1c 修复排查更正,见下方注释):满
// 周向(360°)回转面在垂轴平面内的 AABB 关于轴对称——u/v 两个正交方向的半宽
// 各自都等于真实半径 R(u 方向最宽处是 x=±R,y=0 两点;v 方向最宽处是 x=0,
// y=±R 两点),取 8 角点在 u/v 轴上的投影绝对值最大者即为 R。
// 原实现误用"角点到轴线的欧氏垂距"(u,v 两分量的合成 √(u²+v²)):对角点
// (R,R) 会算出 R×√2——不是这两点真实落在回转面上(圆只在 (±R,0)/(0,±R) 触达
// AABB 边界,不会同时触达两条边成为角点),系统性高估达 41%。P1c 修复排查
// (view-match 回归)实测证实:某全周环面按旧算法算出的 Rmax 恰为其真实相邻
// 圆柱面半径的 √2 倍,新算法与真实半径精确吻合,坐实是本函数的近似公式错误,
// 不是数据问题。
function radialExtentApprox(extent: { min: V3; max: V3 }, axisPoint: V3, axisDir: V3): number {
  const [u, v] = perpBasis(axisDir);
  let maxR = 0;
  for (const c of extentCorners(extent)) {
    const rel = sub(c, axisPoint);
    const pu = Math.abs(dot(rel, u));
    const pv = Math.abs(dot(rel, v));
    if (pu > maxR) maxR = pu;
    if (pv > maxR) maxR = pv;
  }
  return maxR;
}

const AXIS_LINE_TOL = 0.5; // mm,同一轴线上不同圆柱面中心的允许偏差(聚类阈值)
const COAXIAL_TOL = 0.1; // mm,"共轴面"定义:面心到轴线距离 <0.1mm
const HOLE_DIAM_TOL = 0.2; // mm,孔组同径判定
const HOLE_RADIAL_TOL = 0.5; // mm,孔组圆心到轴距离一致判定(分布圆半径)
const ANGLE_TOL_DEG = 2; // 孔组均布角容差
const CHAMFER_MAX_SPAN = 5; // mm,倒角窄锥面轴向跨度上限
const R_EPS = 0.05; // mm,半径判等容差
// 倒角角度合理区间(真件实测校准):真实倒角一般 30°-45°,15°-75°
// 留足余量涵盖非标角度倒角。近 0°(窄锥面几乎与轴平行,实为极缓斜面)与
// 近 90°(窄锥面几乎垂直于轴)都不是倒角——近 90° 这类实为"平肩面"(两段
// 不同半径圆柱面之间、几乎垂直于轴的窄环面,span 极小但两端半径差可以很大,
// 故 atan2(半径差,span) 算出的角逼近 90°,不是设计倒角)。真件实测发现 4 个
// angleDeg≈89.7° 的窄锥面被误判进 chamfers,排查后确认是平肩面(修复
// radialExtentApprox 的 √2 近似高估 bug 后,其中 2 个实测确为真实 45° 倒角、
// 另 2 个仍是平肩面——见 p1c-fix-report.md),污染"简单可标特征"分母
// (P1c 审计发现)。
const CHAMFER_ANGLE_MIN_DEG = 15;
const CHAMFER_ANGLE_MAX_DEG = 75;

// ---- 回转轴检测:圆柱轴向聚类最大簇,簇内再按轴线(而非仅方向)细分,取核心子簇定轴 ----
function detectRevolution(faces: FaceInfo[]): RevolutionInfo | null {
  const cyls = faces.filter(
    (f): f is FaceInfo & { axis: V3; diameter: number } =>
      f.surface === 'cylinder' && f.axis !== undefined && f.diameter !== undefined,
  );
  if (cyls.length === 0) return null;

  // 第一层:按轴向(仅方向,|dot|>0.999 同向或反向归并)聚类
  interface DirCluster { dir: V3; faces: typeof cyls; area: number }
  const dirClusters: DirCluster[] = [];
  for (const f of cyls) {
    const d = normalize(f.axis);
    const match = dirClusters.find((c) => Math.abs(dot(c.dir, d)) > 0.999);
    if (match) {
      match.faces.push(f);
      match.area += f.area;
    } else {
      dirClusters.push({ dir: d, faces: [f], area: f.area });
    }
  }
  dirClusters.sort((a, b) => b.area - a.area);
  const winner = dirClusters[0];
  const axisDir = winner.dir;

  // 第二层:同方向簇内再按实际轴线(面心到候选轴线的垂距)细分——
  // 同向但不同轴线的圆柱(如法兰螺栓孔,轴向与主轴平行但不同轴)不应混入主轴
  interface LineCluster { point: V3; faces: typeof cyls; area: number }
  const lineClusters: LineCluster[] = [];
  for (const f of winner.faces) {
    const match = lineClusters.find((c) => perpDistToLine(f.center, c.point, axisDir) < AXIS_LINE_TOL);
    if (match) {
      match.faces.push(f);
      match.area += f.area;
    } else {
      lineClusters.push({ point: f.center, faces: [f], area: f.area });
    }
  }
  lineClusters.sort((a, b) => b.area - a.area);
  const core = lineClusters[0];

  const axisPoint: V3 = [0, 0, 0];
  for (const f of core.faces) {
    axisPoint[0] += f.center[0];
    axisPoint[1] += f.center[1];
    axisPoint[2] += f.center[2];
  }
  axisPoint[0] /= core.faces.length;
  axisPoint[1] /= core.faces.length;
  axisPoint[2] /= core.faces.length;

  const totalArea = faces.reduce((s, f) => s + f.area, 0);
  const coaxialArea = faces
    .filter((f) => perpDistToLine(f.center, axisPoint, axisDir) < COAXIAL_TOL)
    .reduce((s, f) => s + f.area, 0);

  return {
    axisDir,
    axisPoint,
    coaxialFraction: totalArea > 0 ? coaxialArea / totalArea : 0,
  };
}

// ---- 台阶序列 + 倒角:共轴 cylinder/cone 按 extent 轴向区间排序 ----
function buildStepsAndChamfers(
  faces: FaceInfo[],
  axisPoint: V3,
  axisDir: V3,
): { steps: StepSegment[]; bores: StepSegment[]; chamfers: Chamfer[] } {
  interface Cand { kind: 'cyl' | 'cone'; rStart: number; rEnd: number; zStart: number; zEnd: number; faceId: number }
  const candidates: Cand[] = [];
  for (const f of faces) {
    // extent 缺失(该面无三角化,如退化面)时静默跳过:没有轴向区间就无法参与台阶排序,
    // 宁缺毋错;正常 tessellate 产物中 cylinder/cone 面必有 extent
    if ((f.surface !== 'cylinder' && f.surface !== 'cone') || !f.extent) continue;
    if (perpDistToLine(f.center, axisPoint, axisDir) >= COAXIAL_TOL) continue;
    const [zStart, zEnd] = axisProjectExtent(f.extent, axisPoint, axisDir);
    const r = f.diameter !== undefined ? f.diameter / 2 : radialExtentApprox(f.extent, axisPoint, axisDir);
    candidates.push({ kind: f.surface === 'cone' ? 'cone' : 'cyl', rStart: r, rEnd: r, zStart, zEnd, faceId: f.faceId });
  }
  candidates.sort((a, b) => a.zStart - b.zStart);

  // 倒角:窄锥面(z 跨度 <5mm)且能借相邻候选(z 端点邻接)反推出两端不同半径
  const chamfers: Chamfer[] = [];
  const chamferIds = new Set<number>();
  for (const c of candidates) {
    if (c.kind !== 'cone') continue;
    const rawSpan = c.zEnd - c.zStart;
    if (rawSpan >= CHAMFER_MAX_SPAN) continue;
    const before = candidates.find((o) => o !== c && Math.abs(o.zEnd - c.zStart) < 0.5);
    const after = candidates.find((o) => o !== c && Math.abs(o.zStart - c.zEnd) < 0.5);
    const rStart = before ? before.rEnd : c.rStart;
    const rEnd = after ? after.rStart : c.rEnd;
    if (Math.abs(rEnd - rStart) < R_EPS) continue; // 两端半径相同,不构成倒角(连接两个不同 r 是必要条件)
    // 借相邻候选反推出的两端半径覆盖该候选自身的粗略近似值——radialExtentApprox
    // 对满周向环面的 AABB 角点会系统性高估(方角距比真实半径大达 √2 倍,见该函数
    // 注释),before/after 两个相邻候选的 r 若来自 cylinder 面则是 diameter 精确值,
    // 精度远高于近似。不论下面判不判定为倒角都要写回:判非倒角(近 0°/近 90°,见
    // CHAMFER_ANGLE_MIN_DEG/MAX_DEG)时这段仍会落回 remaining 走 steps/bores 分类
    // (P1c 修复中发现:不写回会让这类窄伪影面带着虚高的近似半径污染 Rmax/isBore
    // 等下游计算,见 p1c-fix-report.md 的 view-match 回归排查)。
    c.rStart = rStart;
    c.rEnd = rEnd;
    // span 同样借邻接边界(after.zStart − before.zEnd)反推,不用该倒角面自身的
    // zEnd−zStart——道理与上面 rStart/rEnd 借邻接同源:c.zStart/c.zEnd 来自这张
    // 窄锥面自己的 tessellate extent,45° 附近的三角化本身就带 ~0.01-0.02mm 级
    // 抖动,而 atan2(半径差, span) 对小 span 高度敏感,0.017mm 的噪声就能把
    // angleDeg 从 45.00° 抖到 45.11°(真件图纸审计排查坐实,自洽对本应零漂移却
    // 冒出 0.11° 的假 drifted)。before.zEnd/after.zStart 取的是相邻大面(通常是
    // cylinder,zEnd/zStart 精确到边界本身)的值,用它们的差作 span 与用 rStart/
    // rEnd 借邻接同一逻辑:邻接大面的边界比这张窄面自身的三角化 extent 更可信。
    // 只有 before/after 缺一(该倒角在序列端点,无邻接可借)时才回退用这张面
    // 自身的 rawSpan——此时没有更可信的来源,只能接受原近似。
    const span = before && after ? after.zStart - before.zEnd : rawSpan;
    const angleDeg = (Math.atan2(Math.abs(rEnd - rStart), span) * 180) / Math.PI;
    // 角度过滤(见 CHAMFER_ANGLE_MIN_DEG/MAX_DEG 注释):近 0°/近 90° 的窄锥面
    // 不是倒角,不进 chamfers——落回 remaining,按 cone 段走 steps/bores 分类
    // (随后在 enumerateSimpleFeatures 里因 cone 段真值缺口被排除,不污染分母)。
    if (angleDeg < CHAMFER_ANGLE_MIN_DEG || angleDeg > CHAMFER_ANGLE_MAX_DEG) continue;
    // approx 标记(方案甲,照 fillets[].approxRadius 先例):before/after 任一侧
    // 缺失时 rStart/rEnd/span 至少一项回退到本面自身粗糙 extent,angleDeg 精度
    // 低于两侧邻接齐全的情形——见 Chamfer.approx 字段注释。
    const approx = !before || !after;
    chamfers.push({
      faceId: c.faceId, size: Math.hypot(rEnd - rStart, span), angleDeg, atZ: (c.zStart + c.zEnd) / 2,
      ...(approx ? { approx: true } : {}),
    });
    chamferIds.add(c.faceId);
  }

  // 内外分列 [边研边改]:同 z 区间内 r 更小者判 bore(启发式,以 flanged-shaft 校准;
  // 真实零件若出现反例,需回来调整——目前无反例数据)
  const remaining = candidates.filter((c) => !chamferIds.has(c.faceId));
  const steps: StepSegment[] = [];
  const bores: StepSegment[] = [];
  for (const c of remaining) {
    const isBore = remaining.some(
      (o) =>
        o !== c &&
        Math.min(c.zEnd, o.zEnd) - Math.max(c.zStart, o.zStart) > 0.01 &&
        o.rStart > c.rStart + R_EPS,
    );
    const seg: StepSegment = { kind: c.kind, rStart: c.rStart, rEnd: c.rEnd, zStart: c.zStart, zEnd: c.zEnd, faceId: c.faceId };
    (isBore ? bores : steps).push(seg);
  }
  return { steps, bores, chamfers };
}

// ---- 孔组:非共轴同径圆柱聚类 + 圆心到轴距一致 + 角度均布校验 ----
function buildHoleGroups(faces: FaceInfo[], axisPoint: V3, axisDir: V3): HoleGroup[] {
  const holeCandidates = faces.filter(
    (f): f is FaceInfo & { axis: V3; diameter: number } =>
      f.surface === 'cylinder' &&
      f.axis !== undefined &&
      f.diameter !== undefined &&
      perpDistToLine(f.center, axisPoint, axisDir) >= COAXIAL_TOL,
  );

  interface Group { diameter: number; radialDist: number; faces: typeof holeCandidates }
  const groups: Group[] = [];
  for (const f of holeCandidates) {
    const radialDist = perpDistToLine(f.center, axisPoint, axisDir);
    const match = groups.find(
      (g) => Math.abs(g.diameter - f.diameter) < HOLE_DIAM_TOL && Math.abs(g.radialDist - radialDist) < HOLE_RADIAL_TOL,
    );
    if (match) match.faces.push(f);
    else groups.push({ diameter: f.diameter, radialDist, faces: [f] });
  }

  const [u, v] = perpBasis(axisDir);
  const result: HoleGroup[] = [];
  for (const g of groups) {
    const n = g.faces.length;
    if (n < 2) continue; // 单孔不构成"均布孔组"

    const angles = g.faces
      .map((f) => {
        const rel = sub(f.center, axisPoint);
        const along = dot(rel, axisDir);
        const perp: V3 = [rel[0] - along * axisDir[0], rel[1] - along * axisDir[1], rel[2] - along * axisDir[2]];
        return Math.atan2(dot(perp, v), dot(perp, u));
      })
      .sort((a, b) => a - b);
    const expectedStep = (2 * Math.PI) / n;
    const tolRad = (ANGLE_TOL_DEG * Math.PI) / 180;
    let uniform = true;
    for (let i = 0; i < n; i++) {
      const diff = i + 1 < n ? angles[i + 1] - angles[i] : angles[0] + 2 * Math.PI - angles[i];
      if (Math.abs(diff - expectedStep) > tolRad) uniform = false;
    }
    if (!uniform) continue; // 非均布不上报孔组 [边研边改]

    const avgDiameter = g.faces.reduce((s, f) => s + f.diameter, 0) / n;
    // 分布圆直径取组内各孔到轴垂距的均值 ×2(聚类键 g.radialDist 只是首孔的值,
    // 组员在 ±0.5mm 容差内半径略异时不能代表整组)
    const avgRadialDist =
      g.faces.reduce((s, f) => s + perpDistToLine(f.center, axisPoint, axisDir), 0) / n;
    const centerAvg: V3 = [0, 0, 0];
    const axisAvg: V3 = [0, 0, 0];
    for (const f of g.faces) {
      centerAvg[0] += f.center[0];
      centerAvg[1] += f.center[1];
      centerAvg[2] += f.center[2];
      axisAvg[0] += f.axis[0];
      axisAvg[1] += f.axis[1];
      axisAvg[2] += f.axis[2];
    }
    centerAvg[0] /= n;
    centerAvg[1] /= n;
    centerAvg[2] /= n;

    result.push({
      count: n,
      diameter: avgDiameter,
      boltCircleDiameter: avgRadialDist * 2,
      center: centerAvg,
      axisDir: normalize(axisAvg),
      threadSpec: lookupThreadSpec(avgDiameter),
      faceIds: g.faces.map((f) => f.faceId),
    });
  }
  return result;
}

// ---- 圆角:torus 面,半径优先取精确 B-Rep 值,extent 近似仅作回退 ----
// P0 修复(普适性测试揪出,gen-fillet-radii 复现):此前恒用 extent 三向跨度最小值
// /2 近似半径——该公式假设满周环面(子午向扫 360°,z 向跨度=2r,取半得 r);但真实
// 90° 棱边圆角是象限环面(子午向只扫 90°),z 向跨度=r(不是 2r),再 /2 就把真值
// 腰斩成一半(design r=3/13/11 被算成 1.5/6.5/5.5,三点误差比例一致印证系统性 bug,
// 非噪声)。从 extent 本身无法可靠区分满周/象限环面,不该用统一公式猜——
// 真正的修法是拿精确值:occt-ops.ts 已比照 cylinder 给 torus 面填充 minorRadius
// (gp_Torus.MinorRadius(),B-Rep 几何参数,不受子午向扫角影响,精确等于设计圆角半径),
// buildFillets 现优先用它。只有 minorRadius 缺失(如上游数据来自未过本次修复的旧
// 会话/未来某种退化路径)才回退到 extent 近似——回退分支的公式也一并修正
// (象限环面 z 跨度=r,不再 /2;仍不保证满周环面场景,故用 approxRadius=true 标记
// 这条是近似值,供 feature-audit.ts 的"简单可标特征集"分母排除,不静默计入
// correctness——与 cone 段真值缺口排除同一套处理口径,不再区别对待)。
// atZ 用 axisProjectExtent(与 buildStepsAndChamfers 的倒角 atZ 同款):extent 沿轴
// 投影区间的中点。无回转轴时(axisPoint/axisDir 缺省)退化为 atZ=0——此时无从
// 沿轴定位,标注侧(dim-planner 规则 5)也不会消费(它要 SectionAnchor,而 anchor
// 的存在本身就蕴含有回转轴)。
function buildFillets(
  faces: FaceInfo[],
  axisPoint: V3 | null,
  axisDir: V3 | null,
): { faceId: number; radius: number; atZ: number; approxRadius?: boolean }[] {
  return faces
    .filter((f) => f.surface === 'torus' && f.extent)
    .map((f) => {
      const e = f.extent!;
      const atZ =
        axisPoint && axisDir ? (() => {
          const [lo, hi] = axisProjectExtent(e, axisPoint, axisDir);
          return (lo + hi) / 2;
        })() : 0;
      if (f.minorRadius !== undefined) {
        return { faceId: f.faceId, radius: f.minorRadius, atZ };
      }
      // 回退:extent 近似,假设象限环面(z 跨度=r,不再误当满周环面 /2)。
      const spans = [e.max[0] - e.min[0], e.max[1] - e.min[1], e.max[2] - e.min[2]];
      return { faceId: f.faceId, radius: Math.min(...spans), atZ, approxRadius: true };
    });
}

export function analyzeFeatures(faces: FaceInfo[]): FeatureReport {
  const revolution = detectRevolution(faces);
  if (!revolution) {
    const fillets = buildFillets(faces, null, null);
    return { revolution: null, steps: [], bores: [], holeGroups: [], chamfers: [], fillets };
  }
  const { axisPoint, axisDir } = revolution;
  const fillets = buildFillets(faces, axisPoint, axisDir);
  const { steps, bores, chamfers } = buildStepsAndChamfers(faces, axisPoint, axisDir);
  const holeGroups = buildHoleGroups(faces, axisPoint, axisDir);
  return { revolution, steps, bores, holeGroups, chamfers, fillets };
}
