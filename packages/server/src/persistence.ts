import fs from 'node:fs';
import path from 'node:path';
import { CaliperError } from './errors.js';
import type { ModelSummary, FaceInfo } from './geometry/protocol.js';
import type { ModelRegistry } from './registry.js';
import type { GeometryClient } from './geometry/client.js';
import type { CaliperConfig } from './config.js';

export interface ModelMeta {
  modelId: string;
  sourcePath: string;
  sourceFingerprint: { size: number; mtimeMs: number };
  summary: ModelSummary;
  faces: FaceInfo[];
  owner?: string;
}

/** 源文件指纹(size+mtimeMs);文件不存在时抛 E_MODEL_STALE。 */
export function fingerprintOf(filePath: string): { size: number; mtimeMs: number } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new CaliperError(
      'E_MODEL_STALE',
      `源文件不存在或已被移动:${filePath}`,
      '源文件已变更或丢失,请重新 import_model',
    );
  }
  return { size: stat.size, mtimeMs: stat.mtimeMs };
}

function modelDir(dataDir: string, modelId: string): string {
  return path.join(dataDir, 'models', modelId);
}

/** 写入 models/{id}/meta.json(目录不存在则创建)。 */
export function writeModelMeta(dataDir: string, meta: ModelMeta): void {
  const dir = modelDir(dataDir, meta.modelId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
}

/** 扫描 models/ 下全部 meta.json 恢复到 registry;返回成功恢复条数,坏 meta 跳过+warn。 */
export function restoreModelRegistry(dataDir: string, registry: ModelRegistry): number {
  const modelsDir = path.join(dataDir, 'models');
  if (!fs.existsSync(modelsDir)) return 0;
  let count = 0;
  for (const id of fs.readdirSync(modelsDir)) {
    const metaPath = path.join(modelsDir, id, 'meta.json');
    try {
      const raw = fs.readFileSync(metaPath, 'utf8');
      const meta = JSON.parse(raw) as ModelMeta;
      const glbPath = path.join(modelsDir, id, 'mesh.glb');
      registry.set(meta.modelId, { summary: meta.summary, faces: meta.faces, glbPath, meta });
      count++;
    } catch (e) {
      console.warn(`[caliper] 跳过损坏的模型元数据(${id}):`, e instanceof Error ? e.message : e);
    }
  }
  return count;
}

/** 按 markerFile 的 mtime 升序列出子目录 id(读不到 markerFile 的目录忽略)。 */
function idsByMtimeAsc(dir: string, markerFile: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs
    .readdirSync(dir)
    .map((id) => {
      try {
        return { id, mtime: fs.statSync(path.join(dir, id, markerFile)).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((x): x is { id: string; mtime: number } => x !== null);
  entries.sort((a, b) => a.mtime - b.mtime);
  return entries.map((e) => e.id);
}

function cleanupByMtime(dir: string, markerFile: string, max: number): string[] {
  const sorted = idsByMtimeAsc(dir, markerFile);
  const excess = sorted.length - max;
  const removed: string[] = [];
  for (let i = 0; i < excess; i++) {
    fs.rmSync(path.join(dir, sorted[i]), { recursive: true, force: true });
    removed.push(sorted[i]);
  }
  return removed;
}

/** models/ 超过 max 个时按 meta.json mtime LRU 删除最旧整目录,返回被删的 modelId。 */
export function cleanupModelsDir(dataDir: string, max: number): string[] {
  return cleanupByMtime(path.join(dataDir, 'models'), 'meta.json', max);
}

/** jobs/ 超过 max 个时按 status.json mtime LRU 删除最旧整目录,返回被删的 jobId。 */
export function cleanupJobsDir(dataDir: string, max: number): string[] {
  return cleanupByMtime(path.join(dataDir, 'jobs'), 'status.json', max);
}

// 并发去重:同一 modelId 若已有懒恢复在途,后来者直接 await 同一 promise,
// 避免并发请求各自 hasSession()=false 后都重放导入(worker 端同 id 重放本身是覆盖式
// 幂等操作,但重复重放浪费且会让并发的 measure/mass_properties 等操作互相打断)。
const inflight = new Map<string, Promise<void>>();

/**
 * 懒恢复:确保 worker 内有 modelId 对应的 B-Rep 会话。
 * - registry 无记录 → E_MODEL_NOT_FOUND(可能因内核重启丢失)
 * - worker 已有会话(未重启/未被逐出)→ no-op
 * - 否则按记录的源文件指纹重放导入;指纹不符或源文件缺失 → E_MODEL_STALE
 * - 同一 modelId 并发调用去重:共享同一个 in-flight promise
 */
export async function ensureModelSession(
  geo: GeometryClient,
  registry: ModelRegistry,
  config: CaliperConfig,
  modelId: string,
): Promise<void> {
  const rec = registry.get(modelId);
  if (!rec) {
    throw new CaliperError(
      'E_MODEL_NOT_FOUND',
      `模型 ${modelId} 不存在(可能因内核重启丢失)`,
      '请重新 import_model',
    );
  }
  const existing = inflight.get(modelId);
  if (existing) return existing;
  const task = (async () => {
    if (await geo.hasSession(modelId)) return;
    const current = fingerprintOf(rec.meta.sourcePath);
    const recorded = rec.meta.sourceFingerprint;
    if (current.size !== recorded.size || current.mtimeMs !== recorded.mtimeMs) {
      throw new CaliperError(
        'E_MODEL_STALE',
        '源文件已变更或缺失,无法恢复会话',
        '请重新 import_model',
      );
    }
    await geo.importModel(rec.meta.sourcePath, config.maxImportBytes, modelId, config.maxSessions);
  })();
  inflight.set(modelId, task);
  try {
    await task;
  } finally {
    inflight.delete(modelId);
  }
}
