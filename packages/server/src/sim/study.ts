import { z } from 'zod';

export const loadSchema = z.object({
  face_ids: z.array(z.number().int().nonnegative()).min(1),
  force: z.array(z.number()).length(3).describe('全局坐标合力 [fx,fy,fz],单位 N'),  // 均分到面节点
});

export const studyDefSchema = z.object({
  model_id: z.string(),
  material: z.string(),
  fixed_face_ids: z.array(z.number().int().nonnegative()).min(1),
  loads: z.array(loadSchema).min(1),
  mesh_size: z.number().positive().optional(),   // mm, 缺省 = bbox 对角线 / 15
});

export type StudyDef = z.infer<typeof studyDefSchema>;

export type StudyStatus = 'queued' | 'meshing' | 'solving' | 'done' | 'failed';

export interface StudyResult {
  maxVonMises: number;          // MPa
  maxDisplacement: number;      // mm
  safetyFactor: number;         // yield / maxVonMises
  material: string;
  yield: number;
  nodeCount: number;
  elementCount: number;
  assumptions: string[];
  resultUrl: string;            // /jobs/{id}/result.json
  overlayUrl: string;           // /jobs/{id}/overlay.json 的绝对 URL
}
