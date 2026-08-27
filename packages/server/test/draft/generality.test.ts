// 出图规则"简单特征标注完整度"(方案 A,见 feature-audit.ts 文件头)的
// GENERALITY 测试:方案 A 的 completeness=1.0/correctness=1.0 此前只在单一真件
// 这一个真实零件上验证过(见 feature-audit.test.ts 的金标 flanged-shaft e2e)。
// 本文件在 test/fixtures/generate.ts 新增的 7 类几何各异的合成零件(8 个 STEP
// 文件,degenerate 拆成 2 个子文件)上跑同一条全管线(import → analyzeFeatures
// → generateGoldDxf → annotateDrawing → extractAnswers → auditDimensioning),
// 找出规则在哪类几何上破——不是复刻同一个零件,是刻意让每个零件 stress
// 一类不同的规则(锥面排除/多台阶密度/多孔组/内孔台阶/倒角角度过滤/圆角半径
// 门槛/边界退化)。
//
// 诚实铁律(与 feature-audit.test.ts 一致):completeness/correctness 掉了
// 如实断言实际值 + 在注释里点名根因(规则缺口 vs 几何缺口 vs 真值缺口 vs bug),
// 不为了让测试好看而调整数值。已确认的"非 1.0/管线失败"根因(见各 it 块注释,
// 详细分析见内部通用性报告):
//   1.(已修复,见 generality-fix-report.md)gen-chamfer-angles:此前
//      completeness≈0.786(3/3 倒角全 missing),两处独立缺口叠加:
//      (a) dim-planner.ts 规则 4"仅标 45°倒角"是规则缺口,semantics.ts 的
//      倒角识别区间是 [15°,75°],简单集把 30°/60°倒角也算进"该标"的分母,
//      但规则 4 从不为非 45°倒角生成 leader——现已放宽到规划全部 semantics
//      认定的倒角,文字写实际测得角度;(b) 唯一被规划的 45°那条倒角,leader
//      文字里的 Unicode 全角"×"经 annotate→ezdxf 往返后变成非 UTF-8 单字节,
//      dxf-read.ts 按 UTF-8 解码出 U+FFFD 替换字符,extractChamferSize 的正则
//      匹配不到,同样判 missing——现改用 ASCII "x",7-bit 单字节 codepage 下
//      原样往返。两处修复后 completeness 回到 1.0。
//   2. gen-degenerate-single(单一特征,仅 1 个直径)与最初版 gen-multi-holegroup
//      (仅 2 个外径同心圆)都在同一个更前置的门槛上折戟:view-cluster.ts 的
//      AXIAL_MIN_CONCENTRIC=3——轴向视图里"同心"圆(圆心重合的那一组,孔组
//      小圆天然不同心不计入)数量 <3 时,该视图在**分类阶段**就被判 'other'
//      而非 'axial',annotateDrawing 直接抛 E_VIEW_MATCH,不管零件其余特征
//      (孔组/圆角/倒角)多丰富都无法出图——这是比"RANSAC 命中率不足"更前置
//      的结构性下限,任何"外径台阶数<3"的简单回转件(哪怎么台阶少的短轴/销/
//      螺栓毛坯)都会撞上。gen-multi-holegroup 后来加了第 3 段外径规避此关卡
//      才测到"多孔组"这件事本身;gen-degenerate-single 保留 1 段外径,专门
//      验证并暴露这个门槛(本任务未修,不在 3 个修复范围内)。
//   （另有一处经排查确认"审计对其不可见"的隐藏缺陷,记入 generality-report.md
//   "半径近似系统性打五折"节——已修复,见 generality-fix-report.md:
//   occt-ops.ts 现给 torus 面补精确 minorRadius(gp_Torus.MinorRadius()),
//   semantics.ts buildFillets 优先用它,不再靠 extent 三向跨度近似腰斩半径。）
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../../src/geometry/client.js';
import { analyzeFeatures } from '../../src/draft/semantics.js';
import type { FeatureReport } from '../../src/draft/semantics.js';
import { generateGoldDxf } from '../../src/draft/synthetic.js';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { extractAnswers } from '../../src/draft/evaluator.js';
import { locateSidecar } from '../../src/draft/sidecar.js';
import { annotateDrawing } from '../../src/draft/annotate.js';
import { auditDimensioning } from '../../src/draft/feature-audit.js';
import type { AuditResult } from '../../src/draft/feature-audit.js';
import { CaliperError } from '../../src/errors.js';

