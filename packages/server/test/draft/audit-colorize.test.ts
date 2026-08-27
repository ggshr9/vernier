// DXF 上色版 e2e(spec: 2026-07-09-caliper-audit-visualization-design.md §3):
// 链路照 consistency-perturb.test.ts 的搬运手法——方案A管线产"自洽已标注图"
// →auditConsistency→按报告六桶(去掉 modelOnly,无 handle 可挪层)构造 assignments
// →colorizeAudit 按 handle 挪层→颜色经 BYLAYER 自动传导(探针已证:DIMENSION
// 渲染出的图形块内实体在层'0'且 BYLAYER,挪 DIMENSION 本体的层即可整体变色,
// 零重渲染)→parseDxf 回读校验每个已分配 handle 落对应 AUDIT_* 图层。
// skipIf 无 ezdxf(与 consistency-perturb.test.ts 同款判定)。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GeometryClient } from '../../src/geometry/client.js';
import { analyzeFeatures } from '../../src/draft/semantics.js';
import { generateGoldDxf } from '../../src/draft/synthetic.js';
import { annotateDrawing } from '../../src/draft/annotate.js';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { extractAnswers } from '../../src/draft/evaluator.js';
import { auditConsistency, type ConsistencyReport, type AuditedDim } from '../../src/draft/consistency.js';
import { colorizeAudit, locateSidecar, type AuditBucket, type ColorizeAssignment, type ColorizeLegend } from '../../src/draft/sidecar.js';

const FIXTURE = path.join(process.cwd(), 'test/fixtures/generated/flanged-shaft.step');
let hasSidecar = true;
try { locateSidecar(); } catch { hasSidecar = false; }

// 桶名映射:ConsistencyReport 的六桶 → AuditBucket(modelOnly 无 handle,不参与挪层)。
const GUARDRAIL_NOTE = '漂移结论只看红色(drifted);绿色(matched)=已核对吻合;橙色(orphan)≠必然漂移(词汇表边界),需人工判读。';

const BUCKET_LAYER: Record<AuditBucket, string> = {
  drifted: 'AUDIT_DRIFTED',
  orphan: 'AUDIT_ORPHAN',
  near: 'AUDIT_NEAR',
  matched: 'AUDIT_MATCHED',
  unverifiable: 'AUDIT_UNVERIFIABLE',
};

/** 解码 DXF 标准的 `\U+XXXX` unicode 转义(大小写十六进制均支持,不局限于
 * ezdxf 自身写出时用的大写——真实 CAD 软件对大小写不敏感)。 */
