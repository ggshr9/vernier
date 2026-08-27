// DrawingPrimitives → 几何 DXF(AC1015 ASCII,组码手拼——synthetic.ts 同款手法)。
// 只写几何:标注由 ezdxf sidecar 追加(方案 A 过了真实 AutoCAD 验收的唯一写出路径,
// 组码注入 DIMENSION 是被否决的回头路)。线型经图层 BYLAYER 生效。
import type { DrawingPrimitives, Prim } from './layout.js';

type Pair = [number, string];
function fmt(v: number): string { return Number(v.toFixed(6)).toString(); }
function mk(pairs: Pair[]): string {
  return pairs.map(([c, v]) => `${String(c).padStart(3)}\n${v}`).join('\n') + '\n';
}

const LAYERS = [
  { name: 'CALIPER_GEOM', ltype: 'CONTINUOUS', color: 7 },
  { name: 'CALIPER_HIDDEN', ltype: 'DASHED', color: 8 },
  { name: 'CALIPER_HATCH', ltype: 'CONTINUOUS', color: 8 },
  { name: 'CALIPER_CENTER', ltype: 'CENTER', color: 1 },
] as const;

// LTYPE 定义(GB 感观:虚线 12/3,点划线 20/5/5/5;73=段数,40=段长绝对值和)
const LTYPES: Pair[][] = [
  [[0, 'LTYPE'], [2, 'CONTINUOUS'], [70, '0'], [3, 'Solid line'], [72, '65'], [73, '0'], [40, '0']],
  [[0, 'LTYPE'], [2, 'DASHED'], [70, '0'], [3, '__ __ __'], [72, '65'], [73, '2'],
    [40, '15'], [49, '12'], [49, '-3']],
  [[0, 'LTYPE'], [2, 'CENTER'], [70, '0'], [3, '____ _ ____'], [72, '65'], [73, '4'],
    [40, '35'], [49, '20'], [49, '-5'], [49, '5'], [49, '-5']],
];

class Emitter {
  private handle = 0x100;
  readonly texts: string[] = [];
  private next(): string { return (this.handle++).toString(16).toUpperCase(); }
  get seed(): string { return this.handle.toString(16).toUpperCase(); }

  prim(p: Prim, layer: string): void {
    if (p.kind === 'circle') {
      this.texts.push(mk([[0, 'CIRCLE'], [5, this.next()], [8, layer],
        [10, fmt(p.c[0])], [20, fmt(p.c[1])], [40, fmt(p.r)]]).trim());
    } else if (p.kind === 'arc') {
      this.texts.push(mk([[0, 'ARC'], [5, this.next()], [8, layer],
        [10, fmt(p.c[0])], [20, fmt(p.c[1])], [40, fmt(p.r)],
        [50, fmt(((p.a0Deg % 360) + 360) % 360)], [51, fmt(((p.a1Deg % 360) + 360) % 360)]]).trim());
    } else if (p.kind === 'line') {
      this.texts.push(mk([[0, 'LINE'], [5, this.next()], [8, layer],
        [10, fmt(p.p0[0])], [20, fmt(p.p0[1])], [11, fmt(p.p1[0])], [21, fmt(p.p1[1])]]).trim());
    } else {
      const pairs: Pair[] = [[0, 'LWPOLYLINE'], [5, this.next()], [8, layer],
        // ezdxf 对缺 AcDbPolyline 子类标记的 LWPOLYLINE 判硬错误(synthetic.ts 同款补齐)
        [100, 'AcDbEntity'], [100, 'AcDbPolyline'],
        [90, String(p.pts.length / 2)], [70, p.closed ? '1' : '0']];
      for (let i = 0; i < p.pts.length; i += 2) pairs.push([10, fmt(p.pts[i])], [20, fmt(p.pts[i + 1])]);
      this.texts.push(mk(pairs).trim());
    }
  }
}

export function buildDrawingDxf(prims: DrawingPrimitives): Buffer {
  const em = new Emitter();
  const groups: [Prim[], string][] = [
    [prims.hatch, 'CALIPER_HATCH'],   // 剖面线先画(视觉在底层)
    [prims.center, 'CALIPER_CENTER'],
    [prims.hidden, 'CALIPER_HIDDEN'],
    [prims.solid, 'CALIPER_GEOM'],
  ];
  for (const [list, layer] of groups) for (const p of list) em.prim(p, layer);

  const layerRows: Pair[] = [];
  for (const l of LAYERS) {
    layerRows.push([0, 'LAYER'], [2, l.name], [70, '0'], [62, String(l.color)], [6, l.ltype]);
  }

  const ltypesFlat: Pair[] = [];
  for (const ltype of LTYPES) {
    for (const pair of ltype) ltypesFlat.push(pair);
  }

  const doc =
    mk([[0, 'SECTION'], [2, 'HEADER'],
      [9, '$ACADVER'], [1, 'AC1015'], [9, '$HANDSEED'], [5, em.seed], [0, 'ENDSEC']]) +
    mk([[0, 'SECTION'], [2, 'TABLES'],
      [0, 'TABLE'], [2, 'LTYPE'], ...ltypesFlat, [0, 'ENDTAB'],
      [0, 'TABLE'], [2, 'LAYER'],
      [0, 'LAYER'], [2, '0'], [70, '0'], [62, '7'], [6, 'CONTINUOUS'],
      ...layerRows, [0, 'ENDTAB'],
      [0, 'TABLE'], [2, 'DIMSTYLE'], [0, 'DIMSTYLE'], [2, 'ISO-25'], [70, '0'], [0, 'ENDTAB'],
      [0, 'ENDSEC']]) +
    mk([[0, 'SECTION'], [2, 'BLOCKS'], [0, 'ENDSEC']]) +
    mk([[0, 'SECTION'], [2, 'ENTITIES']]) +
    (em.texts.length ? em.texts.join('\n') + '\n' : '') +
    mk([[0, 'ENDSEC']]) + mk([[0, 'EOF']]);
  return Buffer.from(doc, 'ascii');
}
