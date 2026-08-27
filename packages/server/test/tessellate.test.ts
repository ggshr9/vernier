import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../src/geometry/client.js';
import { ModelRegistry } from '../src/registry.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { StudyManager } from '../src/sim/study-manager.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

// 解析 GLB:返回 JSON 结构与 BIN chunk(照 glb.test.ts 的 chunk 解析写法)
function decodeGlb(buf: Buffer) {
  expect(buf.readUInt32LE(0)).toBe(0x46546c67);
  const jsonLen = buf.readUInt32LE(12);
  expect(buf.readUInt32LE(16)).toBe(0x4e4f534a);
  const gltf = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  const binStart = 20 + jsonLen;
  expect(buf.readUInt32LE(binStart + 4)).toBe(0x004e4942);
  const binLen = buf.readUInt32LE(binStart);
  const bin = buf.subarray(binStart + 8, binStart + 8 + binLen);
  return { gltf, bin };
}

// 按 accessor 下标从 BIN chunk 读回 Float32Array
function readAccessor(gltf: any, bin: Buffer, accessorIdx: number): Float32Array {
  const acc = gltf.accessors[accessorIdx];
  const view = gltf.bufferViews[acc.bufferView];
  const out = new Float32Array(acc.count * 3);
  for (let i = 0; i < out.length; i++) {
    out[i] = bin.readFloatLE(view.byteOffset + i * 4);
  }
  return out;
}

