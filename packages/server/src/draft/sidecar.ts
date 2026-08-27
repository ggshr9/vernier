// ezdxf 写出 sidecar:标注写出不走 dxf-inject.ts/dxf-dim.ts 的组码注入(那条路径
// 靠 CAD 打开时 REGEN 重建标注几何块,闸门用真实 AutoCAD 硬门槛测试否决——
// 空 DIMENSION(缺几何块)在部分场景下不会被 REGEN 补全)。改走 Python/ezdxf 子
// 进程:定位模式抄 src/sim/solver-locator.ts(gmsh/ccx 的 which 探测),调用模式
// 抄 src/sim/gmsh.ts(spawn + 超时 + stderr 捕获 + 退出码判定)。
//
// 子进程契约(与 scripts/ezdxf_write.py 一一对应):
//   argv = [python, scriptPath, srcDxf, outPath]
//   stdin  = JSON { instrs, layer, dimStyle }
//   stdout(exit 0)= JSON { written, auditErrors, warnings }
//   非 0 退出码 → stderr 文本包进 CaliperError。

import { execFileSync, execSync, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CaliperError } from '../errors.js';

/**
 * 五类标注指令(dim-planner 的输出,权威接口——brief 定死,勿单方面扩改字段):
 * - linear:两点间线性尺寸(水平/竖直/任意角度皆可,angle 缺省 0)。
 * - diameter_linear:剖视直径惯例——几何仍是线性尺寸(两条界线间距离),
 *   文字覆盖成 "%%c<值>"(Ø<值>);text 必填(与 linear 的可选 text 区分)。
 *   angle?(P1c 孔组直径 bug 修复新增,同 linear 的 angle 字段用法):p1/p2 若不在
 *   水平线上(如孔组分布圆直径的弦可以是任意方向),必须显式传入弦的角度,
 *   否则 ezdxf add_linear_dim 缺省按 angle=0(水平投影)量测,任意方向的弦会被
 *   cos 投影腰斩——量出的 actual_measurement 与真实弦长/直径不符(见
 *   dim-planner.ts planHoleGroupDiameter 的调用处,真件实测全部孔组均因此
 *   量测值错)。
 * - radius:圆弧半径尺寸。
 * - angular:两条共顶点直线夹角;vertex 是公共顶点,line1End/line2End 各为
 *   另一端点。text 可选(P1c Task 4 新增,同 linear/radius 的可选文字覆盖惯例):
 *   缺省时 ezdxf 按几何自动量出角度作为显示文字;传入时按客户写法(如
 *   `{360/n}%%d`)显式覆盖——孔间距角是"构造角"(两射线方向由 dim-planner
 *   精确算出,不受 scale 影响,角度天然精确等于目标值),故省略 text 本也不会
 *   读出错误值,但显式传入更贴近客户图纸文字惯例,与其余四类"数值一律显式"
 *   的诚实铁律风格保持一致。
 * - leader:引线 + 文字注释(螺纹规格等非测量性说明),textPos 是文字插入点。
 */
export type AnnotationInstr =
  | { type: 'linear'; p1: [number, number]; p2: [number, number]; base: [number, number]; text?: string; angle?: number }
  | { type: 'diameter_linear'; p1: [number, number]; p2: [number, number]; base: [number, number]; text: string; angle?: number }
  | { type: 'radius'; center: [number, number]; radius: number; angle: number; text?: string }
  | { type: 'angular'; vertex: [number, number]; line1End: [number, number]; line2End: [number, number]; base: [number, number]; text?: string }
  | { type: 'leader'; vertices: [number, number][]; text: string; textPos: [number, number] };

export interface SidecarResult {
  written: number;
  auditErrors: number;
  outPath: string;
  /** dimStyle 回退等非致命提示(python 侧收集,如指定 dimStyle 在源文件里不存在)。 */
  warnings: string[];
}

const INSTALL_HINT = '安装 ezdxf:pip3 install ezdxf(或 uv pip install ezdxf);需要 Python 3';

/** 子进程默认超时:标注指令数通常是个位数到几十条,ezdxf 渲染很快,留足冗余。 */
const DEFAULT_TIMEOUT_MS = 60_000;

