import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { GeometryClient } from '../src/geometry/client.js';
import { ModelRegistry } from '../src/registry.js';
import { loadConfig, type CaliperConfig } from '../src/config.js';
import {
  ensureModelSession, restoreModelRegistry, fingerprintOf, writeModelMeta, type ModelMeta,
} from '../src/persistence.js';
import { StudyManager, type StudyRecord } from '../src/sim/study-manager.js';
import { buildApp } from '../src/app.js';
import { createRuntime } from '../src/runtime.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-session-restore-'));
const tmp = (f: string) => path.join(tmpDir, f);

/** 复刻 tools.ts import_model handler 的动作:导入 → tessellate → 写 meta → 入 registry。 */
async function importViaTools(
  geo: GeometryClient, registry: ModelRegistry, config: CaliperConfig, filePath: string,
): Promise<string> {
  const summary = await geo.importModel(filePath, config.maxImportBytes, undefined, config.maxSessions);
  const glbPath = path.join(config.dataDir, 'models', summary.modelId, 'mesh.glb');
  const tess = await geo.tessellate(summary.modelId, glbPath);
  const meta: ModelMeta = {
    modelId: summary.modelId,
    sourcePath: filePath,
    sourceFingerprint: fingerprintOf(filePath),
    summary,
    faces: tess.faces,
  };
  writeModelMeta(config.dataDir, meta);
  registry.set(summary.modelId, { summary, faces: tess.faces, glbPath, meta });
  return summary.modelId;
}

describe('worker 会话:id 复用与 LRU', () => {
  const client = new GeometryClient();
  afterAll(() => client.close());

  it('指定 modelId 重放导入 → 同 id、faceId 序稳定', async () => {
    const a = await client.importModel(fx('box-10x20x30.step'), 50e6);
    const t1 = await client.tessellate(a.modelId, tmp('a.glb'));
    const b = await client.importModel(fx('box-10x20x30.step'), 50e6, a.modelId);
    expect(b.modelId).toBe(a.modelId);
    const t2 = await client.tessellate(a.modelId, tmp('b.glb'));
    expect(t2.faces.map((f) => `${f.faceId}:${f.surface}:${f.area.toFixed(3)}`))
      .toEqual(t1.faces.map((f) => `${f.faceId}:${f.surface}:${f.area.toFixed(3)}`));
  });

  it('hasSession 真/假', async () => {
    const a = await client.importModel(fx('box-10x20x30.step'), 50e6);
    expect(await client.hasSession(a.modelId)).toBe(true);
    expect(await client.hasSession('nope')).toBe(false);
  });

  it('LRU:上限 2 导入 3 个,最旧被逐出', async () => {
    const ids: string[] = [];
    for (const f of ['box-10x20x30.step', 'plate-with-hole.step', 'cantilever-100x10x4.step']) {
      ids.push((await client.importModel(fx(f), 50e6, undefined, 2)).modelId);
    }
    expect(await client.hasSession(ids[0])).toBe(false);
    expect(await client.hasSession(ids[2])).toBe(true);
  });

  it('逐出 dispose 后按原 id 重新导入(懒恢复雏形)→ tessellate/massProperties 正常', async () => {
    // 上限 2 导入 3 个:第一个被逐出并 dispose 其 WASM 对象
    const files = ['box-10x20x30.step', 'plate-with-hole.step', 'cantilever-100x10x4.step'];
    const first = await client.importModel(fx(files[0]), 50e6, undefined, 2);
    await client.importModel(fx(files[1]), 50e6, undefined, 2);
    await client.importModel(fx(files[2]), 50e6, undefined, 2);
    expect(await client.hasSession(first.modelId)).toBe(false);
    // 被逐出的按原 id 重放导入 → 后续几何操作不受 dispose 影响(无 use-after-free/崩溃)
    const again = await client.importModel(fx(files[0]), 50e6, first.modelId, 2);
    expect(again.modelId).toBe(first.modelId);
    const t = await client.tessellate(first.modelId, tmp('evicted-reimport.glb'));
    expect(t.faces).toHaveLength(6);
    const mp = await client.massProperties(first.modelId);
    expect(mp.volume).toBeCloseTo(10 * 20 * 30, 0);
  });

  it('同 id 重放两次(覆盖 dispose 两次)→ 后续操作正常', async () => {
    const a = await client.importModel(fx('plate-with-hole.step'), 50e6);
    // 每次同 id 覆盖都先 dispose 旧会话的 WASM 对象
    await client.importModel(fx('plate-with-hole.step'), 50e6, a.modelId);
    await client.importModel(fx('plate-with-hole.step'), 50e6, a.modelId);
    const t = await client.tessellate(a.modelId, tmp('overwrite-twice.glb'));
    const cyl = t.faces.find((f) => f.surface === 'cylinder');
    expect(cyl?.diameter).toBeCloseTo(20, 1);
    const d = await client.measureDistance(a.modelId, t.faces[0].faceId, t.faces[1].faceId);
    expect(d).toBeGreaterThanOrEqual(0);
    const mp = await client.massProperties(a.modelId);
    expect(mp.volume).toBeGreaterThan(0);
  });
});

