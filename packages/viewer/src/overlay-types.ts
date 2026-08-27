// 与 packages/server/src/sim/overlay.ts 保持一致(viewer 不 import server 运行时代码,类型手动复制)

export interface OverlayField { values: number[]; min: number; max: number; unit: string }
export interface OverlayJson {
  vertexCount: number;
  fields: { vonMises: OverlayField; displacement: OverlayField };
  displacementVectors: number[];
  parts: { start: number; count: number }[];
}
