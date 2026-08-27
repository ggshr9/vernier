// HLR 基准编排:视图×算法矩阵逐格跑,worker 内耗时 + RPC 开销分开记账,
// 超时/失败记为一行结果(基准"红"是数据不是异常),经 onSessionLost 重导入续跑。
import fs from 'node:fs';
import path from 'node:path';
import type { GeometryClient } from '../../geometry/client.js';
import type { HlrViewDef, HlrProjectResult } from '../../geometry/protocol.js';
import { viewToSvg } from './svg.js';

export interface BenchRow {
  algo: 'exact' | 'poly';
  viewId: string;
  cutMs: number; meshMs: number; hlrMs: number; hideMs: number; extractMs: number; totalMs: number;
  rpcOverheadMs: number;
  edgeCount: number;
  sectionLoopCount: number;
  warnings: string[];
}

const f = (n: number) => (n < 0 ? '—' : n.toFixed(0));

export function toMarkdown(rows: BenchRow[]): string {
  const head = '| 视图 | 算法 | cut | mesh | hlr | hide | extract | total(worker) | rpc | 边数 | 警告 |';
  const sep = '|---|---|---|---|---|---|---|---|---|---|---|';
  const body = rows.map((r) =>
    `| ${r.viewId} | ${r.algo} | ${f(r.cutMs)} | ${f(r.meshMs)} | ${f(r.hlrMs)} | ${f(r.hideMs)} ` +
    `| ${f(r.extractMs)} | ${f(r.totalMs)} | ${f(r.rpcOverheadMs)} | ${r.edgeCount} ` +
    `| ${r.warnings.join(';') || '-'} |`);
  return [head, sep, ...body, '', '单位 ms。过关线:绿 exact≤60s/视图;黄 exact≤5min 且 poly≤10s;红 exact>5min 且 poly 不可用。'].join('\n');
}

export async function runHlrBench(
  client: GeometryClient,
  modelId: string,
  views: HlrViewDef[],
  algos: Array<'exact' | 'poly'>,
  outDir: string,
  timeoutMs = 600_000,
  onSessionLost?: () => Promise<string>,
): Promise<{ rows: BenchRow[]; markdown: string }> {
  fs.mkdirSync(outDir, { recursive: true });
  const rows: BenchRow[] = [];
  for (const algo of algos) {
    for (const def of views) {
      const t0 = performance.now();
      let res: HlrProjectResult;
      try {
        res = await client.hlrProject({ modelId, algo, views: [def] }, timeoutMs);
      } catch (err) {
        rows.push({
          algo, viewId: def.id, cutMs: -1, meshMs: -1, hlrMs: -1, hideMs: -1, extractMs: -1,
          totalMs: performance.now() - t0, rpcOverheadMs: -1, edgeCount: 0, sectionLoopCount: 0,
          warnings: [`失败/超时:${(err as Error).message}`],
        });
        // 超时已终止 worker,会话丢失;重导入才能续跑矩阵剩余格
        if (onSessionLost) modelId = await onSessionLost();
        continue;
      }
      const v = res.views[0];
      const wall = performance.now() - t0;
      rows.push({
        algo, viewId: def.id, ...v.timings,
        rpcOverheadMs: wall - v.timings.totalMs,
        edgeCount: v.edges.length, sectionLoopCount: v.sectionLoops.length,
        warnings: v.warnings,
      });
      fs.writeFileSync(path.join(outDir, `${def.id}-${algo}.svg`), viewToSvg(v));
    }
  }
  const markdown = toMarkdown(rows);
  fs.writeFileSync(path.join(outDir, 'bench.json'), JSON.stringify(rows, null, 2));
  fs.writeFileSync(path.join(outDir, 'bench.md'), markdown);
  return { rows, markdown };
}
