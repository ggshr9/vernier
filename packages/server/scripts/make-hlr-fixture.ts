// packages/server/scripts/make-hlr-fixture.ts
// 生成 CI 冒烟用合成台阶轴 STEP:Ø80×40 + Ø40×60 同轴叠放(轴=+Z,轴线过 (500,300,z),
// 故意偏离世界原点以覆盖投影器原点坐标帧回归),Ø16 通孔。
// 一次性运行:npx tsx scripts/make-hlr-fixture.ts(产物入库,勿手改)。
import fs from 'node:fs';
import path from 'node:path';
import { getOc } from '../src/geometry/occt-init.js';

const oc = await getOc();
const prog = () => new oc.Message_ProgressRange_1();
const zAxis = (z: number) =>
  new oc.gp_Ax2_2(new oc.gp_Pnt_3(500, 300, z), new oc.gp_Dir_4(0, 0, 1), new oc.gp_Dir_4(1, 0, 0));

const big = new oc.BRepPrimAPI_MakeCylinder_3(zAxis(0), 40, 40).Shape();
const small = new oc.BRepPrimAPI_MakeCylinder_3(zAxis(40), 20, 60).Shape();
const fuse = new oc.BRepAlgoAPI_Fuse_3(big, small, prog());
fuse.Build(prog());
if (!fuse.IsDone()) throw new Error('fuse 布尔失败');
const bore = new oc.BRepPrimAPI_MakeCylinder_3(zAxis(-5), 8, 110).Shape();
const cut = new oc.BRepAlgoAPI_Cut_3(fuse.Shape(), bore, prog());
cut.Build(prog());
if (!cut.IsDone()) throw new Error('cut 布尔失败');

const writer = new oc.STEPControl_Writer_1();
writer.Transfer(cut.Shape(), oc.STEPControl_StepModelType.STEPControl_AsIs, true, prog());
writer.Write('/fixture.step');
const out = path.join(process.cwd(), 'test/fixtures/hlr-stepped-shaft.step');
fs.writeFileSync(out, oc.FS.readFile('/fixture.step'));
console.log('written', out, fs.statSync(out).size, 'bytes');
process.exit(0);
