// ezdxf sidecar 测试:locateSidecar 的探测行为(python3/ezdxf 缺失 → E_SIDECAR_MISSING)
// + writeAnnotations 的审计闭环(金标 DXF 写 5 类指令 → auditErrors===0 → 用评测器
// (parseDxf+extractAnswers)回读值正确)。
//
// CI 说明:round-trip 的 describe 用 hasEzdxf(本文件顶部,系统 python3 + `import
// ezdxf` 真实探测一次)整体 skipIf——本机若未装 ezdxf(如 CI 镶像未预置),该
// describe 自动跳过,不假设任何虚拟环境/venv(brief 明确要求:不能依赖上一环节
// 装 ezdxf 的 venv,必须探测系统 python)。locateSidecar 本身的两条失败路径用
// 临时修改 process.env.PATH 触发(而非 mock 框架),测试结束后原样恢复。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { locateSidecar, writeAnnotations, colorizeAudit } from '../../src/draft/sidecar.js';
import type { AnnotationInstr, ColorizeAssignment, ColorizeLegend } from '../../src/draft/sidecar.js';
import { generateGoldDxf } from '../../src/draft/synthetic.js';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { extractAnswers } from '../../src/draft/evaluator.js';
import type { FeatureReport } from '../../src/draft/semantics.js';

const hasEzdxf = (() => {
  try {
    locateSidecar();
    return true;
  } catch {
    return false;
  }
})();

