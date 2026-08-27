// SVG 报告图纯函数单测(spec: 2026-07-09-caliper-audit-visualization-design.md §2/§3):
// 手造 doc(LINE/CIRCLE/ARC/LWPOLYLINE 底图 + 2 条 DIMENSION + 1 条 MTEXT)+手造
// report(六桶各≥1,drifted 带 delta)→断言:五种桶色 hex 出现、drifted 附 Δ 标签、
// 摘要面板含各桶计数与护栏句、底图描边为淡灰 #ccc。另覆盖两条优雅退化路径:
// 空桶(report 全空)、空几何(doc.entities 为空但 report 有条目)——均只出面板。
//
// 面板布局回归防线(修复 F1 撑爆/F2 截断/F3 遮挡):面板挪到图区右侧专用带
// (panelX = maxX + m),viewBox 宽度把这条带算进去,不再与图区几何重叠——用
// 独立复刻的估宽公式(非引用实现)算下界,断言 viewBox 宽度覆盖"图宽+面板估宽"、
// 面板 x 严格大于图 bbox 的 maxX,并用 20×300 窄长底图专项验证(旧版固定
// panelW=long*0.36 在这类图上会把面板字号撑得比图还大、直接撑爆 viewBox)。
import { describe, it, expect } from 'vitest';
import { consistencyToSvg } from '../../src/draft/consistency-svg.js';
import type { DxfDocument } from '../../src/draft/dxf-model.js';
import type { ConsistencyReport, AuditedDim } from '../../src/draft/consistency.js';

const GUARDRAIL_NOTE = '漂移结论只看红色(drifted);绿色(matched)=已核对吻合;橙色(orphan)≠必然漂移(词汇表边界),需人工判读。';

/** 摘要面板的行文案(与实现 panelLines 同构,测试内独立复刻——用于算估宽下界,
 *  不引用实现常量,形成独立锁定)。 */
function panelLinesOf(report: ConsistencyReport): string[] {
  const s = report.summary;
  return [
    `matched: ${s.matched}`,
    `drifted: ${s.drifted}`,
    `nearMatches: ${s.nearMatches}`,
    `orphans: ${s.orphans}`,
    `unverifiable: ${s.unverifiable}`,
    `modelOnly: ${s.modelOnly}`,
    `matchRatio: ${s.matchRatio.toFixed(3)}`,
    GUARDRAIL_NOTE,
  ];
}

/** 每行估宽单位(与实现同款公式:非 ASCII 记 1 单位,ASCII 记 0.55 单位)。 */
function estimateLineUnits(line: string): number {
  let units = 0;
  for (const ch of line) units += ch.charCodeAt(0) > 0x7f ? 1 : 0.55;
  return units;
}

