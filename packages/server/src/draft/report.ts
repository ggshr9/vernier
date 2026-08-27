// 图模审计报告导出:上色 DXF → PNG 预览图 + Word(.docx)报告。
//
// 分工与 sidecar.ts 一致——TS 侧只负责把已算好的审计结论组装成载荷,python 侧
// (scripts/report_export.py)只负责渲染/排版,不做任何判定。
//
// 诚实纪律:matplotlib / python-docx 属于**可选**依赖,缺了就少一种产物并在
// warnings 里说清怎么装,绝不产出空文件冒充成功;调用方据 png/docx 是否为 null
// 判断,不靠猜。
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CaliperError } from '../errors.js';
import { locateSidecar } from './sidecar.js';
import type { ConsistencyReport } from './consistency.js';

const DEFAULT_TIMEOUT_MS = 180_000;   // 渲染整张 A1 图纸比写标注慢,给足余量
const ORPHAN_LIST_LIMIT = 20;         // 无着落可能上百条,报告里只列前 N 条(数量以摘要表为准)
const MODEL_ONLY_LIST_LIMIT = 20;

export interface AuditReportRequest {
  /** 已按六桶上色的 DXF(colorizeAudit 的产物);渲染与插图都基于它。 */
  colorizedDxfPath: string;
  pngPath?: string;
  docxPath?: string;
  dpi?: number;
  title?: string;
  meta: Record<string, string>;
  report: ConsistencyReport;
  guardrail: string;
}

export interface AuditReportResult {
  png: string | null;
  docx: string | null;
  warnings: string[];
}

const BUCKET_META: { bucket: string; label: string; pick: (r: ConsistencyReport) => number; meaning: string }[] = [
  { bucket: 'matched', label: '吻合', pick: (r) => r.matched.length,
    meaning: '图上标注与 3D 真值逐条配对且数值一致' },
  { bucket: 'drifted', label: '漂移', pick: (r) => r.drifted.length,
    meaning: '能配上对但数值对不上——真正需要处理的不一致' },
  { bucket: 'near', label: '近似命中', pick: (r) => r.nearMatches.length,
    meaning: '配对候选来自派生几何(固有近似),不构成漂移证据,供人工判读' },
  { bucket: 'orphan', label: '无着落', pick: (r) => r.orphans.length,
    meaning: '模型侧找不到对应候选;多为审计词汇表外的尺寸类型,不等于图纸有错' },
  { bucket: 'unverifiable', label: '词汇表外', pick: (r) => r.unverifiable.length,
    meaning: '标注类型本身不在审计词汇表内(复合标注/引线等),无法核对' },
  { bucket: 'modelOnly', label: '模型独有', pick: (r) => r.modelOnly.length,
    meaning: '3D 上有这个特征但图纸没标——可能漏标,也可能有意省略' },
];

function scriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, '..', '..', 'scripts', 'report_export.py');
}

export async function exportAuditReport(req: AuditReportRequest): Promise<AuditReportResult> {
  if (!req.pngPath && !req.docxPath) {
    return { png: null, docx: null, warnings: ['未指定任何输出格式'] };
  }
  const { python } = locateSidecar();
  const r = req.report;

  const payload = {
    dxfPath: req.colorizedDxfPath,
    pngPath: req.pngPath ?? null,
    docxPath: req.docxPath ?? null,
    dpi: req.dpi ?? 200,
    title: req.title ?? '图模一致性审计报告',
    meta: req.meta,
    summary: BUCKET_META.map((b) => ({
      bucket: b.bucket, label: b.label, count: b.pick(r), meaning: b.meaning,
    })),
    drifted: r.drifted.map((d) => ({
      kind: d.dim.kind, handle: d.dim.handle ?? '', delta: d.delta, candidate: d.candidate.label,
    })),
    orphans: r.orphans.slice(0, ORPHAN_LIST_LIMIT).map((o) => ({
      kind: o.dim.kind,
      handle: o.dim.handle ?? '',
      nearest: o.nearest ? `最近候选 ${o.nearest.label}(Δ=${o.nearest.delta.toFixed(2)})` : '',
    })),
    modelOnly: r.modelOnly.slice(0, MODEL_ONLY_LIST_LIMIT).map((m) => ({
      kind: m.kind, label: m.label, value: m.value,
    })),
    guardrail: req.guardrail,
  };

  return new Promise((resolve, reject) => {
    const child = spawn(python, [scriptPath()], {
      timeout: DEFAULT_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });

    child.on('error', (err) => {
      reject(new CaliperError('E_SIDECAR_MISSING',
        `无法启动报告导出子进程:${err.message}`,
        '请确认 python3 可用;PNG 需 matplotlib,Word 需 python-docx'));
    });

    child.on('close', (code, signal) => {
      if (signal) {
        reject(new CaliperError('E_INTERNAL',
          `报告导出子进程超过 ${DEFAULT_TIMEOUT_MS / 1000} 秒被终止(信号 ${signal})`,
          '图纸实体数是否异常多?可降低 dpi 或只导 Word 后重试'));
        return;
      }
      if (code !== 0) {
        const tail = (stderr.trim() || stdout.trim() || '(无输出)').split('\n').slice(-8).join('\n');
        reject(new CaliperError('E_INTERNAL',
          `报告导出失败(退出码 ${code}):\n${tail}`,
          '检查上色 DXF 是否可被 ezdxf 读取,以及输出目录是否可写'));
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim()) as AuditReportResult;
        resolve({ png: parsed.png, docx: parsed.docx, warnings: parsed.warnings ?? [] });
      } catch {
        reject(new CaliperError('E_INTERNAL',
          `报告导出子进程未输出合法 JSON:${stdout.trim().slice(0, 500)}`,
          '这是程序缺陷,请报告并附 stdout/stderr'));
      }
    });

    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}