describe('locateSidecar', () => {
  it.skipIf(!hasEzdxf)('本机 python3 + ezdxf 均可用时返回可执行的 python3 路径', () => {
    const { python } = locateSidecar();
    expect(fs.existsSync(python)).toBe(true);
  });

  it('PATH 中连 which/python3 都找不到时 → E_SIDECAR_MISSING(suggestion 给安装命令)', () => {
    const saved = process.env.PATH;
    process.env.PATH = '/caliper-test-empty-path-dir';
    try {
      expect(() => locateSidecar()).toThrowError(
        expect.objectContaining({ code: 'E_SIDECAR_MISSING', suggestion: expect.stringContaining('python') }),
      );
    } finally {
      process.env.PATH = saved;
    }
  });

  it('python3 存在但 import ezdxf 失败时 → E_SIDECAR_MISSING(suggestion 给 pip3 install ezdxf)', () => {
    // 造一个假 python3(任何调用都以非 0 退出,模拟 "import ezdxf" 失败),塞进
    // PATH 最前——locateSidecar 的 which 探测会先命中这个假的可执行文件。
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-fake-python-'));
    const fakePython = path.join(tmp, 'python3');
    fs.writeFileSync(fakePython, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(fakePython, 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${tmp}:${saved}`;
    try {
      expect(() => locateSidecar()).toThrowError(
        expect.objectContaining({ code: 'E_SIDECAR_MISSING', suggestion: expect.stringContaining('pip3 install ezdxf') }),
      );
    } finally {
      process.env.PATH = saved;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('colorizeAudit: legend.note 字面 \\U+ 护栏', () => {
  it('note 含字面 "\\U+XXXX" 形态子串时 → E_INTERNAL,且不启动 ezdxf 子进程(无需装 ezdxf 即可跑)', async () => {
    const assignments: ColorizeAssignment[] = [{ handle: '1A2', bucket: 'matched' }];
    const legend: ColorizeLegend = {
      counts: { drifted: 0, orphan: 0, near: 0, matched: 1, unverifiable: 0 },
      note: '误转义示例:\\U+00F8 不应被当普通文字复读',
    };
    await expect(colorizeAudit('src.dxf', 'out.dxf', assignments, legend)).rejects.toMatchObject({
      code: 'E_INTERNAL',
      message: expect.stringContaining('字面 \\U+ 形态子串'),
      suggestion: expect.stringContaining('改写文案'),
    });
  });
});

// 单段台阶(轴向视图 1 个圆 r=20;剖视图对应一条矩形折线)——sidecar 只管按坐标
// 渲染指令几何,不消费 FeatureReport,因此几何越简单越能聚焦测本任务的写出/审计
// 闭环,不必满足 view-cluster 的 axial 分类阈值(≥3 同心圆)。
const ONE_STEP: FeatureReport = {
  revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
  steps: [{ kind: 'cyl', rStart: 20, rEnd: 20, zStart: 0, zEnd: 50, faceId: 0 }],
  bores: [],
  holeGroups: [],
  chamfers: [],
  fillets: [],
};

describe.skipIf(!hasEzdxf)('writeAnnotations: 审计闭环(需要 python3+ezdxf,本机已装,实跑)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-sidecar-'));
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const srcPath = path.join(tmp, 'gold.dxf');
  fs.writeFileSync(srcPath, generateGoldDxf(ONE_STEP, { scale: 1 }));

  const LAYER = 'CALIPER_ANNOT';
  // 5 类指令各配一条真值(角度类算好期望角度;leader 走文字,不算数值)。
  const instrs: AnnotationInstr[] = [
    { type: 'linear', p1: [0, 0], p2: [100, 0], base: [0, 30], text: '100' },
    { type: 'diameter_linear', p1: [0, 0], p2: [40, 0], base: [0, -30], text: '%%c40' },
    { type: 'radius', center: [200, 0], radius: 30, angle: 45, text: 'R30' },
    { type: 'angular', vertex: [300, 0], line1End: [400, 0], line2End: [350, 80], base: [350, 50] },
    // 引线文字暂用 ASCII:generateGoldDxf 产出的金标 DXF 版本号是 AC1015(与真实
    // 客户文件同代),ezdxf 对这类旧版本 DXF 的非 ASCII 字符走 "\U+XXXX" 转义
    // 写出(合法 DXF,复读审计不报错,但我们的 dxf-read.ts 尚不解转义)——这是
    // MTEXT 文字保真的独立课题(与本任务"数值回读正确"的验收目标正交,值本身
    // 走 3D 真值/坐标计算,不受文字转义影响),留给标注文字最终定稿的任务处理。
    { type: 'leader', vertices: [[50, -60], [100, -100], [150, -100]], text: '6-M30 THREAD HOLES', textPos: [155, -95] },
  ];

  it('金标 DXF 写 5 类指令 → SidecarResult.auditErrors===0 且 written>0', async () => {
    const outPath = path.join(tmp, 'annotated.dxf');
    const result = await writeAnnotations(srcPath, outPath, instrs, { layer: LAYER, dimStyle: 'GB-35' });
    expect(result.auditErrors).toBe(0);
    expect(result.written).toBeGreaterThan(0);
    expect(result.outPath).toBe(outPath);
    expect(fs.existsSync(outPath)).toBe(true);
  }, 20_000);

  it('评测器闭环:parseDxf+extractAnswers 回读的 5 类标注 kind/值与写入指令一致', async () => {
    const outPath = path.join(tmp, 'annotated-roundtrip.dxf');
    await writeAnnotations(srcPath, outPath, instrs, { layer: LAYER, dimStyle: 'GB-35' });

    const doc = parseDxf(fs.readFileSync(outPath));
    const answers = extractAnswers(doc);
    // 原图(generateGoldDxf)本身不含任何标注,故答案库应恰好是我们写入的 5 条。
    expect(answers.dims).toHaveLength(5);

    const [linear, diameter, radius, angular, leader] = answers.dims;
    expect(linear.kind).toBe('linear');
    expect(linear.value).toBeCloseTo(100, 6);

    expect(diameter.kind).toBe('diameter');
    expect(diameter.value).toBeCloseTo(40, 6);
    expect(diameter.raw).toBe('%%c40');

    expect(radius.kind).toBe('radius');
    expect(radius.value).toBeCloseTo(30, 6);

    expect(angular.kind).toBe('angular');
    // vertex(300,0)→line1End(400,0) 为 0°;→line2End(350,80) 为 atan2(80,50)
    expect(angular.value).toBeCloseTo((Math.atan2(80, 50) * 180) / Math.PI, 6);

    expect(leader.kind).toBe('leader');
    expect(leader.raw).toBe('6-M30 THREAD HOLES');
  }, 20_000);

  it('dimStyle 在源文件不存在时回退 ISO-25 并在 warnings 里报告', async () => {
    const outPath = path.join(tmp, 'annotated-fallback.dxf');
    const result = await writeAnnotations(srcPath, outPath, instrs, { layer: LAYER, dimStyle: 'NOT_A_REAL_DIMSTYLE' });
    expect(result.auditErrors).toBe(0);
    expect(result.warnings.some((w) => w.includes('ISO-25'))).toBe(true);
  }, 20_000);
});