describe('ensureModelSession 懒恢复', () => {
  it('重启后 measure 触发懒恢复自动成功(第一代 faceId 跨代仍指向同一物理面)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-restart-'));
    const config = loadConfig({ dataDir });

    // 第一世代:导入并落盘 meta;记录 600mm² 对面那对的 faceId 与物理身份指纹(surface/area/center)
    const geo1 = new GeometryClient();
    const reg1 = new ModelRegistry();
    const id = await importViaTools(geo1, reg1, config, fx('box-10x20x30.step'));
    const gen1Pair = reg1.get(id)!.faces
      .filter((f) => Math.round(f.area) === 600)
      .map((f) => ({ faceId: f.faceId, surface: f.surface, area: f.area, center: f.center }));
    expect(gen1Pair).toHaveLength(2);
    await geo1.close();

    // 第二世代(模拟 server 重启):registry/worker 均为全新实例,从磁盘恢复
    const geo2 = new GeometryClient();
    const reg2 = new ModelRegistry();
    expect(restoreModelRegistry(dataDir, reg2)).toBe(1);
    expect(await geo2.hasSession(id)).toBe(false);

    await ensureModelSession(geo2, reg2, config, id);
    expect(await geo2.hasSession(id)).toBe(true);

    // 关键:用 registry 恢复出的落盘 faces(即第一代持有的 faceId)选面——不重新 tessellate 选取。
    // 这是懒恢复让 measure 返回正确值的命门:重放导入后 faceId 必须仍指向同一物理面。
    const restoredPair = reg2.get(id)!.meta.faces
      .filter((f) => Math.round(f.area) === 600);
    expect(restoredPair.map((f) => f.faceId).sort()).toEqual(
      gen1Pair.map((f) => f.faceId).sort());
    const d = await geo2.measureDistance(id, restoredPair[0].faceId, restoredPair[1].faceId);
    expect(d).toBeCloseTo(10, 3);

    // 物理身份未漂移:重放会话再 tessellate,第一代那两个 faceId 的 surface/area/center 应完全一致
    const t2 = await geo2.tessellate(id, tmp('restart.glb'));
    for (const g1 of gen1Pair) {
      const g2 = t2.faces.find((f) => f.faceId === g1.faceId);
      expect(g2, `faceId ${g1.faceId} 重放后消失`).toBeDefined();
      expect(g2!.surface).toBe(g1.surface);
      expect(g2!.area).toBeCloseTo(g1.area, 6);
      expect(g2!.center[0]).toBeCloseTo(g1.center[0], 6);
      expect(g2!.center[1]).toBeCloseTo(g1.center[1], 6);
      expect(g2!.center[2]).toBeCloseTo(g1.center[2], 6);
    }

    // 已有会话时 ensure 是 no-op(不重新导入),既有 mcp-e2e 依赖此行为不回归
    await ensureModelSession(geo2, reg2, config, id);
    expect(await geo2.hasSession(id)).toBe(true);

    await geo2.close();
  });

  it('源文件被篡改(mtime 变化)→ ensure 抛 E_MODEL_STALE', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-stale-'));
    const config = loadConfig({ dataDir });
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-stale-src-'));
    const srcPath = path.join(srcDir, 'box.step');
    fs.copyFileSync(fx('box-10x20x30.step'), srcPath);

    const geo1 = new GeometryClient();
    const reg1 = new ModelRegistry();
    const id = await importViaTools(geo1, reg1, config, srcPath);
    await geo1.close();

    // 篡改源文件的 mtime,使指纹与落盘记录不符
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(srcPath, past, past);

    const geo2 = new GeometryClient();
    const reg2 = new ModelRegistry();
    restoreModelRegistry(dataDir, reg2);
    await expect(ensureModelSession(geo2, reg2, config, id))
      .rejects.toMatchObject({ code: 'E_MODEL_STALE' });

    await geo2.close();
  });

  it('registry 无记录 → E_MODEL_NOT_FOUND', async () => {
    const config = loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'p0-nf-')) });
    const geo = new GeometryClient();
    const reg = new ModelRegistry();
    await expect(ensureModelSession(geo, reg, config, 'nope'))
      .rejects.toMatchObject({ code: 'E_MODEL_NOT_FOUND' });
    await geo.close();
  });
});

