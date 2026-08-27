import { describe, it, expect, afterAll } from 'vitest';
import { createRuntime } from '../src/runtime.js';
import { loadConfig } from '../src/config.js';
import type { ModelRecord } from '../src/registry.js';
import type { ModelMeta } from '../src/persistence.js';

describe('runtime 组合根', () => {
  const { app, geo, registry } = createRuntime(loadConfig(), () => {});
  afterAll(async () => { await app.close(); await geo.close(); });

  it('worker 崩溃 → 注册表清空(spec §7)', async () => {
    const summary = {
      modelId: 'm-fake', kind: 'brep' as const, fileName: 'fake.step',
      units: 'mm' as const, unitsAssumed: false,
      parts: [{ name: 'fake', solids: 1 }],
      bbox: { min: [0, 0, 0] as [number, number, number], max: [1, 1, 1] as [number, number, number] },
      warnings: [],
    };
    const meta: ModelMeta = {
      modelId: 'm-fake', sourcePath: '', sourceFingerprint: { size: 0, mtimeMs: 0 },
      summary, faces: [],
    };
    const rec: ModelRecord = {
      summary,
      faces: [],
      glbPath: '/nonexistent/fake.glb',
      meta,
    };
    registry.set('m-fake', rec);
    expect(registry.get('m-fake')).toBe(rec);

    await expect(geo.crashForTest()).rejects.toMatchObject({ code: 'E_SESSION_LOST' });
    expect(registry.get('m-fake')).toBeUndefined();
  });
});
