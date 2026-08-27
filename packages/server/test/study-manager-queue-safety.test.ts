import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 本文件只关心"作业在 queue 中时被 remove()"这条崩溃路径,不需要真实求解器结果。
// 把 locateSolver 桩成必定同步抛出的假失败,让 execute() 快速、确定性地失败——
// 不依赖本机是否装了 gmsh/ccx,也不必真的跑完一次网格划分+求解。
vi.mock('../src/sim/solver-locator.js', () => ({
  locateSolver: () => { throw new Error('E_SOLVER_MISSING(测试桩,故意快速失败,与真实求解器无关)'); },
  solversAvailable: () => false,
}));

import { GeometryClient } from '../src/geometry/client.js';
import { ModelRegistry } from '../src/registry.js';
import { loadConfig } from '../src/config.js';
import { StudyManager } from '../src/sim/study-manager.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

describe('StudyManager 队列移除守卫(P0 终审)', () => {
  it('A 运行中 remove(B)(B 先入队再被移除)→ pump 不崩, A 正常终结, B 已消失, 后续作业仍可正常处理', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-sm-queue-'));
    const config = loadConfig({ dataDir });
    const geo = new GeometryClient();
    const registry = new ModelRegistry();
    const mgr = new StudyManager({ geo, registry, config });

    const fakeMeta = (s: any, faces: any[]) =>
      ({ modelId: s.modelId, sourcePath: '', sourceFingerprint: { size: 0, mtimeMs: 0 }, summary: s, faces } as any);
    async function importBox() {
      const s = await geo.importModel(fx('box-10x20x30.step'), 50e6);
      const glb = path.join(config.dataDir, 'models', s.modelId, 'mesh.glb');
      const t = await geo.tessellate(s.modelId, glb);
      registry.set(s.modelId, { summary: s, faces: t.faces, glbPath: glb, meta: fakeMeta(s, t.faces) });
      return { s, t };
    }
    function makeStudy(s: any, t: any) {
      return mgr.create({
        model_id: s.modelId, material: 'Q235',
        fixed_face_ids: [t.faces[0].faceId],
        loads: [{ face_ids: [t.faces[1].faceId], force: [0, 0, -10] }],
      });
    }
    async function waitTerminal(id: string) {
      let cur = mgr.get(id);
      for (let i = 0; i < 100 && cur.status !== 'done' && cur.status !== 'failed'; i++) {
        await new Promise((r) => setTimeout(r, 50));
        cur = mgr.get(id);
      }
      return cur;
    }

    const boxA = await importBox();
    const a = makeStudy(boxA.s, boxA.t);
    const boxB = await importBox();
    const b = makeStudy(boxB.s, boxB.t);

    // 关键时序,三行之间不能有任何 await:
    // run(A) 内部同步把 A 从 queue.shift() 出去, pump 随即挂起在 execute() 的第一个真异步/
    // 微任务边界上(locateSolver 桩虽同步抛错, 但 pump 的 await 仍至少要等一个微任务才能捕获);
    // 此时 queue 已空、A 正在"跑"。run(B) 只是把 B 入队(pump 已在跑, 不会重入);
    // remove(B) 把 B 同时从 studies 与 queue 中清掉——验证的正是"B 先入队再被移除"这条路径。
    mgr.run(a.id);
    mgr.run(b.id);
    mgr.remove(b.id);

    const curA = await waitTerminal(a.id);
    expect(curA.status).toBe('failed'); // 桩掉的 locateSolver 必然快速失败
    expect(curA.error!.code).toBe('E_SOLVE_FAILED');
    expect(curA.error!.message).toContain('E_SOLVER_MISSING');
    expect(() => mgr.get(b.id)).toThrowError(expect.objectContaining({ code: 'E_STUDY_NOT_FOUND' }));

    // pump 未因 B 被移除而崩溃或卡死:后续新作业仍能正常入队并跑完(即便同样快速失败)
    const boxC = await importBox();
    const c = makeStudy(boxC.s, boxC.t);
    mgr.run(c.id);
    const curC = await waitTerminal(c.id);
    expect(curC.status).toBe('failed');
    expect(curC.error!.code).toBe('E_SOLVE_FAILED');

    await geo.close();
  });
});