const fx = (f: string) => path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/generated', f);

const hasEzdxf = (() => {
  try {
    locateSidecar();
    return true;
  } catch {
    return false;
  }
})();

interface SuiteRow {
  name: string;
  stress: string;
  status: 'ok' | 'pipeline-error';
  completeness?: number;
  correctness?: number;
  overDimensionRatio?: number;
  simpleFeatureCount?: number;
  excludedCount?: number;
  missingLabels?: string[];
  excludedReasons?: string[];
  errorCode?: string;
  errorMessage?: string;
  note: string;
}

const rows: SuiteRow[] = [];

function recordOk(name: string, stress: string, result: AuditResult, note: string): void {
  rows.push({
    name,
    stress,
    status: 'ok',
    completeness: result.completeness,
    correctness: result.correctness,
    overDimensionRatio: result.overDimensionRatio,
    simpleFeatureCount: result.simpleFeatures.length,
    excludedCount: result.excluded.length,
    missingLabels: result.missing.map((m) => m.label),
    excludedReasons: [...new Set(result.excluded.map((e) => e.reason))],
    note,
  });
}

function recordError(name: string, stress: string, err: unknown, note: string): void {
  const code = err instanceof CaliperError ? err.code : undefined;
  const message = err instanceof Error ? err.message : String(err);
  rows.push({ name, stress, status: 'pipeline-error', errorCode: code, errorMessage: message, note });
}

/** 全管线(与 feature-audit.test.ts 金标 flanged-shaft e2e 同构):
 * import → tessellate → analyzeFeatures → generateGoldDxf → annotateDrawing
 * → extractAnswers(产物) → auditDimensioning。 */
async function runFullPipeline(
  client: GeometryClient,
  tmp: string,
  stepFile: string,
): Promise<{ features: FeatureReport; result: AuditResult }> {
  const s = await client.importModel(fx(stepFile), 50e6);
  const glb = path.join(tmp, `${s.modelId}.glb`);
  const r = await client.tessellate(s.modelId, glb);
  const features = analyzeFeatures(r.faces);

  const dxfPath = path.join(tmp, `${stepFile}.unannotated.dxf`);
  fs.writeFileSync(dxfPath, generateGoldDxf(features, { scale: 0.5 }));
  const outPath = path.join(tmp, `${stepFile}.annotated.dxf`);

  await annotateDrawing(features, dxfPath, outPath);
  const candidate = extractAnswers(parseDxf(fs.readFileSync(outPath)));
  const result = auditDimensioning(features, candidate);
  return { features, result };
}

function logResult(label: string, result: AuditResult): void {
  // eslint-disable-next-line no-console
  console.log(
    `[generality][${label}] completeness=${result.completeness.toFixed(3)} correctness=${result.correctness.toFixed(3)} ` +
      `overDimensionRatio=${result.overDimensionRatio.toFixed(2)} simpleFeatures=${result.simpleFeatures.length} ` +
      `missing=${result.missing.length} excluded=${result.excluded.length}`,
  );
  if (result.missing.length > 0) {
    // eslint-disable-next-line no-console
    console.log(`[generality][${label}] missing 逐条:`, result.missing.map((m) => m.label));
  }
  if (result.excluded.length > 0) {
    // eslint-disable-next-line no-console
    console.log(`[generality][${label}] excluded 逐条:`, result.excluded.map((e) => `${e.label} —— ${e.reason}`));
  }
}