function which(cmd: string): string | null {
  try {
    const out = execSync(`which ${cmd}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * 定位可用的 python3 + ezdxf(gmsh/ccx 同款 sidecar 定位模式):
 * 1. `which python3` 探测可执行文件是否存在;
 * 2. `python3 -c "import ezdxf"` 探测库是否已安装。
 * 任一步失败即抛 E_SIDECAR_MISSING(suggestion 给安装命令)——不做静默降级,
 * 因为标注写出没有"降级"选项,缺 sidecar 就是不能写标注。
 */
export function locateSidecar(): { python: string } {
  const python = which('python3');
  if (!python) {
    throw new CaliperError(
      'E_SIDECAR_MISSING',
      '找不到 python3 可执行文件',
      `请安装 Python 3(如 brew install python3);${INSTALL_HINT}`,
    );
  }
  try {
    execFileSync(python, ['-c', 'import ezdxf'], {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'ignore'],
    });
  } catch {
    throw new CaliperError(
      'E_SIDECAR_MISSING',
      `python3(${python})缺少 ezdxf 库`,
      INSTALL_HINT,
    );
  }
  return { python };
}

// scripts/ 与 src/(或构建产物 dist/)同级:.../packages/server/{src,dist}/draft/sidecar.{ts,js}
// 各向上两级都落在 packages/server/,故 dev(tsx 跑 .ts)与生产(跑 dist/.js)共用同一相对路径。
function scriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, '..', '..', 'scripts', 'ezdxf_write.py');
}

/**
 * 调用 ezdxf sidecar,在 srcDxf 基础上写入 instrs 描述的标注,存到 outPath。
 * 数值/坐标全部由调用方(dim-planner)算好传入——sidecar 只管按 ezdxf 正规 API
 * 渲染几何,不做任何"识别"或推断。
 */
export async function writeAnnotations(
  srcDxf: string,
  outPath: string,
  instrs: AnnotationInstr[],
  opts: { layer: string; dimStyle: string },
): Promise<SidecarResult> {
  const { python } = locateSidecar();
  const script = scriptPath();

  return new Promise((resolve, reject) => {
    const child = spawn(python, [script, srcDxf, outPath], {
      timeout: DEFAULT_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });

    child.on('error', (err) => {
      reject(new CaliperError(
        'E_SIDECAR_MISSING',
        `无法启动 ezdxf 子进程:${err.message}`,
        INSTALL_HINT,
      ));
    });

    child.on('close', (code, signal) => {
      if (signal) {
        reject(new CaliperError(
          'E_INTERNAL',
          `ezdxf 子进程超过 ${DEFAULT_TIMEOUT_MS / 1000} 秒被终止(信号 ${signal})`,
          '标注指令数是否异常多?可分批写出后重试',
        ));
        return;
      }
      if (code !== 0) {
        const tail = (stderr.trim() || stdout.trim() || '(无输出)').split('\n').slice(-8).join('\n');
        reject(new CaliperError(
          'E_INTERNAL',
          `ezdxf 写出失败(退出码 ${code}):\n${tail}`,
          '检查标注指令坐标/文字是否合法,或源 DXF 是否可被 ezdxf 读取',
        ));
        return;
      }
      let parsed: { written: number; auditErrors: number; warnings?: string[] };
      try {
        parsed = JSON.parse(stdout.trim());
      } catch {
        reject(new CaliperError(
          'E_INTERNAL',
          `ezdxf 子进程未输出合法 JSON:${stdout.trim().slice(0, 500)}`,
          '这是程序缺陷,请报告并附 stdout/stderr',
        ));
        return;
      }
      resolve({
        written: parsed.written,
        auditErrors: parsed.auditErrors,
        outPath,
        warnings: parsed.warnings ?? [],
      });
    });

    child.stdin.write(JSON.stringify({ instrs, layer: opts.layer, dimStyle: opts.dimStyle }));
    child.stdin.end();
  });
}

export interface DimTextUpdate { handle: string; text: string }
export interface UpdateDimsResult {
  updated: number;
  errors: { handle: string; message: string }[];
  auditErrors: number;
  outPath: string;
  warnings: string[];
  renders: { handle: string; blockChanged: boolean }[];
}

/**
 * 按 handle 更新 DIMENSION 文字(人拍板的公差写回;spec: tolerance-advisor §2)。
 * 与 writeAnnotations 同款子进程协议(scripts/ezdxf_update_dims.py),互不触碰:
 * 单条 handle 失配(不存在/非 DIMENSION/渲染出错)计入 errors,不废整批
 * (由 python 侧保证),TS 侧只在批处理级失败(非 0 退出码/输出不可解析)才拒绝。
 */
export async function updateDimensionTexts(
  srcDxf: string,
  outPath: string,
  updates: DimTextUpdate[],
): Promise<UpdateDimsResult> {
  const { python } = locateSidecar();
  const script = path.join(path.dirname(scriptPath()), 'ezdxf_update_dims.py');

  return new Promise((resolve, reject) => {
    const child = spawn(python, [script, srcDxf, outPath], {
      timeout: DEFAULT_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });

    child.on('error', (err) => {
      reject(new CaliperError(
        'E_SIDECAR_MISSING',
        `无法启动 ezdxf 子进程:${err.message}`,
        INSTALL_HINT,
      ));
    });

    child.on('close', (code, signal) => {
      if (signal) {
        reject(new CaliperError(
          'E_INTERNAL',
          `ezdxf 子进程超过 ${DEFAULT_TIMEOUT_MS / 1000} 秒被终止(信号 ${signal})`,
          '更新条目数是否异常多?可分批写回后重试',
        ));
        return;
      }
      if (code !== 0) {
        const tail = (stderr.trim() || stdout.trim() || '(无输出)').split('\n').slice(-8).join('\n');
        reject(new CaliperError(
          'E_INTERNAL',
          `ezdxf_update_dims 写回失败(退出码 ${code}):\n${tail}`,
          '检查 handle/文字是否合法,或源 DXF 是否可被 ezdxf 读取',
        ));
        return;
      }
      let parsed: {
        updated: number;
        errors: { handle: string; message: string }[];
        auditErrors: number;
        warnings?: string[];
        renders?: { handle: string; blockChanged: boolean }[];
      };
      try {
        parsed = JSON.parse(stdout.trim());
      } catch {
        reject(new CaliperError(
          'E_INTERNAL',
          `ezdxf_update_dims 未输出合法 JSON:${stdout.trim().slice(0, 500)}`,
          '这是程序缺陷,请报告并附 stdout/stderr',
        ));
        return;
      }
      resolve({
        updated: parsed.updated,
        errors: parsed.errors,
        auditErrors: parsed.auditErrors,
        outPath,
        warnings: parsed.warnings ?? [],
        renders: parsed.renders ?? [],
      });
    });

    child.stdin.write(JSON.stringify({ updates }));
    child.stdin.end();
  });
}

/**
 * 审计结果 DXF 上色版(spec: 2026-07-09-caliper-audit-visualization-design.md)。
 * 桶→图层/ACI 色写死(与 SVG 报告图共享同一映射):
 *   drifted=AUDIT_DRIFTED(红1) / orphan=AUDIT_ORPHAN(橙30) / near=AUDIT_NEAR(黄2)
 *   / matched=AUDIT_MATCHED(绿3) / unverifiable=AUDIT_UNVERIFIABLE(灰8)。
 * ConsistencyReport 的六桶到此处 AuditBucket 的映射由调用方(consumer)负责——
 * modelOnly 桶无 handle(模型侧独有,图上没有对应实体),不参与挪层。
 */
export type AuditBucket = 'drifted' | 'orphan' | 'near' | 'matched' | 'unverifiable';
export interface ColorizeAssignment { handle: string; bucket: AuditBucket }
export interface ColorizeLegend { counts: Record<AuditBucket, number>; modelOnly?: number; note: string }
export interface ColorizeResult {
  colored: number;
  errors: { handle: string; message: string }[];
  auditErrors: number;
  outPath: string;
}

/**
 * 按 assignments 把每个 handle 对应的 DIMENSION/MTEXT 实体挪到桶对应的审计图层
 * (scripts/ezdxf_colorize_audit.py)。探针已验证:ezdxf 渲染出的 DIMENSION 图形
 * 块内子实体在层'0'且 BYLAYER——挪 DIMENSION 本体的层即可让整套图形块的颜色
 * 自动传导,不需要重渲染。单条 handle 失配(不存在/非 DIMENSION|MTEXT)计入
 * errors,不废整批(与 updateDimensionTexts 同款纪律,由 python 侧保证);
 * TS 侧只在批处理级失败(非 0 退出码/输出不可解析)才拒绝。
 */
/**
 * legend.note 是唯一的自由文本入口(counts 是纯数字,不需要检查)。ezdxf_colorize_
 * audit.py 的 escape_dxf_unicode 只转义真正的非 ASCII 字符(ord>0x7F),反斜杠/U/+
 * 这类 ASCII 字符原样透传——如果调用方传入的 note 本身就字面含有形如 `\U+00F8`
 * 的子串(例如误把已转义过的文本又传了一次,或手写文案时手滑敲了这个形态),
 * 这段字面文本会不加改动地写进 DXF,与 escape_dxf_unicode 生成的真转义序列在字节
 * 层面完全无法区分。真正出问题的是读:真实 CAD/ezdxf recover 复读该文件时,DXF
 * 的 `\U+XXXX` 解码器一视同仁地把这段字面子串当合法转义序列解码成单个字符,结果
 * 和调用方原意完全对不上——属于静默的语义错误(不报错,但图例文字面目全非)。
 * 宁可在源头拒绝并要求改写文案。
 */
const LITERAL_UNICODE_ESCAPE_RE = /\\U\+[0-9A-Fa-f]{4}/;

export async function colorizeAudit(
  srcDxf: string,
  outPath: string,
  assignments: ColorizeAssignment[],
  legend: ColorizeLegend,
): Promise<ColorizeResult> {
  if (LITERAL_UNICODE_ESCAPE_RE.test(legend.note)) {
    throw new CaliperError(
      'E_INTERNAL',
      'legend.note 含字面 \\U+ 形态子串,会被 ezdxf 复读误解码',
      '请改写文案',
    );
  }
  const { python } = locateSidecar();
  const script = path.join(path.dirname(scriptPath()), 'ezdxf_colorize_audit.py');

  return new Promise((resolve, reject) => {
    const child = spawn(python, [script, srcDxf, outPath], {
      timeout: DEFAULT_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });

    child.on('error', (err) => {
      reject(new CaliperError(
        'E_SIDECAR_MISSING',
        `无法启动 ezdxf 子进程:${err.message}`,
        INSTALL_HINT,
      ));
    });

    child.on('close', (code, signal) => {
      if (signal) {
        reject(new CaliperError(
          'E_INTERNAL',
          `ezdxf 子进程超过 ${DEFAULT_TIMEOUT_MS / 1000} 秒被终止(信号 ${signal})`,
          '标注条目数是否异常多?可分批上色后重试',
        ));
        return;
      }
      if (code !== 0) {
        const tail = (stderr.trim() || stdout.trim() || '(无输出)').split('\n').slice(-8).join('\n');
        reject(new CaliperError(
          'E_INTERNAL',
          `ezdxf_colorize_audit 上色失败(退出码 ${code}):\n${tail}`,
          '检查 handle/桶名是否合法,或源 DXF 是否可被 ezdxf 读取',
        ));
        return;
      }
      let parsed: {
        colored: number;
        errors: { handle: string; message: string }[];
        auditErrors: number;
      };
      try {
        parsed = JSON.parse(stdout.trim());
      } catch {
        reject(new CaliperError(
          'E_INTERNAL',
          `ezdxf_colorize_audit 未输出合法 JSON:${stdout.trim().slice(0, 500)}`,
          '这是程序缺陷,请报告并附 stdout/stderr',
        ));
        return;
      }
      resolve({
        colored: parsed.colored,
        errors: parsed.errors,
        auditErrors: parsed.auditErrors,
        outPath,
      });
    });

    child.stdin.write(JSON.stringify({ assignments, legend }));
    child.stdin.end();
  });
}
