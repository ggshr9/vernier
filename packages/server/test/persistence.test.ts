import { describe, it, expect } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { writeModelMeta, restoreModelRegistry, fingerprintOf, cleanupModelsDir } from '../src/persistence.js';
import { ModelRegistry } from '../src/registry.js';

const fakeMeta = (id: string, dir: string) => ({
  modelId: id, sourcePath: '/tmp/x.step',
  sourceFingerprint: { size: 1, mtimeMs: 2 },
  summary: { modelId: id, kind: 'brep', fileName: 'x.step', units: 'mm', unitsAssumed: false,
    parts: [{ name: 'Part 1', solids: 1 }], bbox: { min: [0,0,0], max: [1,1,1] }, warnings: [] },
  faces: [{ faceId: 0, partIndex: 0, surface: 'plane', area: 1, center: [0,0,0] }],
} as any);

describe('persistence', () => {
  it('写 meta → 恢复 registry(glbPath 指向同目录 mesh.glb)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-'));
    writeModelMeta(dir, fakeMeta('m1', dir));
    const reg = new ModelRegistry();
    expect(restoreModelRegistry(dir, reg)).toBe(1);
    const rec = reg.get('m1')!;
    expect(rec.summary.fileName).toBe('x.step');
    expect(rec.glbPath).toBe(path.join(dir, 'models', 'm1', 'mesh.glb'));
  });
  it('坏 meta 跳过不炸', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-'));
    fs.mkdirSync(path.join(dir, 'models', 'bad'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'bad', 'meta.json'), '{oops');
    expect(restoreModelRegistry(dir, new ModelRegistry())).toBe(0);
  });
  it('cleanupModelsDir 超限按 mtime 删最旧', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-'));
    for (const [i, id] of ['a','b','c'].entries()) {
      writeModelMeta(dir, fakeMeta(id, dir));
      fs.utimesSync(path.join(dir, 'models', id, 'meta.json'), new Date(1000 + i), new Date(1000 + i));
    }
    const removed = cleanupModelsDir(dir, 2);
    expect(removed).toEqual(['a']);
    expect(fs.existsSync(path.join(dir, 'models', 'a'))).toBe(false);
  });
  it('fingerprintOf 不存在文件 → E_MODEL_STALE', () => {
    expect(() => fingerprintOf('/nope/x.step')).toThrowError(
      expect.objectContaining({ code: 'E_MODEL_STALE' }));
  });
});