function decodeDxfUnicode(s: string): string {
  return s.replace(/\\U\+([0-9A-Fa-f]{4})/g, (_m, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function buildAssignmentsAndLegend(report: ConsistencyReport): { assignments: ColorizeAssignment[]; legend: ColorizeLegend } {
  const assignments: ColorizeAssignment[] = [];
  const push = (handle: string | undefined, bucket: AuditBucket) => {
    if (handle) assignments.push({ handle, bucket });
  };
  for (const m of report.matched) push(m.dim.handle, 'matched');
  for (const d of report.drifted) push(d.dim.handle, 'drifted');
  for (const n of report.nearMatches) push(n.dim.handle, 'near');
  for (const o of report.orphans) push(o.dim.handle, 'orphan');
  for (const u of report.unverifiable) push(u.dim.handle, 'unverifiable');

  const legend: ColorizeLegend = {
    counts: {
      drifted: report.drifted.length,
      orphan: report.orphans.length,
      near: report.nearMatches.length,
      matched: report.matched.length,
      unverifiable: report.unverifiable.length,
    },
    modelOnly: report.modelOnly.length,
    note: GUARDRAIL_NOTE,
  };
  return { assignments, legend };
}

/**
 * 从六桶报告里挑一个"确定是 DIMENSION 实体"的挪层条目——kind!=='leader' 的都来自
 * DIMENSION(见 evaluator.ts 文件头注释:leader 才是 MTEXT,其余四类 kind 落在
 * DIMENSION),modelOnly 桶无 handle 已在 buildAssignmentsAndLegend 里排除。
 * 用于验证本次修复:挪层不能只挪 DIMENSION 本体,还要下钻其匿名图形块
 * (箭头 INSERT / 尺寸文字 MTEXT 烘焙在渲染时刻的层,只挪本体的话 CAD 里
 * "线变色、数字/箭头不变色")。
 */
function firstNonLeaderAssignment(report: ConsistencyReport): ColorizeAssignment | undefined {
  const pools: { dim: AuditedDim }[][] = [report.matched, report.drifted, report.nearMatches];
  for (const pool of pools) {
    for (const entry of pool) {
      if (entry.dim.kind !== 'leader' && entry.dim.handle) {
        const bucket: AuditBucket = pool === report.matched ? 'matched' : pool === report.drifted ? 'drifted' : 'near';
        return { handle: entry.dim.handle, bucket };
      }
    }
  }
  for (const entry of report.orphans) {
    if (entry.dim.kind !== 'leader' && entry.dim.handle) return { handle: entry.dim.handle, bucket: 'orphan' };
  }
  for (const entry of report.unverifiable) {
    if (entry.dim.kind !== 'leader' && entry.dim.handle) return { handle: entry.dim.handle, bucket: 'unverifiable' };
  }
  return undefined;
}

/**
 * dxf-model.ts 目前不解析 DIMENSION 的组码 2(块名,ezdxf 侧 `entity.dxf.geometry`),
 * 因此 parseDxf 回读的 DxfDocument 虽暴露 `blocks[].entities[].layer`,却没有
 * "这条 DIMENSION 对应哪个匿名块"的关联字段——按任务指示的手段二,直接借
 * ezdxf(本 describe 已 skipIf 确认可用)复读源文件校验,与 python 侧实现同源
 * 但独立于其代码路径(读的是落盘后的 DXF 文件,不是内存里的 doc)。
 */
function assertDimensionBlockRecolored(dxfPath: string, handle: string, expectedLayer: string): void {
  const { python } = locateSidecar();
  const script = `
import sys, ezdxf
doc = ezdxf.readfile(sys.argv[1])
handle, expected = sys.argv[2], sys.argv[3]
entity = doc.entitydb.get(handle)
assert entity is not None and entity.dxftype() == "DIMENSION", f"handle {handle} 找不到或不是 DIMENSION"
blk_name = entity.dxf.get("geometry", None)
assert blk_name and blk_name in doc.blocks, f"DIMENSION {handle} 缺图形块(geometry={blk_name})"
subs = list(doc.blocks.get(blk_name))
assert len(subs) > 0, f"图形块 {blk_name} 为空"
bad = [(s.dxftype(), s.dxf.get("layer", "")) for s in subs
       if s.dxf.get("layer", "") != "Defpoints" and s.dxf.get("layer", "") != expected]
assert not bad, f"块 {blk_name} 内仍有实体未挪到 {expected}: {bad}"
print("OK")
`;
  const out = execFileSync(python, ['-c', script, dxfPath, handle, expectedLayer], { encoding: 'utf8' });
  expect(out.trim()).toBe('OK');
}

describe.skipIf(!hasSidecar || !fs.existsSync(FIXTURE))('draft/sidecar: colorizeAudit(DXF 上色版)', () => {
  const client = new GeometryClient();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-audit-colorize-'));
  afterAll(async () => { await client.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  it('按桶挪层→颜色经 BYLAYER 传导;图例含护栏文案;坏 handle 单条失配不废整批', async () => {
    const s = await client.importModel(FIXTURE, 50e6);
    const r = await client.tessellate(s.modelId, path.join(tmp, 'm.glb'));
    const features = analyzeFeatures(r.faces);
    const gold = path.join(tmp, 'gold.dxf');
    fs.writeFileSync(gold, generateGoldDxf(features, { scale: 1 }));
    const annotated = path.join(tmp, 'annotated.dxf');
    await annotateDrawing(features, gold, annotated);

    const answers = extractAnswers(parseDxf(fs.readFileSync(annotated)));
    const report = auditConsistency(features, answers);
    const { assignments, legend } = buildAssignmentsAndLegend(report);
    expect(assignments.length).toBeGreaterThan(0); // 至少 matched 桶非空(自洽图)

    // ── 正常批:全部 handle 有效 ──
    const coloredPath = path.join(tmp, 'colored.dxf');
    const result = await colorizeAudit(annotated, coloredPath, assignments, legend);
    expect(result.errors).toHaveLength(0);
    expect(result.auditErrors).toBe(0);
    expect(result.colored).toBe(assignments.length);
    expect(result.outPath).toBe(coloredPath);

    const coloredDoc = parseDxf(fs.readFileSync(coloredPath));
    const byHandle = new Map(coloredDoc.entities.map((e) => [e.handle, e]));
    for (const a of assignments) {
      const entity = byHandle.get(a.handle);
      expect(entity, `handle ${a.handle} 应能在回读的 DXF 里找到`).toBeDefined();
      expect(entity!.layer).toBe(BUCKET_LAYER[a.bucket]);
    }
    // 图例:存在含护栏文案的 MTEXT——dxf-read.ts 不解 `\U+XXXX` 转义(非本任务
    // 范围,parseDxf 原样保留组码文本),源文件非 UTF-8 代码页时 ezdxf 会把非
    // ASCII 字符转义成 `\U+XXXX`(DXF 标准写法,真实 CAD 打开时按此解码显示),
    // 故这里手动解码后再断言,等价于真实软件的解读方式。
    const legendMtext = coloredDoc.entities.find(
      (e) => e.type === 'MTEXT' && decodeDxfUnicode(e.text).includes('需人工判读'),
    );
    expect(legendMtext).toBeDefined();

    // 块内断言:挑一个已挪层的 DIMENSION,验证其匿名图形块内全部非 Defpoints
    // 子实体(箭头 INSERT、尺寸文字 MTEXT)也落到了同一桶层——只挪 DIMENSION
    // 本体的旧实现在这里会红(块内子实体仍留在渲染烘焙层,如 CALIPER_DIMS)。
    const dimAssignment = firstNonLeaderAssignment(report);
    expect(dimAssignment, '自洽图应至少有一条非 leader 的挪层条目(diameter/linear/radius/angular 之一)').toBeDefined();
    assertDimensionBlockRecolored(coloredPath, dimAssignment!.handle, BUCKET_LAYER[dimAssignment!.bucket]);

    // ── 坏 handle 混入批:'DEADBEEF' 不存在,应计 1 条 errors,其余照色 ──
    const withBadHandle: ColorizeAssignment[] = [...assignments, { handle: 'DEADBEEF', bucket: 'unverifiable' }];
    const coloredPath2 = path.join(tmp, 'colored-bad.dxf');
    const result2 = await colorizeAudit(annotated, coloredPath2, withBadHandle, legend);
    expect(result2.errors).toHaveLength(1);
    expect(result2.errors[0].handle).toBe('DEADBEEF');
    expect(result2.colored).toBe(assignments.length);
    expect(result2.auditErrors).toBe(0);

    const coloredDoc2 = parseDxf(fs.readFileSync(coloredPath2));
    const byHandle2 = new Map(coloredDoc2.entities.map((e) => [e.handle, e]));
    for (const a of assignments) {
      const entity = byHandle2.get(a.handle);
      expect(entity!.layer).toBe(BUCKET_LAYER[a.bucket]);
    }
  }, 240_000);
});
