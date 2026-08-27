// [已弃用 / DEPRECATED] 闸门裁决(P1b 方案 B)已否决"注入组码 + 依赖 CAD REGEN
// 重建几何块"这条路径——正式标注写出改走 src/draft/sidecar.ts(Python/ezdxf 子
// 进程,gmsh/ccx 同款 sidecar 定位模式,ezdxf 正规 API 直写完整几何块,不依赖
// REGEN)。本文件保留不删,仅供既有评测器测试(dxf-dim.test.ts 等)回归用,
// 新增标注写出逻辑请勿再用此构造器。
//
// DXF DIMENSION / LEADER 构造器:每个构造器返回"实体组码文本"(不含组码 5/8——
// dxf-inject.ts 的 injectHandleAndLayer 会在注入时自动补句柄与图层)。
//
// 核心简化决策(照抄 task-3-brief 尾部说明):不写组码 2(匿名块名)。真实 AutoCAD
// 会为每个 DIMENSION 生成一个包含尺寸线/箭头/文字几何的匿名块并以组码 2 引用它;
// 我们的注入式写出不生成这个块,而是依赖 CAD 打开文件时 REGEN 重建标注图形。
// 这是否可靠由 Task 8 的 AutoCAD 硬门槛测试做最终裁决,这里只提供最小必需组码。
//
// 100 子类标记按真实 AutoCAD 输出的继承链完整给出(而非只给基类 AcDbDimension):
//   线性(水平/竖直,组码 50 = 转角)→ AcDbAlignedDimension → AcDbRotatedDimension
//   半径 → AcDbRadialDimension;角度(2 线)→ AcDb2LineAngularDimension
//   LEADER 本体 → AcDbLeader;MTEXT → AcDbMText
//
// 组码 42(实测值)一律留空,交给 CAD 打开时按当前几何重新计算;数值格式化
// (小数位/单位)不在这一层做,textOverride 由上层按需求写入。

type Pair = [number, string];

function n(v: number): string {
  return String(v);
}

function pairsToText(pairs: Pair[]): string {
  return pairs.map(([c, v]) => `${c}\n${v}`).join('\n');
}

/**
 * 组码 70(尺寸类型)+ 可选文字覆盖(组码 1)+ 样式(组码 3)+ defpoint(10/20)+
 * 文字中点(11/21)——DIMENSION 所有子类共用的前段字段,拼在各构造器里。
 */
function baseDimPairs(o: {
  defX: number; defY: number; textMidX: number; textMidY: number;
  dimType: number; style: string; textOverride?: string;
}): Pair[] {
  const pairs: Pair[] = [
    [0, 'DIMENSION'],
    [100, 'AcDbEntity'],
    [100, 'AcDbDimension'],
    [10, n(o.defX)], [20, n(o.defY)],
    [11, n(o.textMidX)], [21, n(o.textMidY)],
    [70, n(o.dimType)],
  ];
  if (o.textOverride !== undefined) pairs.push([1, o.textOverride]);
  pairs.push([3, o.style]);
  return pairs;
}

/**
 * 线性尺寸(AcDbRotatedDimension:水平/竖直都是"旋转线性尺寸"的特例,靠组码 50
 * 的转角区分——0=水平量 x 差,90=竖直量 y 差)。
 * defpoint(10/20)取尺寸线上的一点(水平时 x=x1、y=dimLineY;竖直时 x=dimLineX、y=y1),
 * 文字中点(11/21)取两界线中点在尺寸线上的投影,均为 CAD REGEN 时的默认参考位置。
 */
export function linearDim(o: {
  x1: number; y1: number; x2: number; y2: number;
  dimLineY?: number; dimLineX?: number; angle: 0 | 90;
  style: string; textOverride?: string;
}): string {
  const { x1, y1, x2, y2, angle, style, textOverride } = o;
  const defX = angle === 0 ? x1 : (o.dimLineX ?? x1);
  const defY = angle === 0 ? (o.dimLineY ?? y1) : y1;
  const textMidX = angle === 0 ? (x1 + x2) / 2 : (o.dimLineX ?? x1);
  const textMidY = angle === 0 ? (o.dimLineY ?? y1) : (y1 + y2) / 2;

  const pairs: Pair[] = [
    ...baseDimPairs({ defX, defY, textMidX, textMidY, dimType: 0, style, textOverride }),
    [100, 'AcDbAlignedDimension'],
    [13, n(x1)], [23, n(y1)],
    [14, n(x2)], [24, n(y2)],
    [100, 'AcDbRotatedDimension'],
    [50, n(angle)],
  ];
  return pairsToText(pairs);
}

/**
 * 剖视图上的直径标注:并非真正的 AcDbDiametricDimension,而是一个横跨直径的
 * **线性尺寸**、文字被覆盖为 "%%cNNN"(%%c = Ø 符号)。半剖/全剖视图里量出的
 * 是两条轮廓线之间的直线距离,用真正的直径标注(需要点在圆弧上)在剖视图里
 * 没有对应的圆弧可捕捉,所以工程图惯例是线性尺寸 + 手动文字覆盖。
 */
export function diameterDimOnSection(o: {
  xLeft: number; xRight: number; y: number; dimLineY: number; style: string; text: string;
}): string {
  return linearDim({
    x1: o.xLeft, y1: o.y, x2: o.xRight, y2: o.y,
    dimLineY: o.dimLineY, angle: 0, style: o.style, textOverride: o.text,
  });
}