// ---- Task 4: StudyManager 启动重建 + runtime 装配 + 清理接线 ----

function fakeStudyRecord(
  id: string, status: StudyRecord['status'], extra: Partial<StudyRecord> = {},
): StudyRecord {
  return {
    id,
    def: {
      model_id: 'm1', material: 'Q235',
      fixed_face_ids: [0], loads: [{ face_ids: [1], force: [0, 0, -10] }],
    },
    status,
    createdAt: new Date().toISOString(),
    ...extra,
  };
}

const fakeModelMeta = (id: string): ModelMeta => ({
  modelId: id, sourcePath: '/tmp/x.step',
  sourceFingerprint: { size: 1, mtimeMs: 2 },
  summary: {
    modelId: id, kind: 'brep', fileName: 'x.step', units: 'mm', unitsAssumed: false,
    parts: [{ name: 'Part 1', solids: 1 }],
    bbox: { min: [0, 0, 0], max: [1, 1, 1] }, warnings: [],
  } as any,
  faces: [{ faceId: 0, partIndex: 0, surface: 'plane', area: 1, center: [0, 0, 0] } as any],
});

describe('StudyManager.restoreFromDisk(P0-3)', () => {
  it('重启后 done 作业的 result.json 路由可用', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-jobs-done-'));
    const config = loadConfig({ dataDir });
    const jobId = 'job-done-1';
    const jobDir = path.join(dataDir, 'jobs', jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const rec = fakeStudyRecord(jobId, 'done', {
      result: {
        maxVonMises: 1, maxDisplacement: 0.01, safetyFactor: 200,
        material: 'Q235', yield: 200, nodeCount: 1, elementCount: 1,
        assumptions: [], resultUrl: '', overlayUrl: '',
      },
    });
    fs.writeFileSync(path.join(jobDir, 'status.json'), JSON.stringify(rec, null, 2));
    fs.writeFileSync(path.join(jobDir, 'result.json'), JSON.stringify({ summary: {}, nodes: [] }));

    // restoreFromDisk/get/jobs 路由均不触碰 geo, 用假对象规避真实 worker 进程
    const geo = {} as GeometryClient;
    const registry = new ModelRegistry();
    const mgr = new StudyManager({ geo, registry, config });
    expect(mgr.restoreFromDisk()).toBe(1);
    expect(mgr.get(jobId).status).toBe('done');

    const app = buildApp({ config, registry, geo, studies: mgr });
    const res = await app.inject({ method: 'GET', url: `/jobs/${jobId}/result.json` });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('running(solving) 作业重启后标 failed 且 message 含"中断", 并回写 status.json', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-jobs-solving-'));
    const config = loadConfig({ dataDir });
    const jobId = 'job-solving-1';
    const jobDir = path.join(dataDir, 'jobs', jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobDir, 'status.json'), JSON.stringify(fakeStudyRecord(jobId, 'solving'), null, 2));

    const mgr = new StudyManager({ geo: {} as GeometryClient, registry: new ModelRegistry(), config });
    expect(mgr.restoreFromDisk()).toBe(1);
    const restored = mgr.get(jobId);
    expect(restored.status).toBe('failed');
    expect(restored.error!.code).toBe('E_SOLVE_FAILED');
    expect(restored.error!.message).toContain('中断');

    const onDisk = JSON.parse(fs.readFileSync(path.join(jobDir, 'status.json'), 'utf8'));
    expect(onDisk.status).toBe('failed');
    expect(onDisk.error.message).toContain('中断');
  });

  it('queued/meshing 同样改判 failed;坏 status.json 跳过不炸', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-jobs-mixed-'));
    const config = loadConfig({ dataDir });
    for (const [id, status] of [['job-queued', 'queued'], ['job-meshing', 'meshing']] as const) {
      const dir = path.join(dataDir, 'jobs', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(fakeStudyRecord(id, status)));
    }
    fs.mkdirSync(path.join(dataDir, 'jobs', 'job-bad'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'jobs', 'job-bad', 'status.json'), '{oops');

    const mgr = new StudyManager({ geo: {} as GeometryClient, registry: new ModelRegistry(), config });
    expect(mgr.restoreFromDisk()).toBe(2);
    expect(mgr.get('job-queued').status).toBe('failed');
    expect(mgr.get('job-meshing').status).toBe('failed');
    expect(() => mgr.get('job-bad')).toThrowError(expect.objectContaining({ code: 'E_STUDY_NOT_FOUND' }));
  });
});

