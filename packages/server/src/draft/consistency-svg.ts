// 一致性审计报告 → SVG(spec: 2026-07-09-caliper-audit-visualization-design.md §2)。
// 纯函数,产 SVG 报告图(轻交付/贴汇报用)——与 sidecar.ts colorizeAudit 的 DXF 上色版
// 共享同一套桶→颜色映射,但两条产物各自渲染,互不依赖。
//
// 底图:doc.entities 里的 LINE/CIRCLE/ARC/LWPOLYLINE 画淡灰细线(y 取反 + viewBox
// 自适应,手法照 draft/hlr/svg.ts viewToSvg——那是第一个产品化过的 SVG 出图经验,
// 这里照抄坐标系换算,不重新发明)。
//
// 标记定位:ConsistencyReport 的 AuditedDim 目前只带 handle,不带坐标(featureAnchor
// 停留在 evaluator.ts 的 AnswerDim 上,consistency.ts 的 toAudited 没有搬运过来)——
// 本文件按 handle 反查 doc.entities 拿位置,不改 ConsistencyReport 结构(handle 是
// 唯一的桥):DIMENSION 用 ext1/ext2 中点(缺则回退 defX/defY),MTEXT 用 x/y。查不到
// 对应实体(handle 缺失,或指向的实体不是 DIMENSION/MTEXT)时该条目只计入摘要面板,
// 不画标记——不抛错(报告可能引用已被后续编辑删除的 handle,这不该让整张图渲染失败)。
import type { DxfDocument, DxfEntity } from './dxf-model.js';
import type { ConsistencyReport } from './consistency.js';
import type { AuditBucket } from './sidecar.js';

/**
 * 桶 → 颜色 hex(与 sidecar.ts BUCKET_LAYERS 的 DXF ACI 对应,两产物共享同一套语言,
 * 便于对照:drifted=红 ACI1 / orphan=橙 ACI30 / near=黄 ACI2 / matched=绿 ACI3 /
 * unverifiable=灰 ACI8)。modelOnly 无 handle,不在此列(不参与画标记,见文件头注释)。
 */
const BUCKET_COLOR: Record<AuditBucket, string> = {
  drifted: '#d32f2f',
  orphan: '#f57c00',
  near: '#fbc02d',
  matched: '#388e3c',
  unverifiable: '#9e9e9e',
};

/** 护栏文案(与 DXF 上色版图例共句,单一出口导出供 tools.ts 消费)。 */
export const GUARDRAIL_NOTE = '漂移结论只看红色(drifted);绿色(matched)=已核对吻合;橙色(orphan)≠必然漂移(词汇表边界),需人工判读。';

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function polylinePath(pts: [number, number][], closed: boolean): string {
  if (pts.length === 0) return '';
  let d = `M ${pts[0][0]} ${-pts[0][1]}`;
  for (let i = 1; i < pts.length; i++) d += ` L ${pts[i][0]} ${-pts[i][1]}`;
  if (closed) d += ' Z';
  return `<path d="${d}" fill="none"/>`;
}

/**
 * ARC 组码 50/51(a1/a2,角度制)在 DXF 里恒定义"a1→a2 沿 WCS 逆时针(CCW)"——
 * 与 hlr/svg.ts 的 HlrEdge 不同,这里没有显式 ccw 标志,直接按 DXF 规范恒为 CCW。
 * y 取反后 CCW 变 CW,对应 SVG sweep-flag=0(换算手法同 hlr/svg.ts circleOf 的
 * `e.ccw ? 0 : 1`)。span 用取模规整到 (0, 2π],避免 a2<a1(跨 0° 的弧,如 350°→10°)
 * 被误判成负数导致 large-arc-flag 算错。
 */
function arcPath(cx: number, cy: number, r: number, a1Deg: number, a2Deg: number): string {
  const a0 = (a1Deg * Math.PI) / 180;
  const a1 = (a2Deg * Math.PI) / 180;
  let span = a1 - a0;
  while (span <= 0) span += Math.PI * 2;
  const large = span > Math.PI ? 1 : 0;
  const px = (a: number) => cx + r * Math.cos(a);
  const py = (a: number) => cy + r * Math.sin(a);
  return `<path d="M ${px(a0)} ${-py(a0)} A ${r} ${r} 0 ${large} 0 ${px(a1)} ${-py(a1)}" fill="none"/>`;
}

