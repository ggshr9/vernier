import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOc } from '../../src/geometry/occt-init.js';
import type { OpenCascadeInstance } from '../../src/geometry/occt-init.js';

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'generated');
fs.mkdirSync(outDir, { recursive: true });

function writeStep(oc: OpenCascadeInstance, shape: any, file: string) {
  const writer = new oc.STEPControl_Writer_1();
  writer.Transfer(shape, oc.STEPControl_StepModelType.STEPControl_AsIs, true,
    new oc.Message_ProgressRange_1());
  writer.Write('/out.step');
  fs.writeFileSync(path.join(outDir, file), oc.FS.readFile('/out.step'));
  oc.FS.unlink('/out.step');
}

function translated(oc: OpenCascadeInstance, shape: any, dx: number, dy: number, dz: number) {
  const trsf = new oc.gp_Trsf_1();
  trsf.SetTranslation_1(new oc.gp_Vec_4(dx, dy, dz));
  return new oc.BRepBuilderAPI_Transform_2(shape, trsf, true).Shape();
}

// ==================== 普适性套件(generality)公共小工具 ====================
// 供下方 7 类几何合成套件复用:轴沿 Z 的圆柱/圆锥段构造、布尔并/减、按
// (z,r) 定位圆边(供 BRepFilletAPI_MakeFillet 选边)。

/** 轴沿 Z、z∈[zStart,zEnd) 的圆柱(半径 r,高度自动算),已平移到位。 */
function cylZ(oc: OpenCascadeInstance, r: number, zStart: number, zEnd: number) {
  return translated(oc, new oc.BRepPrimAPI_MakeCylinder_1(r, zEnd - zStart).Shape(), 0, 0, zStart);
}

/** 轴沿 Z、z∈[zStart,zEnd) 的圆锥台(R1@zStart → R2@zEnd),已平移到位。
 * span=zEnd-zStart<5mm 时会被 semantics.ts buildStepsAndChamfers 的窄锥面
 * 倒角识别捕获(见 CHAMFER_MAX_SPAN);>=5mm 则保留为真实 'cone' StepSegment。 */
function coneZ(oc: OpenCascadeInstance, r1: number, r2: number, zStart: number, zEnd: number) {
  const axis = new oc.gp_Ax2_3(new oc.gp_Pnt_3(0, 0, zStart), new oc.gp_Dir_4(0, 0, 1));
  return new oc.BRepPrimAPI_MakeCone_3(axis, r1, r2, zEnd - zStart).Shape();
}

/** 依次 Fuse 一组共轴实体(与 flanged-shaft 现有造法一致的多段合并手段)。 */
function fuseAll(oc: OpenCascadeInstance, shapes: any[]) {
  let acc = shapes[0];
  for (let i = 1; i < shapes.length; i++) {
    acc = new oc.BRepAlgoAPI_Fuse_3(acc, shapes[i], new oc.Message_ProgressRange_1()).Shape();
  }
  return acc;
}

/** 沿 Z 轴打一个贯穿孔(圆柱 Cut),z 区间留足余量(调用方负责传比目标区间更宽的
 * [zStart,zEnd] 确保切透)。center=(cx,cy) 供孔组均布孔复用。 */
function cutCylZ(
  oc: OpenCascadeInstance,
  base: any,
  cx: number,
  cy: number,
  r: number,
  zStart: number,
  zEnd: number,
) {
  const axis = new oc.gp_Ax2_3(new oc.gp_Pnt_3(cx, cy, zStart), new oc.gp_Dir_4(0, 0, 1));
  const hole = new oc.BRepPrimAPI_MakeCylinder_3(axis, r, zEnd - zStart).Shape();
  return new oc.BRepAlgoAPI_Cut_3(base, hole, new oc.Message_ProgressRange_1()).Shape();
}

/** 在 shape 的边里找一条圆弧边,圆心 Z≈z、半径≈r(容差见默认参数)——供
 * BRepFilletAPI_MakeFillet.Add_2(radius, edge) 选边(圆角只能加在边上,不能
 * 像倒角那样退化成拿现成的圆锥台原语替代)。找不到时抛错(宁可造 fixture 时
 * 就崩,不要悄悄造出与预期不同的几何)。 */