describe('runtime 启动清理与内存同步(P0-3)', () => {
  it('models 超限清理后, 被删 id 同步从 registry 移除', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-runtime-models-'));
    for (const [i, id] of ['a', 'b', 'c'].entries()) {
      writeModelMeta(dataDir, fakeModelMeta(id));
      fs.utimesSync(path.join(dataDir, 'models', id, 'meta.json'), new Date(1000 + i), new Date(1000 + i));
    }
    const config = loadConfig({ dataDir, maxModelsOnDisk: 2, maxJobsOnDisk: 128 });
    const { registry, app, geo } = createRuntime(config, () => {});
    expect(registry.get('a')).toBeUndefined();
    expect(registry.get('b')).toBeDefined();
    expect(registry.get('c')).toBeDefined();
    await app.close();
    await geo.close();
  });

  it('jobs 超限清理后, 被删 id 同步从 StudyManager 内存移除', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-runtime-jobs-'));
    for (const [i, id] of ['job-x', 'job-y', 'job-z'].entries()) {
      const dir = path.join(dataDir, 'jobs', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(fakeStudyRecord(id, 'done')));
      fs.utimesSync(path.join(dir, 'status.json'), new Date(1000 + i), new Date(1000 + i));
    }
    const config = loadConfig({ dataDir, maxModelsOnDisk: 64, maxJobsOnDisk: 2 });
    const { studies, app, geo } = createRuntime(config, () => {});
    expect(() => studies.get('job-x')).toThrowError(expect.objectContaining({ code: 'E_STUDY_NOT_FOUND' }));
    expect(studies.get('job-y').status).toBe('done');
    expect(studies.get('job-z').status).toBe('done');
    await app.close();
    await geo.close();
  });
});

