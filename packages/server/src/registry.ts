import type { ModelSummary, FaceInfo } from './geometry/protocol.js';
import type { ModelMeta } from './persistence.js';

export interface ModelRecord { summary: ModelSummary; faces: FaceInfo[]; glbPath: string; meta: ModelMeta }

export class ModelRegistry {
  private records = new Map<string, ModelRecord>();
  set(id: string, r: ModelRecord) { this.records.set(id, r); }
  get(id: string) { return this.records.get(id); }
  delete(id: string): void { this.records.delete(id); }
  clear() { this.records.clear(); }
}