/** DIMENSION 用 ext1/ext2 中点(仅 dimType 0/1 即线性标注,且两点都存在时),其余
 *  情形(含非线性 dimType 恰好带 ext1/ext2 的边界情况)回退 defX/defY——语义照
 *  evaluator.ts 的 featureAnchorOf,与匹配逻辑用同一套定位口径,避免展示图与
 *  评测器"锚点在哪"产生分歧。MTEXT 用 x/y。其余实体类型无法承载审计尺寸的位置,
 *  返回 undefined(调用方按"只计入面板"处理)。 */
function anchorOf(e: DxfEntity): [number, number] | undefined {
  if (e.type === 'DIMENSION') {
    if ((e.dimType === 0 || e.dimType === 1) && e.ext1 !== undefined && e.ext2 !== undefined) {
      return [(e.ext1[0] + e.ext2[0]) / 2, (e.ext1[1] + e.ext2[1]) / 2];
    }
    return [e.defX, e.defY];
  }
  if (e.type === 'MTEXT') return [e.x, e.y];
  return undefined;
}

interface MarkerEntry { handle?: string; bucket: AuditBucket; delta?: number }

/** 五桶(matched/drifted/nearMatches/orphans/unverifiable)摊平成待画的标记条目——
 *  modelOnly 桶没有 handle(3D 独有,图上无对应实体),不参与画标记。 */
function bucketEntries(report: ConsistencyReport): MarkerEntry[] {
  const out: MarkerEntry[] = [];
  for (const e of report.matched) out.push({ handle: e.dim.handle, bucket: 'matched' });
  for (const e of report.drifted) out.push({ handle: e.dim.handle, bucket: 'drifted', delta: e.delta });
  for (const e of report.nearMatches) out.push({ handle: e.dim.handle, bucket: 'near' });
  for (const e of report.orphans) out.push({ handle: e.dim.handle, bucket: 'orphan' });
  for (const e of report.unverifiable) out.push({ handle: e.dim.handle, bucket: 'unverifiable' });
  return out;
}