describe('tessellate + mesh 路由', () => {
  const client = new GeometryClient();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-'));
  afterAll(() => client.close());

  it('box:6 个平面,面积成对 {200,300,600}', async () => {
    const s = await client.importModel(fx('box-10x20x30.step'), 50e6);
    const glb = path.join(tmp, 'box.glb');
    const r = await client.tessellate(s.modelId, glb);
    expect(r.faces).toHaveLength(6);
    expect(r.faces.every((f) => f.surface === 'plane')).toBe(true);
    const areas = r.faces.map((f) => Math.round(f.area)).sort((a, b) => a - b);
    expect(areas).toEqual([200, 200, 300, 300, 600, 600]);
    expect(r.triangles).toBeGreaterThanOrEqual(12);
    expect(fs.readFileSync(glb).readUInt32LE(0)).toBe(0x46546c67);
  });

  it('带孔板:存在 Ø20 圆柱面,轴向 ±Z', async () => {
    const s = await client.importModel(fx('plate-with-hole.step'), 50e6);
    const r = await client.tessellate(s.modelId, path.join(tmp, 'plate.glb'));
    const cyl = r.faces.find((f) => f.surface === 'cylinder');
    expect(cyl).toBeDefined();
    expect(cyl!.diameter).toBeCloseTo(20, 1);
    expect(Math.abs(cyl!.axis![2])).toBeCloseTo(1, 3);
  });

  it('face extent: box 顶面 z 区间为 [30,30]', async () => {
    const s = await client.importModel(fx('box-10x20x30.step'), 50e6);
    const r = await client.tessellate(s.modelId, path.join(tmp, 'ext.glb'));
    const top = r.faces.find((f) => f.surface === 'plane' && Math.round(f.area) === 200 && f.center[2] > 25)!;
    expect(top.extent!.min[2]).toBeCloseTo(30, 3);
    expect(top.extent!.max[2]).toBeCloseTo(30, 3);
    expect(top.extent!.max[0]).toBeCloseTo(10, 3);
  });

  it('face extent: 带孔板孔面 z 区间跨板厚 [0,10]', async () => {
    const s = await client.importModel(fx('plate-with-hole.step'), 50e6);
    const r = await client.tessellate(s.modelId, path.join(tmp, 'ext-hole.glb'));
    const cyl = r.faces.find((f) => f.surface === 'cylinder')!;
    expect(cyl.extent!.min[2]).toBeCloseTo(0, 2);
    expect(cyl.extent!.max[2]).toBeCloseTo(10, 2);
  });

  it('装配:face→part 归属正确,GLB 每 part 独立 mesh 且 faceMap 区间自洽', async () => {
    // overlap-assembly:A(x:0-20) / B(x:10-30) / C(x:100-120),三个 20mm 立方体
    const s = await client.importModel(fx('overlap-assembly.step'), 50e6);
    const glb = path.join(tmp, 'assembly.glb');
    const r = await client.tessellate(s.modelId, glb);

    // 18 个面,三个 part 各 6 个
    expect(r.faces).toHaveLength(18);
    const byPart = [0, 1, 2].map((pi) => r.faces.filter((f) => f.partIndex === pi));
    expect(byPart.map((fs2) => fs2.length)).toEqual([6, 6, 6]);
    // 归属正确性(不只是计数):按 x 坐标区分 A 与 C
    for (const f of byPart[0]) expect(f.center[0]).toBeLessThanOrEqual(20);
    for (const f of byPart[2]) expect(f.center[0]).toBeGreaterThanOrEqual(100);

    // 解码 GLB:3 个 mesh,每个 faceMap 6 项,三角形计数与 POSITION 顶点数自洽
    const { gltf, bin } = decodeGlb(fs.readFileSync(glb));
    expect(gltf.meshes).toHaveLength(3);
    for (const mesh of gltf.meshes) {
      const faceMap = mesh.extras.faceMap as { faceId: number; start: number; count: number }[];
      expect(faceMap).toHaveLength(6);
      const posCount = gltf.accessors[mesh.primitives[0].attributes.POSITION].count;
      const triSum = faceMap.reduce((acc, fm) => acc + fm.count, 0);
      expect(triSum).toBe(posCount / 3);
      // 区间按 part 内三角形计数连续排布
      let cursor = 0;
      for (const fm of faceMap) {
        expect(fm.start).toBe(cursor);
        cursor += fm.count;
      }
    }
    // BIN chunk 真实读得回顶点数据
    const pos0 = readAccessor(gltf, bin, gltf.meshes[0].primitives[0].attributes.POSITION);
    expect(pos0.length).toBeGreaterThan(0);
  });

  it('box:所有三角形法线朝外(REVERSED 翻转正确)', async () => {
    const s = await client.importModel(fx('box-10x20x30.step'), 50e6);
    const glb = path.join(tmp, 'box-normals.glb');
    await client.tessellate(s.modelId, glb);
    const { gltf, bin } = decodeGlb(fs.readFileSync(glb));
    const attrs = gltf.meshes[0].primitives[0].attributes;
    const pos = readAccessor(gltf, bin, attrs.POSITION);
    const nrm = readAccessor(gltf, bin, attrs.NORMAL);
    const boxCenter = [5, 10, 15];
    // 非索引三角形:顶点每 3 个一组;封闭凸体上所有面法线必须背离体心
    for (let t = 0; t < pos.length / 9; t++) {
      const o = t * 9;
      const c = [0, 1, 2].map(
        (k) => (pos[o + k] + pos[o + 3 + k] + pos[o + 6 + k]) / 3,
      );
      const n = [nrm[o], nrm[o + 1], nrm[o + 2]];
      const dot =
        n[0] * (c[0] - boxCenter[0]) +
        n[1] * (c[1] - boxCenter[1]) +
        n[2] * (c[2] - boxCenter[2]);
      expect(dot).toBeGreaterThan(0);
    }
  });

  it('mesh 路由 200 / 未知 404', async () => {
    const registry = new ModelRegistry();
    const s = await client.importModel(fx('box-10x20x30.step'), 50e6);
    const glb = path.join(tmp, 'route.glb');
    const r = await client.tessellate(s.modelId, glb);
    registry.set(s.modelId, {
      summary: s, faces: r.faces, glbPath: glb,
      meta: { modelId: s.modelId, sourcePath: '', sourceFingerprint: { size: 0, mtimeMs: 0 }, summary: s, faces: r.faces } as any,
    });
    const config = loadConfig();
    const studies = new StudyManager({ geo: client, registry, config });
    const app = buildApp({ config, registry, geo: client, studies });
    const ok = await app.inject({ url: `/models/${s.modelId}/mesh.glb` });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toContain('model/gltf-binary');
    const nf = await app.inject({ url: '/models/nope/mesh.glb' });
    expect(nf.statusCode).toBe(404);
    expect(nf.json().code).toBe('E_MODEL_NOT_FOUND');
    await app.close();
  });
});