function parseViewBox(svg: string): [number, number, number, number] {
  const m = svg.match(/viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"/);
  if (!m) throw new Error('svg 缺 viewBox');
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
}

/** 摘要面板 rect 的 x 属性(svg 里唯一一个 <rect>,即面板背景框)。 */
function parsePanelX(svg: string): number {
  const m = svg.match(/<rect x="([-\d.]+)"/);
  if (!m) throw new Error('svg 缺面板 rect');
  return Number(m[1]);
}

/** 摘要面板 rect 的 y/height 属性(用于验证面板不被 viewBox 裁切)。 */
function parsePanelRect(svg: string): { y: number; height: number } {
  const m = svg.match(/<rect x="[-\d.]+" y="([-\d.]+)"[^>]*height="([-\d.]+)"/);
  if (!m) throw new Error('svg 缺面板 rect');
  return { y: Number(m[1]), height: Number(m[2]) };
}

const DOC = {
  entities: [
    { type: 'LINE', layer: '0', handle: 'L1', x1: 0, y1: 0, x2: 100, y2: 0 },
    { type: 'CIRCLE', layer: '0', handle: 'C1', cx: 50, cy: 40, r: 20 },
    { type: 'ARC', layer: '0', handle: 'A1', cx: 50, cy: -30, r: 10, a1: 0, a2: 90 },
    { type: 'LWPOLYLINE', layer: '0', handle: 'P1', pts: [[0, 0], [10, 0], [10, 10]], closed: true },
    // linear DIMENSION:ext1/ext2 都有 → 标记落两者中点(50,10)
    {
      type: 'DIMENSION', layer: '7标注', handle: 'D1', dimType: 1,
      defX: 50, defY: 20, textMidX: 50, textMidY: 20, measurement: 100,
      textOverride: '', dimStyle: 'GB-35', ext1: [0, 0], ext2: [100, 20],
    },
    // diameter DIMENSION:无 ext1/ext2 → 回退 defX/defY
    {
      type: 'DIMENSION', layer: '7标注', handle: 'D2', dimType: 3,
      defX: 60, defY: 60, textMidX: 65, textMidY: 65, measurement: 20.3,
      textOverride: '', dimStyle: 'GB-35',
    },
    { type: 'MTEXT', layer: '7标注', handle: 'M1', x: 30, y: -20, text: '6-%%c10' },
    // orphan 桶用:radius DIMENSION,无 ext1/ext2 → 回退 defX/defY
    {
      type: 'DIMENSION', layer: '7标注', handle: 'D3', dimType: 4,
      defX: 80, defY: -40, textMidX: 80, textMidY: -40, measurement: 200,
      textOverride: '', dimStyle: 'GB-35',
    },
    // unverifiable 桶(leader)用:MTEXT
    { type: 'MTEXT', layer: '7标注', handle: 'M2', x: 90, y: 90, text: '6-%%c10' },
  ],
} as unknown as DxfDocument;

const auditedDim = (handle: string | undefined, value = 10, kind = 'diameter'): AuditedDim =>
  ({ handle, kind, value, raw: '' });

function buildReport(): ConsistencyReport {
  return {
    matched: [{ dim: auditedDim('D1', 100), candidate: { label: '总长', value: 100, source: 'total' }, delta: 0.01 }],
    drifted: [{ dim: auditedDim('D2', 20.3), candidate: { label: 'Ø20 台阶', value: 20, source: 'step' }, delta: 0.3 }],
    nearMatches: [{ dim: auditedDim('M1', 10, 'leader'), candidate: { label: '孔组轴向位', value: 10.2, source: 'holePlane' }, delta: 0.2 }],
    // 两条:D3 能反查到实体(画标记),ZZZ 查不到(优雅退化——只计入面板,不抛错)。
    orphans: [
      { dim: auditedDim('D3', 999), nearest: null },
      { dim: auditedDim('ZZZ', 999), nearest: null },
    ],
    unverifiable: [{ dim: auditedDim('M2', NaN, 'leader'), reason: '复合标注' }],
    modelOnly: [{ label: 'Ø8 内孔', value: 8, kind: 'diameter' }],
    summary: {
      dims: 7, verifiable: 6, matched: 1, drifted: 1, nearMatches: 1,
      orphans: 2, unverifiable: 1, modelOnly: 1,
      verifiableRatio: 6 / 7, matchRatio: 1 / 6,
    },
  };
}

describe('draft/consistency-svg: consistencyToSvg', () => {
  it('五桶色 hex 出现 + drifted 附 Δ 标签 + 摘要面板计数 + 护栏句 + 底图淡灰描边', () => {
    const svg = consistencyToSvg(DOC, buildReport());
    expect(svg).toContain('<svg');
    // 五种桶色(hex,与 DXF 上色版 ACI 对应,见实现注释)
    expect(svg).toContain('#d32f2f'); // drifted
    expect(svg).toContain('#f57c00'); // orphan
    expect(svg).toContain('#fbc02d'); // near
    expect(svg).toContain('#388e3c'); // matched
    expect(svg).toContain('#9e9e9e'); // unverifiable
    // drifted Δ 标签
    expect(svg).toContain('Δ=0.300');
    // 摘要面板:六桶计数 + matchRatio + 护栏句
    expect(svg).toMatch(/matched[^0-9]*1/);
    expect(svg).toMatch(/drifted[^0-9]*1/);
    expect(svg).toMatch(/nearMatches[^0-9]*1/);
    expect(svg).toMatch(/orphans[^0-9]*2/);
    expect(svg).toMatch(/unverifiable[^0-9]*1/);
    expect(svg).toMatch(/modelOnly[^0-9]*1/);
    expect(svg).toContain('0.167'); // matchRatio 1/6 保留三位小数
    expect(svg).toContain(GUARDRAIL_NOTE);
    // 底图淡灰描边
    expect(svg).toContain('#ccc');
    // 面板在图区外(锁 F3 不遮挡):DOC 固定几何 + 五条可定位标记的 bbox 手算
    // maxX=100(LINE x2=100 为最大 X,详见实现里 eat() 吃进的各点)。
    const GEOM_MAX_X = 100;
    const panelX = parsePanelX(svg);
    expect(panelX).toBeGreaterThan(GEOM_MAX_X);
    // viewBox 宽度覆盖"图宽 + 面板估宽"(锁 F1 不撑爆/不截断):按实现同款公式
    // (非 ASCII 记 1 单位、ASCII 记 0.55 单位)在测试内独立复刻计算面板估宽下界。
    const [, , vbW] = parseViewBox(svg);
    const w = 100; // maxX(100) - minX(0)
    const h = 130; // maxY(90) - minY(-40)
    const long = Math.max(w, h);
    const panelFont = Math.max(long * 0.018, 2);
    const longestLineUnits = Math.max(...panelLinesOf(buildReport()).map(estimateLineUnits));
    expect(vbW).toBeGreaterThanOrEqual(w + longestLineUnits * panelFont);
  });

  it('查不到 handle 对应实体的条目优雅退化:不抛错,只计入面板', () => {
    const report = buildReport();
    // orphans 第二条(handle='ZZZ')在 DOC 里查不到对应实体——覆盖这条路径,
    // 断言不抛错、面板仍如实报数(2 条 orphan,不因一条定位失败而丢计数)。
    expect(() => consistencyToSvg(DOC, report)).not.toThrow();
    const svg = consistencyToSvg(DOC, report);
    expect(svg).toMatch(/orphans[^0-9]*2/);
    expect(svg).toMatch(/unverifiable[^0-9]*1/);
  });

  it('空桶(report 全空)优雅退化:只出面板,不抛错', () => {
    const emptyReport: ConsistencyReport = {
      matched: [], drifted: [], nearMatches: [], orphans: [], unverifiable: [], modelOnly: [],
      summary: {
        dims: 0, verifiable: 0, matched: 0, drifted: 0, nearMatches: 0,
        orphans: 0, unverifiable: 0, modelOnly: 0, verifiableRatio: 0, matchRatio: 0,
      },
    };
    const svg = consistencyToSvg(DOC, emptyReport);
    expect(svg).toContain('<svg');
    expect(svg).toContain(GUARDRAIL_NOTE);
    expect(svg).toContain('#ccc'); // 几何非空,底图仍画
  });

  it('空几何(doc.entities 为空)优雅退化:只出面板,不抛错', () => {
    const emptyDoc = { entities: [] } as unknown as DxfDocument;
    const svg = consistencyToSvg(emptyDoc, buildReport());
    expect(svg).toContain('<svg');
    expect(svg).toContain(GUARDRAIL_NOTE);
    // 无几何可画,但报告条目(handle 也查不到——同一份空 doc)仍不抛错、面板仍报数
    expect(svg).toMatch(/drifted[^0-9]*1/);
  });

  it('窄长零件(20×300 底图):面板挪到图区右侧专用带,不撑爆 viewBox(F1 回归防线)', () => {
    // 20 宽 × 300 高的窄长底图(旧版面板固定 panelW=long*0.36、字号=lineH*0.7 与
    // long 挂钩:long=300 会把面板字号/宽度撑得远超 20 宽的图区,直接撑爆 viewBox
    // 或反过来截断护栏句——这里覆盖的正是那条回归路径)。report 沿用 buildReport(),
    // 其 handle 在这份窄长 doc 里全查不到对应实体(优雅退化:只计入面板,不影响图
    // bbox),覆盖的是布局本身,不掺杂标记定位干扰。
    const narrowDoc = {
      entities: [
        { type: 'LINE', layer: '0', handle: 'NL1', x1: 0, y1: 0, x2: 20, y2: 0 },
        { type: 'LINE', layer: '0', handle: 'NL2', x1: 0, y1: 300, x2: 20, y2: 300 },
      ],
    } as unknown as DxfDocument;
    const svg = consistencyToSvg(narrowDoc, buildReport());
    expect(svg).toContain(GUARDRAIL_NOTE); // 护栏句完整,未被窄长布局截断
    const w = 20, h = 300;
    const long = Math.max(w, h);
    const panelFont = Math.max(long * 0.018, 2);
    const longestLineUnits = Math.max(...panelLinesOf(buildReport()).map(estimateLineUnits));
    const panelX = parsePanelX(svg);
    expect(panelX).toBeGreaterThan(w); // 面板在图区(20 宽)外的专用带,不叠在图上
    const [, , vbW] = parseViewBox(svg);
    expect(vbW).toBeGreaterThanOrEqual(w + longestLineUnits * panelFont); // viewBox 含面板带
  });

  it('宽扁零件(300×20 底图):viewBox 高度纳入面板高,面板底部不被裁(F5 回归防线)', () => {
    // 300 宽 × 20 高的宽扁零件(轴类横放常规画法):旧版 viewBox 高度固定为 h+2m,
    // 当面板高度 panelH+2*pad 超过图高 h+2m 时,面板底部会越出 viewBox 被硬裁,
    // 导致 modelOnly/matchRatio/护栏句 不可见。现在修复为:高度=max(h+2m, panelH+2*pad)。
    // report 沿用 buildReport(),handle 查不到对应实体(优雅退化),覆盖面板高度约束。
    const wideDoc = {
      entities: [
        { type: 'LINE', layer: '0', handle: 'WL1', x1: 0, y1: 0, x2: 300, y2: 0 },
        { type: 'LINE', layer: '0', handle: 'WL2', x1: 0, y1: 20, x2: 300, y2: 20 },
      ],
    } as unknown as DxfDocument;
    const svg = consistencyToSvg(wideDoc, buildReport());
    expect(svg).toContain(GUARDRAIL_NOTE); // 护栏句完整,未被裁切

    // 解析 viewBox 和面板 rect,验证面板完整落在 viewBox 内
    const [vbX, vbY, vbW, vbH] = parseViewBox(svg);
    const { y: panelY, height: panelH } = parsePanelRect(svg);
    const panelBottom = panelY + panelH;
    const viewBoxBottom = vbY + vbH;

    // 断言:viewBox 下边界 >= 面板下边界(面板不被硬裁)
    expect(viewBoxBottom).toBeGreaterThanOrEqual(panelBottom);
  });
});