describe.skipIf(!hasEzdxf)('draft/generality: 出图规则普适性(7 类几何合成套件)', () => {
  const client = new GeometryClient();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-generality-'));
  afterAll(() => {
    client.close();
    fs.rmSync(tmp, { recursive: true, force: true });

    // ★汇总表★(任务靶心):每零件 completeness/correctness/overDim + 破在哪。
    // eslint-disable-next-line no-console
    console.log('\n[generality] ===== 汇总表 =====');
    for (const r of rows) {
      if (r.status === 'ok') {
        // eslint-disable-next-line no-console
        console.log(
          `${r.name.padEnd(28)} completeness=${r.completeness!.toFixed(3)} correctness=${r.correctness!.toFixed(3)} ` +
            `overDim=${r.overDimensionRatio!.toFixed(2)} simple=${r.simpleFeatureCount} excluded=${r.excludedCount} | ${r.note}`,
        );
      } else {
        // eslint-disable-next-line no-console
        console.log(`${r.name.padEnd(28)} PIPELINE-ERROR ${r.errorCode ?? ''} ${r.errorMessage} | ${r.note}`);
      }
    }
  });

  it(
    '1. gen-multistep-shaft(7 段不同直径同轴台阶,含短段):纯 diameter/length 规则在段数远超 flanged-shaft(3 段)时仍应完整',
    async () => {
      const { result } = await runFullPipeline(client, tmp, 'gen-multistep-shaft.step');
      logResult('multistep-shaft', result);
      recordOk('gen-multistep-shaft', '多台阶密度(7 段,含 7mm 短段)', result, '纯 diameter/length,验证段数扩展不掉链子');

      expect(result.simpleFeatures.length).toBe(14); // 7 diameter + 7 length(7 段契链→8 边界→7 长度)
      expect(result.excluded).toHaveLength(0);
      expect(result.correctness).toBe(1);
      expect(result.completeness).toBe(1);
    },
    30_000,
  );

  it(
    '2. gen-cone-part(2 段真锥面,半锥角≈30°/60°,跨度均≥5mm):cone 段应被排除(diameter 真值缺口)而不误判为倒角;长度(含 cone 段跨度)应全部标全',
    async () => {
      const { result } = await runFullPipeline(client, tmp, 'gen-cone-part.step');
      logResult('cone-part', result);
      recordOk(
        'gen-cone-part',
        '真锥面(span≥5mm,非窄倒角)',
        result,
        'cone 直径正确排除(2 条,不误判倒角);长度含 cone 段跨度仍标全',
      );

      expect(result.simpleFeatures.length).toBe(8); // 3 diameter(cyl) + 5 length
      expect(result.excluded).toHaveLength(2); // 2 个 cone 段的直径
      expect(result.excluded.every((e) => e.reason.includes('锥面'))).toBe(true);
      expect(result.correctness).toBe(1);
      expect(result.completeness).toBe(1);
    },
    30_000,
  );

  it(
    '3. gen-multi-holegroup(3 段外径 + 同一法兰 2 组不同 BCD/数量/孔径孔组):buildHoleGroups/dim-planner 规则 3/3.5 应天然支持多孔组并存',
    async () => {
      const { features, result } = await runFullPipeline(client, tmp, 'gen-multi-holegroup.step');
      logResult('multi-holegroup', result);
      recordOk(
        'gen-multi-holegroup',
        '多孔组并存(2 组,不同 BCD/数量/孔径)',
        result,
        '验证多孔组场景无需额外规则即可完整覆盖(另见 it 块注释:该 fixture 若只有 2 个外径同心圆会先在' +
          ' view-cluster.ts AXIAL_MIN_CONCENTRIC=3 门槛上失败,与孔组本身无关——加第 3 段外径台阶规避后才能测到孔组这件事本身)',
      );

      expect(features.holeGroups).toHaveLength(2);
      expect(result.simpleFeatures.length).toBe(8); // 3 diameter(3 段外径) + 2 holeGroup + 3 length
      expect(result.excluded).toHaveLength(0);
      expect(result.correctness).toBe(1);
      expect(result.completeness).toBe(1);
    },
    30_000,
  );

  it(
    '4. gen-bored-part(外 2 段台阶 + 内孔 2 段台阶,通孔缩径):diameter/length 规则用 steps∪bores,理论应覆盖内孔径',
    async () => {
      const { features, result } = await runFullPipeline(client, tmp, 'gen-bored-part.step');
      logResult('bored-part', result);
      recordOk('gen-bored-part', '台阶内孔(bores 与 steps 并存)', result, '验证内孔径/内孔台阶长度均纳入简单集且标全');

      expect(features.bores).toHaveLength(2);
      expect(result.simpleFeatures.length).toBe(7); // 4 diameter(2 step + 2 bore) + 3 length
      expect(result.excluded).toHaveLength(0);
      expect(result.correctness).toBe(1);
      expect(result.completeness).toBe(1);
    },
    30_000,
  );

  it(
    '5. gen-chamfer-angles(30°/45°/60° 三个精确角度倒角):★已修复★ ' +
      '(a) dim-planner 规则 4 放宽到规划全部 semantics 认定的倒角(不再只标 45°); ' +
      '(b) leader 文字乘号改用 ASCII "x"(不再是 Unicode 全角"×"),ezdxf legacy DXF 单字节 ' +
      'codepage 往返不再损坏——3 个倒角全部标全,completeness 回到 1.0',
    async () => {
      const { features, result } = await runFullPipeline(client, tmp, 'gen-chamfer-angles.step');
      logResult('chamfer-angles', result);
      recordOk(
        'gen-chamfer-angles',
        '倒角角度多样性(30°/45°/60°)',
        result,
        '★修复验证★:(a)规则4放宽到全部角度;(b)×→x 编码修复后回读不再损坏——3 个倒角全部标全,completeness=1.0',
      );

      expect(features.chamfers).toHaveLength(3);
      expect(features.chamfers.map((c) => Math.round(c.angleDeg)).sort((a, b) => a - b)).toEqual([30, 45, 60]);
      expect(result.simpleFeatures.length).toBe(14); // 4 diameter + 7 length + 3 chamfer
      expect(result.excluded).toHaveLength(0); // 三个角度都在 semantics.ts 的 [15°,75°] 识别区间内,无一个被 semantics 排除
      expect(result.correctness).toBe(1); // 没有"标错值"的情形

      // 修复验证:30°/60° 现在也会被规则 4 规划(不再"仅 45°"),45°那条的 leader
      // 文字用 ASCII "x" 往返不再损坏,extractChamferSize 能正确提取——3 个倒角
      // 全部 dimensioned,completeness 回到 1.0。
      expect(result.missing).toHaveLength(0);
      expect(result.completeness).toBe(1);
    },
    30_000,
  );

  it(
    '6. gen-fillet-radii(3 个圆角,设计半径 3/13/11mm):★已修复★ occt-ops.ts 现给 torus 面补精确 ' +
      'minorRadius(gp_Torus.MinorRadius()),buildFillets 优先用它,不再靠 extent 三向跨度近似腰斩半径—— ' +
      'analyzeFeatures().fillets[].radius 应精确等于设计值 3/13/11(而非此前腰斩后的 1.5/6.5/5.5)',
    async () => {
      const { features, result } = await runFullPipeline(client, tmp, 'gen-fillet-radii.step');
      logResult('fillet-radii', result);
      recordOk(
        'gen-fillet-radii',
        '圆角半径门槛(3 个圆角,含 <5/≥5 混合)',
        result,
        '圆角识别路径首次端到端验证;半径来自 occt-ops.ts 精确 minorRadius(P0 修复,见 generality-fix-report.md)',
      );

      expect(features.fillets).toHaveLength(3);
      // ★P0 修复验证★:半径现直接来自 FaceInfo.minorRadius(gp_Torus.MinorRadius()
      // 精确 B-Rep 参数),应精确等于设计值 3/13/11mm(容差 0.01mm,吸收浮点/网格
      // 离散噪声),不再是此前 extent 近似腰斩出的 1.5/6.5/5.5。
      const radii = features.fillets.map((f) => f.radius).sort((a, b) => a - b);
      expect(radii[0]).toBeCloseTo(3, 1);
      expect(radii[1]).toBeCloseTo(11, 1);
      expect(radii[2]).toBeCloseTo(13, 1);
      expect(features.fillets.every((f) => f.approxRadius !== true)).toBe(true); // 全部走精确路径,无回退近似

      expect(result.simpleFeatures.length).toBe(13); // 4 diameter + 7 length(含 2 段圆角过渡区的轴向"缺口"长度)+ 2 radius
      expect(result.excluded).toHaveLength(1); // 小圆角(design r=3,<5mm 门槛)
      expect(result.excluded[0].reason).toContain('圆角半径');
      expect(result.correctness).toBe(1);
      expect(result.completeness).toBe(1);
    },
    30_000,
  );

  it(
    '7a. gen-degenerate(相邻等直径台阶 + 0.6mm 极短段):布尔并不会自动合并同径邻段(仍是 2 个独立 StepSegment),极短段是否仍被正确标注',
    async () => {
      const { features, result } = await runFullPipeline(client, tmp, 'gen-degenerate.step');
      logResult('degenerate', result);
      recordOk(
        'gen-degenerate',
        '边界退化(等直径邻段 + 0.6mm 极短段)',
        result,
        '如实断言实际 completeness(退化输入,允许 <1,见 it 块注释解释掉的部分)',
      );

      expect(features.steps).toHaveLength(4); // 同径邻段未被 Fuse 自动合并,保留 2 个独立 r=20 段
      expect(result.simpleFeatures.length).toBe(8); // 4 diameter + 4 length
      expect(result.excluded).toHaveLength(0);
      expect(result.correctness).toBe(1);

      // 如实断言:即使是退化输入,实测 completeness 仍应达到 1.0(等值台阶
      // 靠"kind+值"贪心匹配也能配对成功,极短段的尺寸线只是视觉上会拥挤,
      // 不影响数值层面的标注)——若实测不是 1.0,下面这条断言会失败并把
      // 实际数字打到测试报告里,不会被此注释掩盖。
      expect(result.completeness).toBe(1);
    },
    30_000,
  );

  it(
    '7b. gen-degenerate-single(单一特征,仅 1 个直径,无任何台阶/孔/倒角/圆角):' +
      '★关键发现★ view-cluster.ts 的 AXIAL_MIN_CONCENTRIC=3 门槛让"只有 1 个可辨认直径"的零件的轴向视图在' +
      '分类阶段就被判 \'other\' 而非 \'axial\',annotateDrawing 直接抛错,不是 completeness 下降是整条管线失败',
    async () => {
      const s = await client.importModel(fx('gen-degenerate-single.step'), 50e6);
      const glb = path.join(tmp, `${s.modelId}.glb`);
      const r = await client.tessellate(s.modelId, glb);
      const features = analyzeFeatures(r.faces);

      expect(features.steps).toHaveLength(1); // 唯一一个圆柱面,无台阶
      const { simpleFeatures } = (await import('../../src/draft/feature-audit.js')).enumerateSimpleFeatures(features);
      expect(simpleFeatures).toHaveLength(2); // 1 diameter + 1 length——理论上"该标的"简单集不是空的

      const dxfPath = path.join(tmp, 'gen-degenerate-single.unannotated.dxf');
      fs.writeFileSync(dxfPath, generateGoldDxf(features, { scale: 0.5 }));
      const outPath = path.join(tmp, 'gen-degenerate-single.annotated.dxf');

      let thrown: unknown = null;
      try {
        await annotateDrawing(features, dxfPath, outPath);
      } catch (e) {
        thrown = e;
      }

      // eslint-disable-next-line no-console
      console.log(
        '[generality][degenerate-single] annotateDrawing',
        thrown instanceof CaliperError ? `抛错 ${thrown.code}: ${thrown.message}` : thrown ? String(thrown) : '未抛错(意外,记入报告)',
      );

      if (thrown) {
        recordError(
          'gen-degenerate-single',
          thrown instanceof CaliperError ? thrown.code : String(thrown),
          thrown,
          '★管线级失败★:只有 1 个直径时轴向视图在 view-cluster.ts 分类阶段(AXIAL_MIN_CONCENTRIC=3)就判 \'other\',不是 completeness 的问题',
        );
        // 只要抛的是 CaliperError(而非其它未预期的运行时错误),就认定是本
        // 已知的结构性下限——诚实记录,不强行断言具体 code(实测是
        // E_VIEW_MATCH:轴向/剖视两个区域都因故未能分类/配准,详见
        // generality-report.md)。
        expect(thrown).toBeInstanceOf(CaliperError);
      } else {
        // 若某天这条不再抛错(如 view-match.ts 放宽了 MIN_HITS_ABS),按实际
        // 产物重新走一遍审计,如实记录——不假设它必须失败。
        const candidate = extractAnswers(parseDxf(fs.readFileSync(outPath)));
        const result = auditDimensioning(features, candidate);
        logResult('degenerate-single', result);
        recordOk('gen-degenerate-single', '单一特征(仅 1 个直径)', result, '意外:管线未抛错,如实记录实测 completeness');
      }
    },
    30_000,
  );
});
