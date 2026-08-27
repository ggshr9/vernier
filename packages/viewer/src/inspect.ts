// 本地镜像 caliper server `GET /models/:id/features` 路由 JSON 的结构子集。
// viewer 不 import @caliper/server ——两包独立,结构在此手工保持同步。

export interface InspectFace {
  faceId: number;
  surface: string;
  area: number;
  center: [number, number, number];
  diameter?: number;
  minorRadius?: number;
}

export interface InspectHoleGroup {
  count: number;
  diameter: number;
  boltCircleDiameter: number;
  threadSpec: string | null;
  faceIds: number[];
}

export interface InspectStep {
  kind: 'cyl' | 'cone';
  rStart: number;
  faceId: number;
}

export interface InspectChamfer {
  faceId: number;
  size: number;
  angleDeg: number;
}

export interface InspectFillet {
  faceId: number;
  radius: number;
}

export interface InspectFeatures {
  revolution: { axisDir: [number, number, number]; coaxialFraction: number } | null;
  steps: InspectStep[];
  bores: InspectStep[];
  holeGroups: InspectHoleGroup[];
  chamfers: InspectChamfer[];
  fillets: InspectFillet[];
}

export interface InspectData {
  faces: InspectFace[];
  features: InspectFeatures;
}

export interface FaceFeature {
  kind: 'diameter' | 'holeGroup' | 'chamfer' | 'fillet' | 'cone';
  label: string;
  faceIds: number[];
}

export interface OverviewItem {
  group: '台阶' | '内孔' | '孔组' | '倒角' | '圆角';
  label: string;
  faceIds: number[];
}

export interface FaceDetail {
  faceId: number;
  surface: string;
  diameter?: number;
  area: number;
  feature: FaceFeature | null;
}

/** 与 dim-planner formatValue 同款:整数不带小数,否则 1 位小数。导出供 Inspector 详情区复用,
 * 保证 chip(概览)与详情区数值格式一致,不再各自内联 toFixed/直接渲染原始 float。 */
export function round(v: number): string {
  const rounded = Math.round(v * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

// ==================== 共享 label helper(index 与 overview 唯一文案来源) ====================
// index 与 overview 都只从这里取文字,避免两处内联模板改一处漏另一处导致概览 chip 与详情对不上。

/** 圆柱直径主体文字(不含后缀),供台阶/内孔复用。 */
function diameterText(rStart: number): string {
  return `Ø${round(2 * rStart)}`;
}

function stepLabel(step: InspectStep): FaceFeature {
  if (step.kind === 'cone') {
    return { kind: 'cone', label: '锥面', faceIds: [step.faceId] };
  }
  return { kind: 'diameter', label: `${diameterText(step.rStart)} 台阶`, faceIds: [step.faceId] };
}

function holeGroupLabel(g: InspectHoleGroup): string {
  const spec = g.threadSpec ?? `Ø${round(g.diameter)}`;
  return `${g.count}×${spec} @BCD${round(g.boltCircleDiameter)}`;
}

function chamferLabel(c: InspectChamfer): string {
  return `${round(c.size)}×${round(c.angleDeg)}°`;
}

function filletLabel(f: InspectFillet): string {
  return `R${round(f.radius)}`;
}

/** faceId → 它归属的检测特征(建一次)。 */
export function buildFaceFeatureIndex(features: InspectFeatures): Map<number, FaceFeature> {
  const index = new Map<number, FaceFeature>();
  for (const step of [...features.steps, ...features.bores]) {
    index.set(step.faceId, stepLabel(step));
  }
  for (const group of features.holeGroups) {
    const feature: FaceFeature = { kind: 'holeGroup', label: holeGroupLabel(group), faceIds: [...group.faceIds] };
    for (const faceId of group.faceIds) {
      index.set(faceId, feature);
    }
  }
  for (const chamfer of features.chamfers) {
    index.set(chamfer.faceId, { kind: 'chamfer', label: chamferLabel(chamfer), faceIds: [chamfer.faceId] });
  }
  for (const fillet of features.fillets) {
    index.set(fillet.faceId, { kind: 'fillet', label: filletLabel(fillet), faceIds: [fillet.faceId] });
  }
  return index;
}

/** 概览"分组行":用于渲染 chip 列表。每项 = 一个特征,点它高亮 faceIds。 */
export function buildOverview(features: InspectFeatures): OverviewItem[] {
  const items: OverviewItem[] = [];
  for (const step of features.steps) {
    if (step.kind !== 'cyl') continue;
    // 台阶概览与详情共用 stepLabel,锁死文案一致
    items.push({ group: '台阶', label: stepLabel(step).label, faceIds: [step.faceId] });
  }
  for (const bore of features.bores) {
    if (bore.kind !== 'cyl') continue;
    // 内孔在概览里用"内孔"后缀区分(详情沿用 stepLabel 的"台阶",故意不同措辞),
    // 但直径主体文字仍复用 diameterText,不内联模板
    items.push({ group: '内孔', label: `${diameterText(bore.rStart)} 内孔`, faceIds: [bore.faceId] });
  }
  for (const group of features.holeGroups) {
    items.push({ group: '孔组', label: holeGroupLabel(group), faceIds: [...group.faceIds] });
  }
  for (const chamfer of features.chamfers) {
    items.push({ group: '倒角', label: chamferLabel(chamfer), faceIds: [chamfer.faceId] });
  }
  for (const fillet of features.fillets) {
    items.push({ group: '圆角', label: filletLabel(fillet), faceIds: [fillet.faceId] });
  }
  return items;
}

/** 点选一个 faceId 时的详情:原始面信息 + 归属特征(可能无)。faces 里无此 id → null。 */
export function faceDetail(faceId: number, faces: InspectFace[], index: Map<number, FaceFeature>): FaceDetail | null {
  const face = faces.find((f) => f.faceId === faceId);
  if (!face) return null;
  return {
    faceId: face.faceId,
    surface: face.surface,
    diameter: face.diameter,
    area: face.area,
    feature: index.get(faceId) ?? null,
  };
}

/** meshUrl(.../mesh.glb[?query][#fragment]) → features 路由 URL(.../features[?query][#fragment])。
 * 用 URL 解析出 pathname, 只替换路径尾部, 保留原 query/fragment(features 端点可能也要用它, 如缓存串)。
 * path 不以 /mesh.glb 结尾 / 空串 / URL 畸形(相对路径等解析失败)→ null。 */
export function deriveFeaturesUrl(meshUrl: string): string | null {
  if (!meshUrl) return null;
  let url: URL;
  try {
    url = new URL(meshUrl);
  } catch {
    return null;
  }
  if (!url.pathname.endsWith('/mesh.glb')) return null;
  url.pathname = url.pathname.slice(0, -'/mesh.glb'.length) + '/features';
  return url.toString();
}
