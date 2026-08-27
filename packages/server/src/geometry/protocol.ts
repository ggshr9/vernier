export interface PartInfo { name: string; solids: number }
export interface ModelSummary {
  modelId: string;
  kind: 'brep' | 'mesh';
  fileName: string;
  units: 'mm';
  unitsAssumed: boolean;
  parts: PartInfo[];
  bbox: { min: [number, number, number]; max: [number, number, number] };
  warnings: string[];
}
export interface FaceInfo {
  faceId: number;
  partIndex: number;
  surface: 'plane' | 'cylinder' | 'cone' | 'sphere' | 'torus' | 'other';
  area: number;
  center: [number, number, number];
  diameter?: number;
  axis?: [number, number, number];
  // torus 面的次半径(管道半径,gp_Torus.MinorRadius())精确值——圆角(fillet)的真实
  // 设计半径就是这个数,直接来自 B-Rep 几何参数,不是三角化顶点近似。只在
  // surface==='torus' 时填充(见 occt-ops.ts tessellate)。
  minorRadius?: number;
  // tessellation 顶点包围盒,非精确 B-Rep 包围盒——受 tessellate 偏差参数影响,仅供出图特征分析等近似用途
  extent?: { min: [number, number, number]; max: [number, number, number] };
}
export interface TessellateResult { faces: FaceInfo[]; triangles: number }
export interface MassProps {
  volume: number; centroid: [number, number, number];
  mass?: number; warnings: string[];
}
export interface InterferencePair { partA: number; partB: number; volume: number }

export interface ImportModelParams {
  filePath: string;
  maxBytes: number;
  modelId?: string;
  maxSessions?: number;
}
export interface HasSessionParams { modelId: string }

export interface RpcRequest { id: number; method: string; params?: unknown }
export interface RpcOk { id: number; ok: true; result: unknown }
export interface RpcErr {
  id: number; ok: false;
  error: { code: string; message: string; suggestion: string };
}
export type RpcResponse = RpcOk | RpcErr;

export type HlrEdgeClass = 'visible' | 'hidden' | 'outline';
export type HlrEdge =
  // a0/a1 为视图系绝对角(弧度,由端点反求,与圆自身局部帧无关);ccw=视觉逆时针;整圆 a0=0,a1=2π
  | { kind: 'circle'; cls: HlrEdgeClass; c: [number, number]; r: number;
      a0: number; a1: number; ccw: boolean }
  | { kind: 'polyline'; cls: HlrEdgeClass; pts: number[] };  // 扁平 [x0,y0,x1,y1,...]
export interface HlrSectionDef {
  origin: [number, number, number];
  normal: [number, number, number];
}
export interface HlrViewDef {
  id: string;
  dir: [number, number, number];  // 视线方向(观察者→模型)
  up: [number, number, number];   // 图面"上"
  section?: HlrSectionDef;        // 有则全剖(Task 3 实现)
}
export interface HlrTimings {
  cutMs: number; meshMs: number; hlrMs: number; hideMs: number; extractMs: number; totalMs: number;
}
export interface HlrViewResult {
  id: string;
  edges: HlrEdge[];
  sectionLoops: number[][];  // 剖面区域闭合轮廓(扁平 xy,首尾点相同);无剖切或剖切降级时为 []
  warnings: string[];
  timings: HlrTimings;
}
export interface HlrProjectParams {
  modelId: string;
  algo: 'exact' | 'poly';
  views: HlrViewDef[];
}
export interface HlrProjectResult { views: HlrViewResult[] }
