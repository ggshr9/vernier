import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../src/geometry/client.js';
import { locateSolver } from '../src/sim/solver-locator.js';
import { runGmsh, parseInpMesh } from '../src/sim/gmsh.js';
import { loadConfig } from '../src/config.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-gmsh-'));
const config = loadConfig();
const hasGmsh = (() => { try { locateSolver('gmsh', config.dataDir); return true; } catch { return false; } })();

describe('parseInpMesh(纯函数, 无需 gmsh)', () => {
  it('解析 NODE 与 C3D10 块', () => {
    const inp = [
      '*NODE',
      '1, 0.0, 0.0, 0.0',
      '2, 1.0, 0.0, 0.0',
      '*ELEMENT, type=CPS6, ELSET=Surface1',   // 面单元, 应忽略
      '7, 1, 2, 1, 2, 1, 2',
      '*ELEMENT, type=C3D10, ELSET=Volume1',
      '9, 1, 2, 1, 2, 1, 2, 1, 2, 1, 2',
      '*ELSET,ELSET=whatever',
    ].join('\n');
    const m = parseInpMesh(inp);
    expect(Array.from(m.nodes.ids)).toEqual([1, 2]);
    expect(m.nodes.coords[3]).toBe(1.0);
    expect(Array.from(m.elements.ids)).toEqual([9]);
    expect(m.elements.conn.length).toBe(10);
  });

  it('C3D10 折行(首行尾逗号)拼接为一个单元', () => {
    const inp = [
      '*ELEMENT, type=C3D10, ELSET=Volume1',
      '9, 1, 2, 3, 4, 5, 6,',
      '7, 8, 9, 10',
    ].join('\n');
    const m = parseInpMesh(inp);
    expect(Array.from(m.elements.ids)).toEqual([9]);
    expect(Array.from(m.elements.conn)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('C3D10 单元数目 ≠11 → E_MESH_FAILED(响亮失败, 不静默截断)', () => {
    const inp = [
      '*ELEMENT, type=C3D10, ELSET=Volume1',
      '9, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12',   // 13 个数
    ].join('\n');
    expect(() => parseInpMesh(inp)).toThrowError(
      expect.objectContaining({ code: 'E_MESH_FAILED' }),
    );
  });

  it('文件在折行处截断(首行尾逗号后无续行)→ E_MESH_FAILED, 而非静默丢弃该单元', () => {
    const inp = [
      '*ELEMENT, type=C3D10, ELSET=Volume1',
      '9, 1, 2, 3, 4, 5, 6,',   // 折行首行, 文件到此结束, 无续行
    ].join('\n');
    expect(() => parseInpMesh(inp)).toThrowError(
      expect.objectContaining({ code: 'E_MESH_FAILED', message: expect.stringContaining('截断') }),
    );
  });
});

describe.skipIf(!hasGmsh)('runGmsh(需要 gmsh 二进制)', () => {
  const client = new GeometryClient();
  afterAll(() => client.close());

  it('box STEP → 二阶四面体 INP', async () => {
    const s = await client.importModel(fx('box-10x20x30.step'), 50e6);
    const stepOut = path.join(tmp, 'box.step');
    await client.exportStep(s.modelId, stepOut);
    expect(fs.existsSync(stepOut)).toBe(true);
    const inpOut = path.join(tmp, 'box.inp');
    await runGmsh(locateSolver('gmsh', config.dataDir), stepOut, inpOut,
      { meshSize: 5, timeoutMs: 120_000 });
    const mesh = parseInpMesh(fs.readFileSync(inpOut, 'utf8'));
    expect(mesh.nodes.ids.length).toBeGreaterThan(50);
    expect(mesh.elements.ids.length).toBeGreaterThan(10);
  }, 180_000);

  it('损坏 STEP → E_MESH_FAILED, message 含真正的诊断行而非 Info 尾巴', async () => {
    await expect(runGmsh(locateSolver('gmsh', config.dataDir), fx('corrupt.step'),
      path.join(tmp, 'bad.inp'), { meshSize: 5, timeoutMs: 60_000 }))
      .rejects.toMatchObject({
        code: 'E_MESH_FAILED',
        message: expect.stringMatching(/StepFile|Error/),
      });
  });
});