/**
 * 半径标注(AcDbRadialDimension)。defpoint(10/20)= 圆心(尺寸线从圆心引出的参考点);
 * 组码 15/25 = 圆弧上的取点(px,py,即用户拾取半径方向的位置);
 * 组码 40(引线长度)留 0,交给 CAD 重算。
 */
export function radiusDim(o: {
  cx: number; cy: number; px: number; py: number; style: string; textOverride?: string;
}): string {
  const { cx, cy, px, py, style, textOverride } = o;
  const pairs: Pair[] = [
    ...baseDimPairs({ defX: cx, defY: cy, textMidX: px, textMidY: py, dimType: 4, style, textOverride }),
    [100, 'AcDbRadialDimension'],
    [15, n(px)], [25, n(py)],
    [40, '0'],
  ];
  return pairsToText(pairs);
}

/**
 * 角度标注(2 线角度,AcDb2LineAngularDimension)。[边研边改]:brief 只给出组码
 * 骨架(70=2,需要 13/23、14/24、15/25),未固定两根线端点/弧线定位点的具体映射;
 * 本实现采用的方案(留待 Task 8 AutoCAD 实测校验):
 *   - 13/23、14/24:第一条线的两个端点(x1a,y1a)(x1b,y1b)
 *   - 10/20、15/25:第二条线的两个端点(x2a,y2a)(x2b,y2b)——10/20 复用
 *     DIMENSION 通用 defpoint 字段,15/25 是该子类特有的"第二定义点"
 *   - 16/26:弧线定位点(角度尺寸圆弧应绘制经过的点,决定圆弧半径/位置)
 * 文字中点(11/21)默认取弧线定位点,同样只是 REGEN 前的占位参考值。
 */
export function angularDim(o: {
  x1a: number; y1a: number; x1b: number; y1b: number;
  x2a: number; y2a: number; x2b: number; y2b: number;
  arcX: number; arcY: number;
  style: string; textOverride?: string;
}): string {
  const pairs: Pair[] = [
    ...baseDimPairs({
      defX: o.x2a, defY: o.y2a, textMidX: o.arcX, textMidY: o.arcY,
      dimType: 2, style: o.style, textOverride: o.textOverride,
    }),
    [100, 'AcDb2LineAngularDimension'],
    [13, n(o.x1a)], [23, n(o.y1a)],
    [14, n(o.x1b)], [24, n(o.y1b)],
    [15, n(o.x2b)], [25, n(o.y2b)],
    [16, n(o.arcX)], [26, n(o.arcY)],
  ];
  return pairsToText(pairs);
}

/**
 * 引线 + 文字标注(LEADER + MTEXT 两个独立实体):LEADER 只画折线/箭头,文字内容
 * 由单独的 MTEXT 实体承载(不写组码 340 的硬引用——构造时两个实体尚未分配句柄,
 * 无法预先知道 MTEXT 的最终句柄;两者仅按位置靠近关联,这与不写组码 2 一样是
 * 注入式写出的简化假设)。
 *
 * 返回值是两段实体组码文本按 '\n' 直接拼接的结果:因为 MTEXT 文本本身以 "0\nMTEXT"
 * 开头,拼接处天然形成 "...\nLEADER段末尾\n0\nMTEXT..." 的接缝,即 brief 所说的
 * "用 '\n0\n' 连接"。调用方用 splitLeaderNote() 拆回两段独立文本喂给 injectEntities。
 */
export function leaderNote(o: {
  x: number; y: number; tx: number; ty: number; text: string; style: string;
}): string {
  const leader = pairsToText([
    [0, 'LEADER'],
    [100, 'AcDbEntity'],
    [100, 'AcDbLeader'],
    [3, o.style],
    [71, '1'], // 箭头开启
    [72, '0'], // 折线(非样条)
    [73, '0'], // 引线创建标志:0=带文字注释创建(注意 3 才是"无注释",勿混)
    [74, '0'],
    [75, '0'],
    [40, '3.5'], // 文字注释高度
    [76, '2'], // 顶点数
    [10, n(o.x)], [20, n(o.y)], [30, '0'],
    [10, n(o.tx)], [20, n(o.ty)], [30, '0'],
  ]);
  const mtext = pairsToText([
    [0, 'MTEXT'],
    [100, 'AcDbEntity'],
    [100, 'AcDbMText'],
    [10, n(o.tx)], [20, n(o.ty)], [30, '0'],
    [40, '3.5'],
    [71, '1'], // 附着点:左上
    [1, o.text],
  ]);
  return `${leader}\n${mtext}`;
}

/**
 * 拆分 leaderNote() 的组合返回值为两段独立实体文本(供 injectEntities(doc, [a, b], ...))。
 * 不用通用的 "\n0\n" 正则去猜边界——坐标值恰好为 0 时某一行内容就是字面 "0",
 * 与"新实体起始的组码 0"在文本上无法区分,通用正则会在错误位置切开。这里改用
 * MTEXT 类型名(在坐标数值里不可能出现)做唯一定位标记,精确且与坐标取值无关。
 */
export function splitLeaderNote(combined: string): [string, string] {
  const marker = '\n0\nMTEXT';
  const idx = combined.indexOf(marker);
  if (idx < 0) throw new Error('splitLeaderNote: 未找到 MTEXT 分段标记,输入可能不是 leaderNote() 的返回值');
  return [combined.slice(0, idx), combined.slice(idx + 1)];
}