describe('mcp/tools.ts maxSessions 透传(P0 终审)', () => {
  it('import_model 经 tools 层透传 config.maxSessions,超限旧会话按 LRU 被逐出', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-tools-maxsessions-'));
    const config = loadConfig({ dataDir, maxSessions: 2 });
    const geo = new GeometryClient();
    const registry = new ModelRegistry();
    const studies = new StudyManager({ geo, registry, config });
    const app = buildApp({ config, registry, geo, studies });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/mcp`)));
    const text = (r: any) => JSON.parse(r.content[0].text);

    const ids: string[] = [];
    for (const f of ['box-10x20x30.step', 'plate-with-hole.step', 'cantilever-100x10x4.step']) {
      const r = text(await client.callTool({ name: 'import_model', arguments: { path: fx(f) } }));
      ids.push(r.modelId);
    }
    // maxSessions=2 若未透传给 worker(默认 8), 三个模型的 worker 会话都会留存;
    // 透传生效则第一个必须已被 worker 端 LRU 逐出
    expect(await geo.hasSession(ids[0])).toBe(false);
    expect(await geo.hasSession(ids[2])).toBe(true);

    await client.close();
    await app.close();
    await geo.close();
  });

  it('ensureModelSession 重放导入同样透传 config.maxSessions', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-ensure-maxsessions-'));
    const config = loadConfig({ dataDir, maxSessions: 2 });
    const geo = new GeometryClient();
    const registry = new ModelRegistry();
    const ids: string[] = [];
    // 第一个模型先导入并落盘 meta, 随后立刻被顶下 worker 会话(仍在 registry 中)
    ids.push(await importViaTools(geo, registry, config, fx('box-10x20x30.step')));
    ids.push(await importViaTools(geo, registry, config, fx('plate-with-hole.step')));
    expect(await geo.hasSession(ids[0])).toBe(true); // maxSessions=2, 目前只导入 2 个, 尚未逐出

    // 通过 ensureModelSession 懒恢复重放导入第三个不同 modelId 触发逐出边界,
    // 再验证 ensure 对已逐出的第一个模型重放后 maxSessions 上限依旧生效(顶掉最旧的第二个)
    ids.push(await importViaTools(geo, registry, config, fx('cantilever-100x10x4.step')));
    expect(await geo.hasSession(ids[0])).toBe(false); // 第一个已被逐出

    await ensureModelSession(geo, registry, config, ids[0]); // 重放导入第一个 → 顶掉当前最旧的会话
    expect(await geo.hasSession(ids[0])).toBe(true);
    expect(await geo.hasSession(ids[1])).toBe(false); // 若 maxSessions 未透传(默认 8), 此断言会失败

    await geo.close();
  });
});

describe('ensureModelSession 并发去重(P1 前置)', () => {
  it('同一冷模型并发两次 ensure 都成功,且只重放导入一次', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-ensure-dedup-'));
    const config = loadConfig({ dataDir });
    const realGeo = new GeometryClient();
    const registry = new ModelRegistry();
    const id = await importViaTools(realGeo, registry, config, fx('box-10x20x30.step'));

    // 模拟"内核重启丢失会话但 registry 尚在"的冷场景:关闭并换一个全新的 worker 客户端
    await realGeo.close();
    const geo2 = new GeometryClient();
    let importCalls = 0;
    // 轻量 spy:只计数 importModel 调用次数,其余方法直接委托给真实 geo2
    const spy = {
      hasSession: geo2.hasSession.bind(geo2),
      importModel: (...args: Parameters<GeometryClient['importModel']>) => {
        importCalls++;
        return geo2.importModel(...args);
      },
    } as unknown as GeometryClient;
    expect(await geo2.hasSession(id)).toBe(false);

    await Promise.all([
      ensureModelSession(spy, registry, config, id),
      ensureModelSession(spy, registry, config, id),
    ]);
    expect(await geo2.hasSession(id)).toBe(true);
    expect(importCalls).toBe(1); // 去重生效:并发的两次 ensure 只重放导入了一次

    await geo2.close();
  });
});

describe('LRU 逐出后工具层直连救回(P1 前置)', () => {
  it('maxSessions=2 连导 3 个模型后, 对已被逐出的第一个直接 ensure + measureDistance 成功', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-lru-rescue-'));
    const config = loadConfig({ dataDir, maxSessions: 2 });
    const geo = new GeometryClient();
    const registry = new ModelRegistry();
    const ids: string[] = [];
    for (const f of ['box-10x20x30.step', 'plate-with-hole.step', 'cantilever-100x10x4.step']) {
      ids.push(await importViaTools(geo, registry, config, fx(f)));
    }
    // 未重启, 纯粹是 worker 内 LRU 把第一个逐出了
    expect(await geo.hasSession(ids[0])).toBe(false);

    await ensureModelSession(geo, registry, config, ids[0]);
    expect(await geo.hasSession(ids[0])).toBe(true);

    const faces = registry.get(ids[0])!.faces;
    const d = await geo.measureDistance(ids[0], faces[0].faceId, faces[1].faceId);
    expect(d).toBeGreaterThanOrEqual(0);

    await geo.close();
  });
});

describe('mcp/tools.ts 清理接线(P0-3)', () => {
  it('import_model 触发 cleanupModelsDir, 超限旧模型同步从 registry 移除', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-tools-models-'));
    const config = loadConfig({ dataDir, maxModelsOnDisk: 1 });
    const geo = new GeometryClient();
    const registry = new ModelRegistry();
    const studies = new StudyManager({ geo, registry, config });
    const app = buildApp({ config, registry, geo, studies });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/mcp`)));
    const text = (r: any) => JSON.parse(r.content[0].text);

    const a = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('box-10x20x30.step') } }));
    expect(registry.get(a.modelId)).toBeDefined();
    const b = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('plate-with-hole.step') } }));
    // maxModelsOnDisk=1: 导入 b 触发清理, a 的 meta.json mtime 更旧应被清且同步移出内存
    expect(registry.get(a.modelId)).toBeUndefined();
    expect(registry.get(b.modelId)).toBeDefined();

    await client.close();
    await app.close();
    await geo.close();
  });

  it('create_study 触发 cleanupJobsDir, 超限旧作业同步从 StudyManager 移除', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-tools-jobs-'));
    const config = loadConfig({ dataDir, maxJobsOnDisk: 1 });
    const geo = new GeometryClient();
    const registry = new ModelRegistry();
    const studies = new StudyManager({ geo, registry, config });
    const app = buildApp({ config, registry, geo, studies });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/mcp`)));
    const text = (r: any) => JSON.parse(r.content[0].text);

    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('box-10x20x30.step') } }));
    const faces = text(await client.callTool({
      name: 'list_faces', arguments: { model_id: imp.modelId } }));
    const top = faces.find((f: any) => Math.round(f.area) === 200 && f.center[2] > 25);
    const bottom = faces.find((f: any) => Math.round(f.area) === 200 && f.center[2] < 5);
    const studyArgs = {
      model_id: imp.modelId, material: 'Q235',
      fixed_face_ids: [bottom.faceId], loads: [{ face_ids: [top.faceId], force: [0, 0, -10] }],
    };

    const first = text(await client.callTool({ name: 'create_study', arguments: studyArgs }));
    await new Promise((r) => setTimeout(r, 20)); // 确保第二个 status.json 的 mtime 严格更晚
    const second = text(await client.callTool({ name: 'create_study', arguments: studyArgs }));

    // maxJobsOnDisk=1: create_study(second) 触发清理, first 的 status.json 应被清且同步移出内存
    expect(() => studies.get(first.id)).toThrowError(expect.objectContaining({ code: 'E_STUDY_NOT_FOUND' }));
    expect(studies.get(second.id).status).toBe('queued');

    await client.close();
    await app.close();
    await geo.close();
  });
});