export function consistencyToSvg(doc: DxfDocument, report: ConsistencyReport): string {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const eat = (x: number, y: number) => {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  };

  // 底图:LINE/CIRCLE/ARC/LWPOLYLINE 淡灰细线,其余实体类型(TEXT/DIMENSION/MTEXT/
  // INSERT/UNKNOWN)不进底图(标注本体由下面的桶色标记表达,不重复画两遍)。
  const baseElements: string[] = [];
  const byHandle = new Map<string, DxfEntity>();
  for (const e of doc.entities) {
    if (e.handle) byHandle.set(e.handle, e);
    switch (e.type) {
      case 'LINE':
        eat(e.x1, e.y1); eat(e.x2, e.y2);
        baseElements.push(`<line x1="${e.x1}" y1="${-e.y1}" x2="${e.x2}" y2="${-e.y2}"/>`);
        break;
      case 'CIRCLE':
        eat(e.cx - e.r, e.cy - e.r); eat(e.cx + e.r, e.cy + e.r);
        baseElements.push(`<circle cx="${e.cx}" cy="${-e.cy}" r="${e.r}" fill="none"/>`);
        break;
      case 'ARC':
        eat(e.cx - e.r, e.cy - e.r); eat(e.cx + e.r, e.cy + e.r);
        baseElements.push(arcPath(e.cx, e.cy, e.r, e.a1, e.a2));
        break;
      case 'LWPOLYLINE':
        for (const [x, y] of e.pts) eat(x, y);
        baseElements.push(polylinePath(e.pts, e.closed));
        break;
      default:
        break;
    }
  }

  // 标记:按 handle 反查位置,查不到的条目只计入下面的摘要面板(不抛错、不占位)。
  const markers: { pos: [number, number]; bucket: AuditBucket; delta?: number }[] = [];
  for (const entry of bucketEntries(report)) {
    const e = entry.handle ? byHandle.get(entry.handle) : undefined;
    const pos = e ? anchorOf(e) : undefined;
    if (!pos) continue;
    eat(pos[0], pos[1]);
    markers.push({ pos, bucket: entry.bucket, delta: entry.delta });
  }

  // 空几何 + 空标记(如 doc 无可画实体、report 全空/handle 全查不到):按 hlr/svg.ts
  // 同款兜底给一个非退化的默认 viewBox,只出摘要面板。
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 100; maxY = 100; }

  const w = maxX - minX, h = maxY - minY;
  const long = Math.max(w, h) || 1;
  const m = long * 0.05;
  const strokeW = long * 0.001;
  const r = long * 0.006; // 标记=实心圆,r=bbox 长边 0.6%

  const markerElements = markers.map(({ pos: [x, y], bucket, delta }) => {
    const color = BUCKET_COLOR[bucket];
    let el = `<circle cx="${x}" cy="${-y}" r="${r}" fill="${color}"/>`;
    if (bucket === 'drifted' && delta !== undefined) {
      el += `<text x="${x + r * 1.5}" y="${-y}" fill="${color}" font-size="${r * 1.8}">Δ=${delta.toFixed(3)}</text>`;
    }
    return el;
  });

  // 摘要面板:六桶计数(去掉不参与画标记的 modelOnly 之外的桶,连同 modelOnly 一起
  // 报——面板是给人看的全貌,不受"能否定位"限制)+ matchRatio + 护栏句。
  //
  // 面板放图区右侧专用带(不再叠在图区内部——旧版固定 panelW=long*0.36、
  // fontSize=lineH*0.7 与实际文字宽度脱钩:窄长零件(long 很大但图本身窄)下面板
  // 字号被撑得比图还大导致撑爆 viewBox(F1);近方形/文字多的场景下固定宽度不够,
  // 长句被截断(F2);面板还叠在图区内部,可能遮挡几何/标记(F3))。现按每行文本
  // 估宽定 panelW,面板整体挪到 maxX 右侧的专用带,viewBox 把这条带也算进去,
  // 与几何/标记(都在图 bbox [minX,maxX]×[minY,maxY] 内)零重叠。
  const s = report.summary;
  const panelLines = [
    `matched: ${s.matched}`,
    `drifted: ${s.drifted}`,
    `nearMatches: ${s.nearMatches}`,
    `orphans: ${s.orphans}`,
    `unverifiable: ${s.unverifiable}`,
    `modelOnly: ${s.modelOnly}`,
    `matchRatio: ${s.matchRatio.toFixed(3)}`,
    GUARDRAIL_NOTE,
  ];
  // 每行估宽:非 ASCII(charCode>0x7F,CJK 等全角字符)记 1 单位(近似字宽=字号),
  // ASCII 记 0.55 单位(近似半角字符宽度)——按实际文字内容估宽,而非沿用与内容
  // 脱钩的固定 panelW。
  const lineUnits = (line: string): number => {
    let units = 0;
    for (const ch of line) units += ch.charCodeAt(0) > 0x7f ? 1 : 0.55;
    return units;
  };
  const panelFont = Math.max(long * 0.018, 2);
  const pad = long * 0.012;
  const lineH = panelFont * 1.5;
  const panelW = Math.max(...panelLines.map((line) => lineUnits(line) * panelFont)) + 2 * pad;
  const panelH = lineH * panelLines.length + pad * 2;
  const panelX = maxX + m;
  const panelY = -maxY - m;
  const panelRect = `<rect x="${panelX}" y="${panelY}" width="${panelW}" height="${panelH}" ` +
    `fill="#fff" fill-opacity="0.9" stroke="#333" stroke-width="${strokeW}"/>`;
  const panelTexts = panelLines.map((line, i) =>
    `<text x="${panelX + pad}" y="${panelY + pad + lineH * (i + 1)}" font-size="${panelFont}">${escapeXml(line)}</text>`);

  // y 取反后:图面 y∈[minY,maxY] → SVG y∈[-maxY,-minY](与 hlr/svg.ts 同一换算)。
  // viewBox 宽度把面板带(panelW + pad)算进去,原图区宽高(w+2m / h+2m)不受影响。
  // viewBox 高度同时覆盖图(h+2m)与面板(panelH+2*pad),取其大值(宽扁零件的面板不被裁)。
  const viewBoxHeight = Math.max(h + 2 * m, panelH + 2 * pad);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX - m} ${-maxY - m} ${w + 2 * m + panelW + pad} ${viewBoxHeight}">`,
    `<g class="base" stroke="#ccc" stroke-width="${strokeW}">`, ...baseElements, '</g>',
    `<g class="markers">`, ...markerElements, '</g>',
    `<g class="summary">`, panelRect, ...panelTexts, '</g>',
    '</svg>',
  ].join('\n');
}
