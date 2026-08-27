// HlrViewResult → SVG(原型验收用,非产品出图)。可见/轮廓=实线,隐藏=虚线,
// 剖面区域填 45° 等距剖面线(GB 简化:不追材料符号)。图面 y 向上,SVG y 向下,
// 统一以 y 取反输出。
import type { HlrViewResult, HlrEdge } from '../../geometry/protocol.js';

export interface SvgOptions {
  strokeWidth?: number;   // 默认视图长边的 0.2%
  hatchSpacing?: number;  // 默认视图短边 / 30
  margin?: number;        // 默认视图长边 5%
}

type Seg = [number, number, number, number];

// 45° 等距剖面线:把边界段旋到 -45° 系,水平扫描线与全体边界段求交,
// 交点按 x 排序后奇偶配对(even-odd,天然支持带孔区域),再旋回。
export function hatchLines(loops: number[][], spacing: number): Seg[] {
  const R = Math.SQRT1_2;
  const segs: Seg[] = [];
  let minW = Infinity, maxW = -Infinity;
  for (const loop of loops) {
    for (let i = 0; i + 3 < loop.length; i += 2) {
      const u0 = (loop[i] + loop[i + 1]) * R, w0 = (loop[i + 1] - loop[i]) * R;
      const u1 = (loop[i + 2] + loop[i + 3]) * R, w1 = (loop[i + 3] - loop[i + 2]) * R;
      segs.push([u0, w0, u1, w1]);
      minW = Math.min(minW, w0, w1); maxW = Math.max(maxW, w0, w1);
    }
  }
  const out: Seg[] = [];
  if (!segs.length || spacing <= 0) return out;
  for (let w = Math.ceil(minW / spacing) * spacing; w < maxW; w += spacing) {
    const xs: number[] = [];
    for (const [u0, w0, u1, w1] of segs) {
      // 半开区间规则:恰好过顶点的扫描线不被重复计数
      if ((w0 <= w && w1 > w) || (w1 <= w && w0 > w)) {
        xs.push(u0 + ((w - w0) / (w1 - w0)) * (u1 - u0));
      }
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      out.push([
        (xs[i] - w) * R, (xs[i] + w) * R,       // inv 旋转:u,w → x,y
        (xs[i + 1] - w) * R, (xs[i + 1] + w) * R,
      ]);
    }
  }
  return out;
}

function pathOf(e: Extract<HlrEdge, { kind: 'polyline' }>): string {
  let d = `M ${e.pts[0]} ${-e.pts[1]}`;
  for (let i = 2; i < e.pts.length; i += 2) d += ` L ${e.pts[i]} ${-e.pts[i + 1]}`;
  return d;
}

function circleOf(e: Extract<HlrEdge, { kind: 'circle' }>, attrs: string): string {
  const full = Math.abs(Math.abs(e.a1 - e.a0) - Math.PI * 2) < 1e-9;
  if (full) return `<circle cx="${e.c[0]}" cy="${-e.c[1]}" r="${e.r}" ${attrs}/>`;
  const px = (a: number) => e.c[0] + e.r * Math.cos(a);
  const py = (a: number) => e.c[1] + e.r * Math.sin(a);
  const large = Math.abs(e.a1 - e.a0) > Math.PI ? 1 : 0;
  const sweep = e.ccw ? 0 : 1;  // y 取反后旋向反转
  return `<path d="M ${px(e.a0)} ${-py(e.a0)} A ${e.r} ${e.r} 0 ${large} ${sweep} ` +
    `${px(e.a1)} ${-py(e.a1)}" ${attrs}/>`;
}

export function viewToSvg(view: HlrViewResult, opts: SvgOptions = {}): string {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const eat = (x: number, y: number) => {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  };
  for (const e of view.edges) {
    if (e.kind === 'circle') { eat(e.c[0] - e.r, e.c[1] - e.r); eat(e.c[0] + e.r, e.c[1] + e.r); }
    else for (let i = 0; i < e.pts.length; i += 2) eat(e.pts[i], e.pts[i + 1]);
  }
  for (const l of view.sectionLoops) for (let i = 0; i < l.length; i += 2) eat(l[i], l[i + 1]);
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 1; maxY = 1; }

  const w = maxX - minX, h = maxY - minY;
  const long = Math.max(w, h) || 1;
  const sw = opts.strokeWidth ?? long * 0.002;
  const spacing = opts.hatchSpacing ?? (Math.min(w, h) || 1) / 30;
  const m = opts.margin ?? long * 0.05;

  const groups: Record<string, string[]> = { visible: [], outline: [], hidden: [] };
  for (const e of view.edges) {
    const el = e.kind === 'circle'
      ? circleOf(e, 'fill="none"')
      : `<path d="${pathOf(e)}" fill="none"/>`;
    groups[e.cls].push(el);
  }
  const hatch = hatchLines(view.sectionLoops, spacing)
    .map(([x0, y0, x1, y1]) => `<line x1="${x0}" y1="${-y0}" x2="${x1}" y2="${-y1}"/>`);

  // y 取反后:图面 y∈[minY,maxY] → SVG y∈[-maxY,-minY]
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX - m} ${-maxY - m} ${w + 2 * m} ${h + 2 * m}">`,
    `<g class="hatch" stroke="#888" stroke-width="${sw * 0.5}">`, ...hatch, '</g>',
    `<g class="hidden" stroke="#555" stroke-width="${sw * 0.7}" stroke-dasharray="${sw * 6} ${sw * 3}">`,
    ...groups.hidden, '</g>',
    `<g class="visible" stroke="#000" stroke-width="${sw}">`, ...groups.visible, ...groups.outline, '</g>',
    '</svg>',
  ].join('\n');
}