function findCircularEdge(oc: OpenCascadeInstance, shape: any, z: number, r: number, ztol = 0.6, rtol = 0.6): any {
  const ex = new oc.TopExp_Explorer_2(shape, oc.TopAbs_ShapeEnum.TopAbs_EDGE, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
  for (; ex.More(); ex.Next()) {
    const edge = oc.TopoDS.Edge_1(ex.Current());
    const adaptor = new oc.BRepAdaptor_Curve_2(edge);
    if (adaptor.GetType() !== oc.GeomAbs_CurveType.GeomAbs_Circle) continue;
    const circ = adaptor.Circle();
    const loc = circ.Location();
    if (Math.abs(loc.Z() - z) < ztol && Math.abs(circ.Radius() - r) < rtol) return edge;
  }
  throw new Error(`findCircularEdge: 未找到 z≈${z} r≈${r} 的圆边`);
}

const oc = await getOc();

// 1. box 10×20×30:体积 6000,重心 (5,10,15)
const box = new oc.BRepPrimAPI_MakeBox_2(10, 20, 30).Shape();
writeStep(oc, box, 'box-10x20x30.step');

// 2. 带孔板 100×50×10,中心 Ø20 通孔
const plate = new oc.BRepPrimAPI_MakeBox_2(100, 50, 10).Shape();
const holeAxis = new oc.gp_Ax2_3(new oc.gp_Pnt_3(50, 25, -1), new oc.gp_Dir_4(0, 0, 1));
const hole = new oc.BRepPrimAPI_MakeCylinder_3(holeAxis, 10, 12).Shape();
const plateWithHole = new oc.BRepAlgoAPI_Cut_3(plate, hole, new oc.Message_ProgressRange_1()).Shape();
writeStep(oc, plateWithHole, 'plate-with-hole.step');

// 3. 干涉装配:A(0,0,0) 与 B(10,0,0) 均为 20 立方 → 交叠 10×20×20=4000;C(100,0,0) 无干涉
const cube = () => new oc.BRepPrimAPI_MakeBox_2(20, 20, 20).Shape();
const builder = new oc.BRep_Builder();
const compound = new oc.TopoDS_Compound();
builder.MakeCompound(compound);
builder.Add(compound, cube());
builder.Add(compound, translated(oc, cube(), 10, 0, 0));
builder.Add(compound, translated(oc, cube(), 100, 0, 0));
writeStep(oc, compound, 'overlap-assembly.step');

// 4. 开壳:单个 50×50 面(不封闭几何)
const facePoly = new oc.BRepBuilderAPI_MakePolygon_4(
  new oc.gp_Pnt_3(0, 0, 0), new oc.gp_Pnt_3(50, 0, 0),
  new oc.gp_Pnt_3(50, 50, 0), new oc.gp_Pnt_3(0, 50, 0), true);
const face = new oc.BRepBuilderAPI_MakeFace_15(facePoly.Wire(), true).Face();
writeStep(oc, face, 'open-shell.step');

// 5. 损坏文件
fs.writeFileSync(path.join(outDir, 'corrupt.step'), 'THIS IS NOT A STEP FILE\n');

// 6. box.stl(供 STL 导入测试;先 mesh 再写出)
new oc.BRepMesh_IncrementalMesh_2(box, 0.1, false, 0.5, false);
const stlWriter = new oc.StlAPI_Writer();
stlWriter.Write(box, '/out.stl', new oc.Message_ProgressRange_1());
fs.writeFileSync(path.join(outDir, 'box.stl'), oc.FS.readFile('/out.stl'));

// 7. 悬臂梁 100(x)×10(y)×4(z):I=53.333mm⁴, 固定 x=0 端面, 加载 x=100 端面
const cantilever = new oc.BRepPrimAPI_MakeBox_2(100, 10, 4).Shape();
writeStep(oc, cantilever, 'cantilever-100x10x4.step');

// 8. 台阶法兰轴(供 draft/semantics 特征深化测试):轴沿 Z,
//    Ø40×50(z:0-50) + Ø60×30(z:50-80) + 法兰 Ø120×15(z:80-95);
//    法兰上 6×Ø8.5 通孔均布于 Ø95 分布圆(半径 47.5,60°间隔)。
{
  const seg1 = new oc.BRepPrimAPI_MakeCylinder_1(20, 50).Shape();
  const seg2 = translated(oc, new oc.BRepPrimAPI_MakeCylinder_1(30, 30).Shape(), 0, 0, 50);
  const flange = translated(oc, new oc.BRepPrimAPI_MakeCylinder_1(60, 15).Shape(), 0, 0, 80);
  const fuse12 = new oc.BRepAlgoAPI_Fuse_3(seg1, seg2, new oc.Message_ProgressRange_1()).Shape();
  let shaft = new oc.BRepAlgoAPI_Fuse_3(fuse12, flange, new oc.Message_ProgressRange_1()).Shape();

  const boltCircleR = 47.5;
  const holeR = 8.5 / 2;
  for (let i = 0; i < 6; i++) {
    const theta = (i * 60 * Math.PI) / 180;
    const hx = boltCircleR * Math.cos(theta);
    const hy = boltCircleR * Math.sin(theta);
    // 孔从 z=75 打到 z=100,贯穿法兰(z:80-95)留足余量确保干净切透
    const holeAxis = new oc.gp_Ax2_3(new oc.gp_Pnt_3(hx, hy, 75), new oc.gp_Dir_4(0, 0, 1));
    const hole = new oc.BRepPrimAPI_MakeCylinder_3(holeAxis, holeR, 25).Shape();
    shaft = new oc.BRepAlgoAPI_Cut_3(shaft, hole, new oc.Message_ProgressRange_1()).Shape();
  }
  writeStep(oc, shaft, 'flanged-shaft.step');
}

// ============================================================================
// ==================== 普适性套件(test/draft/generality.test.ts 消费) ====================
// 7 类几何各自 stress 出图规则(方案 A)的一条不同规则,数值参数见各段注释里
// 的"预期"分析(与 test/draft/generality.test.ts 头注释的推导对应)。
// ============================================================================

// 9. 多台阶轴(gen-multistep-shaft.step):7 段不同直径同轴台阶,含一段短段
//    (z85-92,7mm,stress 链式长度密度),纯 cyl 段(无孔/倒角/圆角)—— 验证
//    diameter/length 两类规则在"段数远超 flanged-shaft(3 段)"时是否仍完整。
{
  const segs = [
    cylZ(oc, 25, 0, 18), // Ø50
    cylZ(oc, 18, 18, 30), // Ø36
    cylZ(oc, 30, 30, 52), // Ø60
    cylZ(oc, 14, 52, 60), // Ø28
    cylZ(oc, 22, 60, 85), // Ø44
    cylZ(oc, 10, 85, 92), // Ø20,短段(7mm)
    cylZ(oc, 33, 92, 115), // Ø66
  ];
  writeStep(oc, fuseAll(oc, segs), 'gen-multistep-shaft.step');
}

// 10. 真锥面回转体(gen-cone-part.step):两段真锥面(半锥角≈30°/60°,轴向跨度
//     20/15mm,均 >= CHAMFER_MAX_SPAN(5mm))夹在 3 段圆柱之间——stress 锥面被
//     正确排除(rStart≈rEnd 同值近似,归 excluded)而不误判为倒角(倒角只识别
//     span<5mm 的窄锥面);5 个直径量真值中 3 个 cyl 应标全,2 个 cone 应排除;
//     长度(steps∪bores 全部边界,含 cone 段)应标全(5 段:20/20/15/15/20)。
{
  const cylA = cylZ(oc, 20, 0, 20);
  const cone1 = coneZ(oc, 20, 31, 20, 40); // 半锥角 atan(11/20)≈29°
  const cylB = cylZ(oc, 33, 40, 55);
  const cone2 = coneZ(oc, 33, 59, 55, 70); // 半锥角 atan(26/15)≈60°
  const cylC = cylZ(oc, 63, 70, 90);
  writeStep(oc, fuseAll(oc, [cylA, cone1, cylB, cone2, cylC]), 'gen-cone-part.step');
}

// 11. 多孔组法兰(gen-multi-holegroup.step):同一法兰上 2 组不同 BCD/数量/孔径
//     的均布孔(6×Ø10.2@BCD80 + 12×Ø8.5@BCD120)——stress buildHoleGroups/
//     dim-planner 规则 3/3.5 是否天然支持多孔组并存(代码逐条读发现两处都是
//     for-of 全量遍历,无"只处理第一组"的硬编码,预期 completeness=1.0,
//     验证而非推翻这一判断)。
//     ★实测踩坑★:轴向视图只有 2 个同心圆(轴 Ø50 + 法兰 Ø150)时,
//     view-cluster.ts 的 AXIAL_MIN_CONCENTRIC=3 门槛判该视图为 'other' 而非
//     'axial'(孔组的小圆不同心,不计入"同心圆数"),导致整条 annotate 管线
//     E_VIEW_MATCH——与孔组本身是否多组无关,是"outer 台阶数<3"这个更前置
//     的分类门槛。加一段小台阶(Ø30 颈部)凑够 3 个同心圆,让分类通过,才能
//     测到本 fixture 真正想 stress 的"多孔组"这件事(该更前置的门槛本身另见
//     gen-degenerate-single 的发现,记入 generality-report.md)。
{
  const noseR = 15;
  const shaftR = 25;
  const flangeR = 75;
  const base = fuseAll(oc, [cylZ(oc, noseR, 0, 15), cylZ(oc, shaftR, 15, 40), cylZ(oc, flangeR, 40, 60)]);
  let flanged = base;
  // 组 1:6×Ø10.2,BCD80(半径 40)
  for (let i = 0; i < 6; i++) {
    const theta = (i * 60 * Math.PI) / 180;
    flanged = cutCylZ(oc, flanged, 40 * Math.cos(theta), 40 * Math.sin(theta), 10.2 / 2, 35, 65);
  }
  // 组 2:12×Ø8.5,BCD120(半径 60)
  for (let i = 0; i < 12; i++) {
    const theta = (i * 30 * Math.PI) / 180;
    flanged = cutCylZ(oc, flanged, 60 * Math.cos(theta), 60 * Math.sin(theta), 8.5 / 2, 35, 65);
  }
  writeStep(oc, flanged, 'gen-multi-holegroup.step');
}

// 12. 带台阶内孔的镗孔件(gen-bored-part.step):外轮廓 2 段台阶(Ø60→Ø44)+
//     内孔 2 段不同径贯穿(Ø20 段 z0-35,Ø12 段 z35-60,z35 处内孔缩径形成台阶
//     内孔)——stress bores 与 steps 并存时 isBore 判据、diameter/length 规则
//     是否覆盖内孔径(rule 1 用 steps∪bores,理论上应覆盖)。
{
  const outer = fuseAll(oc, [cylZ(oc, 30, 0, 30), cylZ(oc, 22, 30, 60)]);
  const bored1 = cutCylZ(oc, outer, 0, 0, 10, -5, 35); // Ø20 内孔,z0-35(留余量切透两端)
  const bored2 = cutCylZ(oc, bored1, 0, 0, 6, 30, 65); // Ø12 内孔,z35-60(与 bored1 重叠区间由更大孔径主导)
  writeStep(oc, bored2, 'gen-bored-part.step');
}

// 13. 三种倒角角度(gen-chamfer-angles.step):同轴四段圆柱间夹 3 个窄锥面
//     (span<5mm),角度精确 30°/45°/60°(相邻圆柱半径取倒角锥面的精确端值,
//     保证 buildStepsAndChamfers 借相邻 cylinder 精确半径反推角度不失真)——
//     stress dim-planner 规则 4 "仅标 45°" 的已知限制:semantics.ts 的倒角
//     识别区间是 [15°,75°](CHAMFER_ANGLE_MIN/MAX_DEG),简单集(feature-audit)
//     对 3 个倒角一视同仁全部纳入,但 dim-planner 规则 4 只对 45°±1° 生成
//     leader——预期 30°/60° 两个倒角 missing,completeness < 1.0(规则缺口,
//     非几何缺口,报告需点名)。
{
  const cylA = cylZ(oc, 20, 0, 15);
  const ch1 = coneZ(oc, 20, 23, 15, 18); // span3,Δr3 → 45.0°
  const cylB = cylZ(oc, 23, 18, 35);
  const ch2 = coneZ(oc, 23, 24.7321, 35, 38); // span3,Δr1.7321 → 30.0°
  const cylC = cylZ(oc, 24.7321, 38, 55);
  const ch3 = coneZ(oc, 24.7321, 28.1962, 55, 57); // span2,Δr3.4641 → 60.0°
  const cylD = cylZ(oc, 28.1962, 57, 75);
  writeStep(oc, fuseAll(oc, [cylA, ch1, cylB, ch2, cylC, ch3, cylD]), 'gen-chamfer-angles.step');
}

// 14. 多圆角半径(gen-fillet-radii.step):3 段台阶边界各加一个圆角,设计半径
//     3(小)/13(大)/11(大)——stress FILLET_MIN_RADIUS=5mm 门槛与"多圆角并存"
//     (flanged-shaft 无圆角,规则 5/圆角识别此前未被任何 e2e 覆盖,本例是该
//     路径的第一次端到端验证)。
//
//     ★实测踩坑(记入 generality.test.ts 报告"实现约束"节,属重要发现,非
//     本套件 bug)★:semantics.ts buildFillets 用 torus 面 extent 三向跨度
//     最小值/2 近似圆角半径,实测对本构造(90°象限圆角,从竖直切向到水平
//     切向)系统性算出恰为**真实设计半径的一半**(design 3/13/11 mm 分别
//     近似出 1.5/6.5/5.5mm——三个数据点误差比例一致,非偶然)。若设计半径
//     6/8(此前版本)会被折半到 3/4mm,双双跌破 5mm 门槛被误判"小圆角不标"
//     ——FILLET_MIN_RADIUS 阈值在真实 6/8mm 大圆角上判定错误(该标却因半径
//     近似 bug 判不该标),但因 feature-audit 的简单集真值与出图产物用的是
//     *同一个*近似值,两边自洽,不会在 completeness 上报出来(审计对这类
//     "系统性折算 bug"是盲的)。本套件故意选大到"即使被砍半也仍 ≥5mm 门槛"
//     的设计值(13/11 → 折半 6.5/5.5),让 completeness=1.0 的路径可正常
//     验证;报告另行点名"半径近似系统性打五折"这个独立发现。
{
  const cylA = cylZ(oc, 15, 0, 25);
  const cylB = cylZ(oc, 55, 25, 55);
  const cylC = cylZ(oc, 20, 55, 95);
  const cylD = cylZ(oc, 60, 95, 125);
  const base = fuseAll(oc, [cylA, cylB, cylC, cylD]);

  const e1 = findCircularEdge(oc, base, 25, 15); // R15→R55 边界,小圆角(设计 r=3)
  const e2 = findCircularEdge(oc, base, 55, 20); // R55→R20 边界,大圆角(设计 r=13)
  const e3 = findCircularEdge(oc, base, 95, 20); // R20→R60 边界,大圆角(设计 r=11)

  const filletMaker = new oc.BRepFilletAPI_MakeFillet(base, oc.ChFi3d_FilletShape.ChFi3d_Rational);
  filletMaker.Add_2(3, e1);
  filletMaker.Add_2(13, e2);
  filletMaker.Add_2(11, e3);
  filletMaker.Build(new oc.Message_ProgressRange_1());
  writeStep(oc, filletMaker.Shape(), 'gen-fillet-radii.step');
}

// 15. 边界情形(degenerate,2 个子文件):
//     15a gen-degenerate.step——相邻等直径台阶(cylA/cylB 均 Ø40,z0-20/20-21,
//     stress 布尔并是否把同径邻段合并掉、抑或残留一个"零信息"边界)+ 极短段
//     (cylC,0.6mm,z21-21.6,stress 短段是否仍被标)+ 尾段(cylD,常规长度)。
//     15b gen-degenerate-single.step——单一特征:仅一段圆柱、无任何台阶/孔/
//     倒角/圆角,stress "只有 1 个直径" 时 view-match 的 RANSAC 命中数下限
//     (MIN_HITS_ABS=2)是否结构性地让整条 annotate 管线直接失败(见
//     generality.test.ts 断言与报告)。
{
  const cylA = cylZ(oc, 20, 0, 20);
  const cylB = cylZ(oc, 20, 20, 21); // 与 cylA 同径,相邻
  const cylC = cylZ(oc, 35, 21, 21.6); // 极短段(0.6mm)
  const cylD = cylZ(oc, 15, 21.6, 50);
  writeStep(oc, fuseAll(oc, [cylA, cylB, cylC, cylD]), 'gen-degenerate.step');

  writeStep(oc, cylZ(oc, 25, 0, 40), 'gen-degenerate-single.step');
}

console.log('fixtures written to', outDir);
