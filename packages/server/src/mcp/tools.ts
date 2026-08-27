import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { GeometryClient } from '../geometry/client.js';
import type { ModelRegistry } from '../registry.js';
import type { CaliperConfig } from '../config.js';
import { CaliperError } from '../errors.js';
import { withSignedQuery } from '../auth/sign-url.js';
import { assertImportAllowed } from '../auth/import-guard.js';
import { loadMaterials, getMaterial } from '../materials/index.js';
import { StudyManager } from '../sim/study-manager.js';
import { studyDefSchema } from '../sim/study.js';
import {
  fingerprintOf, writeModelMeta, ensureModelSession, cleanupModelsDir, cleanupJobsDir,
  type ModelMeta,
} from '../persistence.js';
import { analyzeFeatures } from '../draft/semantics.js';
import { parseDxf } from '../draft/dxf-read.js';
import type { DxfEntity } from '../draft/dxf-model.js';
import { extractAnswers, compareAnnotations, parseDimText } from '../draft/evaluator.js';
import { annotateDrawing } from '../draft/annotate.js';
import { composeDrawing } from '../draft/hlr/compose.js';
import { buildHabitProfile, extractTolerances, extractTolerancesDetailed, resolveKind } from '../draft/tol/habits.js';
import { adviseTolerancesDetailed, type AdviceDim } from '../draft/tol/advise.js';
import { updateDimensionTexts, colorizeAudit, type AuditBucket, type ColorizeAssignment, type ColorizeLegend } from '../draft/sidecar.js';
import { computeFaceStress } from '../sim/face-stress.js';
import { auditConsistency } from '../draft/consistency.js';
import type { ConsistencyReport } from '../draft/consistency.js';
import { consistencyToSvg, GUARDRAIL_NOTE } from '../draft/consistency-svg.js';
import { exportAuditReport } from '../draft/report.js';

export interface ToolDeps {
  geo: GeometryClient;
  registry: ModelRegistry;
  config: CaliperConfig;
  studies: StudyManager;
  principal?: { sub: string; name: string };
}

const HONESTY = '结果用于快速工程验证,非认证计算。';

// 内置样例目录(仓库根 samples/):本文件位于 packages/server/{src|dist}/mcp/,上溯四级即仓库根。
// list_samples 从这里列样例,import_model 把它当【隐式允许根】——否则开了 CALIPER_IMPORT_ROOTS
// (限定为项目文件夹)后,样例路径全落在白名单外,"看看样例→导入"必被 E_IMPORT_FORBIDDEN 打死。
const SAMPLES_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../../samples');

// 工具返回值里带这个键 = 除 JSON 文本外再附一张图(MCP image 内容块),供支持的
// 客户端在对话里直接预览。键本身不进 JSON 文本(下面 rest 解构剥掉)。
const INLINE_IMAGE = '__inlineImage' as const;
interface InlineImage { data: string; mimeType: string }

const ok = (data: unknown) => {
  if (data && typeof data === 'object' && INLINE_IMAGE in data) {
    const { [INLINE_IMAGE]: img, ...rest } = data as Record<string, unknown> & { __inlineImage: InlineImage };
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(rest) },
        { type: 'image' as const, data: img.data, mimeType: img.mimeType },
      ],
    };
  }
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
};
const fail = (e: unknown) => {
  if (e instanceof z.ZodError) {
    const detail = e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    e = new CaliperError('E_INVALID_STUDY', `参数校验失败:${detail}`, '请检查入参字段与类型');
  }
  if (!(e instanceof CaliperError)) {
    console.error('[caliper] tool internal error:', e);
  }
  const err = e instanceof CaliperError
    ? e
    : new CaliperError('E_INTERNAL', `内部错误:${String(e)}`, '请重试;若持续出现请报告');
  return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(err.toJSON()) }] };
};
const wrap = (fn: (args: any) => Promise<unknown>) => async (args: any) => {
  try { return ok(await fn(args)); } catch (e) { return fail(e); }
};

function readDxfFileGuarded(filePath: string): Buffer {
  try {
    return fs.readFileSync(filePath);
  } catch {
    throw new CaliperError('E_FILE_NOT_FOUND', `找不到文件:${filePath}`, '请确认路径是否正确');
  }
}

function record(deps: ToolDeps, modelId: string) {
  const rec = deps.registry.get(modelId);
  if (!rec) {
    throw new CaliperError('E_MODEL_NOT_FOUND',
      `模型 ${modelId} 不存在(可能因内核重启丢失)`, '请重新 import_model');
  }
  return rec;
}

// 审计上色版护栏文案(与 SVG 报告图共享同一句,由 consistency-svg.ts 导出单一出口)。
// colorizeAudit 内部会校验其不含字面 `\U+XXXX` 子串。

/**
 * ConsistencyReport 六桶 → colorizeAudit 的 assignments/legend(modelOnly 无
 * handle,不参与挪层——见 sidecar.ts AuditBucket 注释)。
 */
function buildColorizeInput(report: ConsistencyReport): { assignments: ColorizeAssignment[]; legend: ColorizeLegend } {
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

type DimensionEntity = Extract<DxfEntity, { type: 'DIMENSION' }>;

/**
 * DIMENSION → AdviceDim(供 advise_tolerances 消费)。kind 判定复用
 * draft/tol/habits.ts 的 resolveKind(与习惯提取同一套修正逻辑,产品路径与
 * 评测路径口径对齐——resolveKind 会把 raw 中任意位置出现 %%c/Ø/\U+2205 的
 * 标注归 diameter,不只查开头前缀),兜底基准 kind 额外识别 R 前缀(半径)
 * ——evaluator 侧 R 前缀只影响 parseDimText 剥值,不改 kind(半径 DIMENSION
 * 的 dimType 本身已是 4),但此处独立判定以防未来 dimType 缺失/异常时仍能
 * 从文字兜底识别,其余情况落到 dimType switch 兜底。nominal 取不到值(既无
 * textOverride 数值也无 measurement)→ 返回 null,调用方跳过该条。
 */
function dimToAdvice(e: DimensionEntity): AdviceDim | null {
  const nominal = parseDimText(e.textOverride) ?? e.measurement;
  if (nominal === null || nominal === undefined) return null;
  const text = e.textOverride.trim();
  let baseKind: string;
  if (/^R\d/.test(text)) {
    baseKind = 'radius';
  } else {
    switch (e.dimType) {
      case 0:
      case 1:
        baseKind = 'linear';
        break;
      case 3:
        baseKind = 'diameter';
        break;
      case 4:
        baseKind = 'radius';
        break;
      case 2:
      case 5:
        baseKind = 'angular';
        break;
      default:
        baseKind = 'linear';
    }
  }
  const kind = resolveKind(baseKind, text);
  return { kind, nominal, handle: e.handle };
}

export function buildMcpServer(deps: ToolDeps): McpServer {
  const server = new McpServer({ name: 'caliper', version: '0.1.0' });
  const { geo, registry, config } = deps;

  // 内置样例清单:用户说"看看样例/试试样例/有没有 demo 模型"时,agent 先调它拿
  // 可直接喂给 import_model 的绝对路径——没有这个工具,agent 无从得知样例存在。
  server.registerTool('list_samples', {
    description:
      '列出内置样例模型(纯合成件,单位 mm),返回可直接传给 import_model 的绝对路径与试玩建议。' +
      '用户提到"样例/示例/demo 模型/随便找个零件试试"时先调用本工具。',
    inputSchema: {},
  }, wrap(async () => {
    const samplesDir = SAMPLES_DIR;
    if (!fs.existsSync(samplesDir)) {
      throw new CaliperError('E_FILE_NOT_FOUND',
        `样例目录不存在:${samplesDir}`, '请确认部署包含仓库根的 samples/ 目录');
    }
    const KNOWN: Record<string, { title: string; tips: string }> = {
      'stepped-shaft.step': {
        title: '台阶轴(入门):Ø80+Ø40 同轴,Ø16 通孔',
        tips: '试:导入后 list_drawing_features 看特征;measure 量孔径;mass_properties 用 45钢 算重量',
      },
      'flange-two-hole-groups.step': {
        title: '双孔组法兰盘(进阶):Ø150 法兰,6×M12@BCD80 + 12×M10@BCD120',
        tips: '试:list_drawing_features 会识别两组孔并反推螺纹规格;show_in_panel 后在 Inspector 点孔组 chip 高亮',
      },
    };
    const samples = fs.readdirSync(samplesDir)
      .filter((f) => f.toLowerCase().endsWith('.step'))
      .map((f) => ({
        file: f,
        path: path.join(samplesDir, f),
        ...(KNOWN[f] ?? { title: '合成样例', tips: '导入后 list_drawing_features 看特征' }),
      }));
    return { samples, note: '均为合成件,可自由导入试玩;真实模型同样走 import_model(绝对路径)。' };
  }));

  server.registerTool('import_model', {
    description:
      `导入 STEP/STL 模型,返回摘要与 3D 面板可加载的 meshUrl。上限 50MB。` +
      `没有现成文件时可先调 list_samples 拿内置样例路径。` +
      `导入本身不会出现在 3D 面板——用户想"看"模型时,紧接着调 show_in_panel(model_id)。${HONESTY}`,
    inputSchema: { path: z.string().describe('模型文件的绝对路径') },
  }, wrap(async ({ path: filePath }) => {
    // 限制模式下把内置样例目录并入允许根(否则 list_samples 的路径被白名单挡死);
    // 返回值 = 后续读取应使用的【已解析真实路径】,消除校验/读取二次解析的 TOCTOU 窗口。
    const effectiveRoots = config.importRoots.length > 0
      ? [...config.importRoots, SAMPLES_DIR]
      : config.importRoots;
    const readPath = assertImportAllowed(filePath, effectiveRoots);
    const summary = await geo.importModel(readPath, config.maxImportBytes, undefined, config.maxSessions);
    const glbPath = path.join(config.dataDir, 'models', summary.modelId, 'mesh.glb');
    const tess = await geo.tessellate(summary.modelId, glbPath);
    const meta: ModelMeta = {
      modelId: summary.modelId,
      sourcePath: filePath,
      sourceFingerprint: fingerprintOf(readPath),
      summary,
      faces: tess.faces,
      ...(deps.principal ? { owner: deps.principal.sub } : {}),
    };
    writeModelMeta(config.dataDir, meta);
    registry.set(summary.modelId, { summary, faces: tess.faces, glbPath, meta });
    for (const id of cleanupModelsDir(config.dataDir, config.maxModelsOnDisk)) registry.delete(id);
    const faceStats: Record<string, number> = {};
    for (const f of tess.faces) faceStats[f.surface] = (faceStats[f.surface] ?? 0) + 1;
    return {
      ...summary,
      meshUrl: withSignedQuery(`${config.publicBaseUrl}/models/${summary.modelId}/mesh.glb`, summary.modelId, config.jwtSecret),
      faceStats,
      ...(deps.principal ? { owner: deps.principal.sub } : {}),
    };
  }));

  server.registerTool('list_parts', {
    description: '列出模型的零件树。',
    inputSchema: { model_id: z.string() },
  }, wrap(async ({ model_id }) => record(deps, model_id).summary.parts));

  server.registerTool('list_faces', {
    description:
      '列出模型的面元数据(faceId/曲面类型/面积/质心/圆柱面直径与轴向),' +
      '用于根据用户的语言描述定位面,如"底部两个 Ø8 孔"。可按 surface 过滤。',
    inputSchema: {
      model_id: z.string(),
      surface: z.enum(['plane', 'cylinder', 'cone', 'sphere', 'torus', 'other']).optional(),
    },
  }, wrap(async ({ model_id, surface }) => {
    const faces = record(deps, model_id).faces;
    return surface ? faces.filter((f) => f.surface === surface) : faces;
  }));

  server.registerTool('measure', {
    description: `测量:distance(两面最小距离)/ hole_diameter(圆柱面直径)/ bbox(包围盒)。单位 mm。${HONESTY}`,
    inputSchema: {
      model_id: z.string(),
      kind: z.enum(['distance', 'hole_diameter', 'bbox']),
      face_id_a: z.number().int().optional(),
      face_id_b: z.number().int().optional(),
      face_id: z.number().int().optional(),
    },
  }, wrap(async ({ model_id, kind, face_id_a, face_id_b, face_id }) => {
    const rec = record(deps, model_id);
    if (kind === 'bbox') return rec.summary.bbox;
    if (kind === 'hole_diameter') {
      if (face_id === undefined) throw new CaliperError('E_FACE_NOT_FOUND', 'hole_diameter 需要 face_id', '请提供圆柱面(孔壁)的 faceId');
      const f = rec.faces.find((x) => x.faceId === face_id);
      if (!f) throw new CaliperError('E_FACE_NOT_FOUND', `面 ${face_id} 不存在`, '请用 list_faces 查看有效 faceId');
      if (f.surface !== 'cylinder' || f.diameter === undefined) {
        throw new CaliperError('E_FACE_NOT_FOUND', `面 ${face_id} 不是圆柱面,无直径可测`, '请选择圆柱面(孔壁)');
      }
      return { diameter: f.diameter, axis: f.axis };
    }
    if (face_id_a === undefined || face_id_b === undefined) {
      throw new CaliperError('E_FACE_NOT_FOUND', 'distance 需要 face_id_a 和 face_id_b', '请提供两个面的 faceId');
    }
    await ensureModelSession(geo, registry, config, model_id);
    return { value: await geo.measureDistance(model_id, face_id_a, face_id_b) };
  }));

  server.registerTool('mass_properties', {
    description:
      `体积 volume(mm³)/重心 centroid(mm)/质量 mass(**克**,大件请自行换算 kg)。质量需给 density(g/cm³)或内置材料名 material(与 density 二选一)。${HONESTY}`,
    inputSchema: {
      model_id: z.string(),
      density: z.number().positive().optional(),
      material: z.string().optional(),
    },
  }, wrap(async ({ model_id, density, material }) => {
    record(deps, model_id); // 校验存在性,错误信息更友好
    if (material !== undefined && density !== undefined) {
      throw new CaliperError('E_INVALID_STUDY', 'material 与 density 只能二选一', '给材料名则密度自动查库');
    }
    const resolved = material !== undefined ? getMaterial(material) : undefined;
    const d = resolved ? resolved.density : density;
    await ensureModelSession(geo, registry, config, model_id);
    const result = await geo.massProperties(model_id, d);
    return resolved ? { ...result, material: resolved.name } : result;
  }));

  server.registerTool('check_interference', {
    description: `零件两两干涉检查,返回干涉对与交叠体积(mm³)。${HONESTY}`,
    inputSchema: { model_id: z.string() },
  }, wrap(async ({ model_id }) => {
    const rec = record(deps, model_id);
    await ensureModelSession(geo, registry, config, model_id);
    const pairs = await geo.checkInterference(model_id);
    return pairs.map((p) => ({
      ...p,
      partAName: rec.summary.parts[p.partA]?.name,
      partBName: rec.summary.parts[p.partB]?.name,
    }));
  }));

  server.registerTool('list_materials', {
    description: '列出内置材料库(约21种常用金属/塑料):E(MPa)/泊松比/密度(g/cm³)/屈服强度(MPa)。',
    inputSchema: {},
  }, wrap(async () => loadMaterials()));

  server.registerTool('create_study', {
    description: '创建线性静力分析:指定材料(list_materials 查询)、固定面与载荷面(faceId 来自 list_faces 或面板点选)、合力(N, 全局坐标)。' + HONESTY,
    // 单一权威:inputSchema 直接取 studyDefSchema.shape,handler 内 parse 兜底防漂移
    inputSchema: studyDefSchema.shape,
  }, wrap(async (args) => {
    const rec = deps.studies.create(studyDefSchema.parse(args));
    for (const id of cleanupJobsDir(config.dataDir, config.maxJobsOnDisk)) deps.studies.remove(id);
    return { id: rec.id, status: rec.status };
  }));

  server.registerTool('run_study', {
    description: '将已创建的分析加入队列执行(串行, 一次一个)。用 get_study_results 轮询进度。',
    inputSchema: { study_id: z.string() },
  }, wrap(async ({ study_id }) => {
    const rec = deps.studies.run(study_id);
    return { id: rec.id, status: rec.status };
  }));

  server.registerTool('get_study_results', {
    description: '查询分析状态与结果(最大 von Mises/最大位移/安全系数 + 假设声明)。' + HONESTY,
    inputSchema: { study_id: z.string() },
  }, wrap(async ({ study_id }) => {
    const rec = deps.studies.get(study_id);
    if (!rec.result || !config.jwtSecret) return rec;
    return { ...rec, result: {
      ...rec.result,
      resultUrl: withSignedQuery(rec.result.resultUrl, rec.id, config.jwtSecret),
      overlayUrl: withSignedQuery(rec.result.overlayUrl, rec.id, config.jwtSecret),
    } };
  }));

  server.registerTool('list_drawing_features', {
    description:
      '出图特征清单:回转轴、沿轴台阶序列(外轮廓/内孔分列)、均布孔组(含按底孔直径' +
      '推测的可能螺纹规格 threadSpec)、倒角、圆角,计数与逐条清单(保留 faceId,可与 ' +
      'list_faces/measure 联用定位到具体面)。特征清单供出图标注/仿真讨论参考,' +
      'threadSpec 是几何推测(纯孔径匹配 GB 粗牙螺纹底孔表),不是实测的螺纹事实。',
    inputSchema: { model_id: z.string() },
  }, wrap(async ({ model_id }) => {
    await ensureModelSession(geo, registry, config, model_id);
    const rec = record(deps, model_id);
    const report = analyzeFeatures(rec.faces);
    return {
      revolution: report.revolution,
      counts: {
        steps: report.steps.length,
        bores: report.bores.length,
        holeGroups: report.holeGroups.length,
        chamfers: report.chamfers.length,
        fillets: report.fillets.length,
      },
      steps: report.steps,
      bores: report.bores,
      holeGroups: report.holeGroups,
      chamfers: report.chamfers,
      fillets: report.fillets,
    };
  }));

  server.registerTool('show_in_panel', {
    description:
      '把已导入的模型推送到宿主 viewer 的 3D 面板显示——用于无面板的宿主' +
      '(如 CLI agent)驱动 caliper 时,仍能在 viewer 面板看到 3D 云图。' +
      '内部 PUT 模型的 meshUrl 到 `${viewerUrl}/api/viewer3d/model`(viewerUrl 由 ' +
      'CALIPER_VIEWER_URL 配置,默认 http://localhost:5174)。viewer 未运行时报 E_VIEWER_UNREACHABLE。',
    inputSchema: {
      model_id: z.string(),
      title: z.string().optional().describe('3D 面板标题,缺省用模型文件名'),
    },
  }, wrap(async ({ model_id, title }) => {
    const rec = record(deps, model_id);
    if (!fs.existsSync(rec.glbPath)) {
      throw new CaliperError('E_MODEL_STALE',
        `模型 ${model_id} 的网格文件已丢失`, '请重新 import_model');
    }
    const meshUrl = withSignedQuery(`${config.publicBaseUrl}/models/${model_id}/mesh.glb`, model_id, config.jwtSecret);
    const body = { meshUrl, title: title ?? rec.summary.fileName, modelId: model_id };
    let res: Response;
    try {
      res = await fetch(`${config.viewerUrl}/api/viewer3d/model`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw new CaliperError('E_VIEWER_UNREACHABLE',
        `无法连接 3D 面板(${config.viewerUrl}):${String(e)}`,
        '请确认 viewer 正在运行,或用 CALIPER_VIEWER_URL 指定正确地址');
    }
    if (!res.ok) {
      throw new CaliperError('E_VIEWER_UNREACHABLE',
        `3D 面板拒绝了推送(HTTP ${res.status})`,
        '请确认 viewer 的 /api/viewer3d/model 端点可用且版本匹配');
    }
    return { ok: true, meshUrl, viewerUrl: config.viewerUrl, title: body.title };
  }));

  server.registerTool('highlight_faces', {
    description:
      '在宿主 3D 面板里高亮指定的面——把用户的语言/工具结论落到模型上"指出来"。' +
      'face_ids 直接取自 list_faces、list_drawing_features(holeGroups[].faceIds / ' +
      'steps[].faceId / chamfers[].faceId / fillets[].faceId)或 audit_drawing_consistency ' +
      '(漂移条目的候选 faceId),传空数组=清空高亮。用户说"哪个孔组""在哪""指给我看"' +
      '"把这几个面亮出来"时用本工具,不要只用文字描述位置。' +
      '内部 POST 到 `${viewerUrl}/api/viewer3d/selection`;需先 show_in_panel 把模型推上面板' +
      '(面板当前不是这个模型时返回 warning,高亮仍会下发)。viewer 未运行时报 E_VIEWER_UNREACHABLE。',
    inputSchema: {
      model_id: z.string(),
      face_ids: z.array(z.number().int().nonnegative()).describe('要高亮的 faceId 列表;空数组=清空高亮'),
    },
  }, wrap(async ({ model_id, face_ids }) => {
    const rec = record(deps, model_id);
    // 未知 faceId 直接报错而不是静默丢弃:面板"亮了一半"比报错更难排查。
    const known = new Set(rec.faces.map((f) => f.faceId));
    const unknown = face_ids.filter((id: number) => !known.has(id));
    if (unknown.length > 0) {
      throw new CaliperError('E_FACE_NOT_FOUND',
        `模型 ${model_id} 没有这些面:${unknown.join(', ')}`,
        '请用 list_faces 或 list_drawing_features 取有效 faceId');
    }

    // 面板当前显示的若不是这个模型,高亮会落在别的模型上——查一次并如实警告(查不到不阻断)。
    let warning: string | undefined;
    try {
      const stateRes = await fetch(`${config.viewerUrl}/api/viewer3d`);
      if (stateRes.ok) {
        const state = await stateRes.json() as { model?: { modelId?: string } | null };
        const shown = state.model?.modelId;
        if (shown && shown !== model_id) {
          warning = `面板当前显示的是模型 ${shown},不是 ${model_id};请先 show_in_panel 再高亮`;
        }
      }
    } catch {
      // 状态查询失败不阻断:真正的连通性问题会在下面的 POST 上暴露成 E_VIEWER_UNREACHABLE
    }

    let res: Response;
    try {
      res = await fetch(`${config.viewerUrl}/api/viewer3d/selection`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ faceIds: face_ids }),
      });
    } catch (e) {
      throw new CaliperError('E_VIEWER_UNREACHABLE',
        `无法连接 3D 面板(${config.viewerUrl}):${String(e)}`,
        '请确认 viewer 正在运行,或用 CALIPER_VIEWER_URL 指定正确地址');
    }
    if (!res.ok) {
      throw new CaliperError('E_VIEWER_UNREACHABLE',
        `3D 面板拒绝了高亮请求(HTTP ${res.status})`,
        '请确认 viewer 的 /api/viewer3d/selection 端点可用且版本匹配');
    }
    return {
      ok: true,
      highlighted: face_ids.length,
      faceIds: face_ids,
      ...(warning ? { warning } : {}),
      hint: face_ids.length === 0 ? '已清空面板高亮' : undefined,
    };
  }));

  server.registerTool('audit_drawing_consistency', {
    description:
      '图模一致性审计:把图纸标注(dxf_path)与 3D 模型真值(model_id)逐条比对,' +
      '六桶分类返回——matched(吻合)/drifted(数值漂移但仍能配对)/nearMatches(' +
      '派生候选的近似命中,如孔组轴向定位,供人工判读,不构成漂移证据)/orphans(图上有' +
      '此条但模型找不到匹配,附最近候选线索)/unverifiable(标注不在审计词汇表内,' +
      '无法核对)/modelOnly(3D 有此特征但图上没标)。审计词汇表=简单特征集(圆柱' +
      '直径/孔径/BCD/段长总长/精确圆角/倒角角);unverifiable 是能力边界(复合标注、' +
      '引线等词汇表外的标注类型)不是图纸的问题,不代表图纸有错。发现 drifted/' +
      'orphans 后,可用 annotate_drawing 走生成路线从 3D 重新出图,而非手工改图。' +
      '无着落(orphan)≠必然漂移:第一期词汇表只覆盖轴向回转量,真实图纸的键槽宽/径向距/非轴向尺寸会落入 orphan——漂移结论只在 matched/drifted 桶内可信,orphan 需人工判读。' +
      '可选产出上色 DXF 与 SVG 报告图(colorize_out_path/svg_out_path)。' + HONESTY,
    inputSchema: {
      model_id: z.string(),
      dxf_path: z.string().describe('待审计 DXF 的绝对路径'),
      colorize_out_path: z.string().optional().describe('可选:按六桶挪层上色的 DXF 输出绝对路径'),
      svg_out_path: z.string().optional().describe('可选:淡灰底图+桶色标记+摘要面板的 SVG 报告图输出绝对路径'),
    },
  }, wrap(async ({ model_id, dxf_path, colorize_out_path, svg_out_path }) => {
    await ensureModelSession(geo, registry, config, model_id);
    const rec = record(deps, model_id);
    const features = analyzeFeatures(rec.faces);
    const doc = parseDxf(readDxfFileGuarded(dxf_path));
    const answers = extractAnswers(doc);
    const report = auditConsistency(features, answers);

    const out: Record<string, unknown> = { ...report };
    if (colorize_out_path) {
      const { assignments, legend } = buildColorizeInput(report);
      const result = await colorizeAudit(dxf_path, colorize_out_path, assignments, legend);
      out.colorizedPath = result.outPath;
      if (result.errors.length > 0) out.colorizeErrors = result.errors;
    }
    if (svg_out_path) {
      fs.writeFileSync(svg_out_path, consistencyToSvg(doc, report));
      out.svgPath = svg_out_path;
    }
    return out;
  }));

  server.registerTool('export_audit_report', {
    description:
      '把图模一致性审计结果导出成**可交付的报告**:Word(.docx,含结论摘要表/漂移明细/' +
      '判读护栏/内嵌上色审计图)+ PNG 预览图 + 上色 DXF(CAD 可打开)+ SVG 报告图。' +
      '用户说"出份报告""导成 word""发给客户/领导看""能不能预览"时用本工具——它自己会' +
      '先跑一遍审计,不需要先调 audit_drawing_consistency。inline_preview=true 时把 PNG ' +
      '作为图片内容块一并返回,支持的客户端会直接在对话里显示(不支持的客户端会把它当文本,' +
      '慎用)。Word 需 python-docx、PNG 需 matplotlib,缺哪个就少哪种产物并在 warnings 说明。' + HONESTY,
    inputSchema: {
      model_id: z.string(),
      dxf_path: z.string().describe('被审计图纸 DXF 的绝对路径'),
      out_dir: z.string().describe('产物输出目录的绝对路径(需已存在且可写)'),
      basename: z.string().optional().describe('产物文件名前缀,缺省取 dxf 文件名'),
      dpi: z.number().int().min(72).max(600).optional().describe('PNG/内嵌图渲染 dpi,缺省 200'),
      inline_preview: z.boolean().optional().describe('是否把 PNG 作为图片内容块直接返回供对话内预览,缺省 false'),
    },
  }, wrap(async ({ model_id, dxf_path, out_dir, basename, dpi, inline_preview }) => {
    if (!fs.existsSync(out_dir) || !fs.statSync(out_dir).isDirectory()) {
      throw new CaliperError('E_FILE_NOT_FOUND',
        `输出目录不存在:${out_dir}`, '请先创建该目录,或换一个已存在的绝对路径');
    }
    await ensureModelSession(geo, registry, config, model_id);
    const rec = record(deps, model_id);
    const features = analyzeFeatures(rec.faces);
    const doc = parseDxf(readDxfFileGuarded(dxf_path));
    const report = auditConsistency(features, extractAnswers(doc));

    const stem = basename ?? path.basename(dxf_path).replace(/\.dxf$/i, '');
    const colorizedPath = path.join(out_dir, `${stem}_审计上色.dxf`);
    const svgPath = path.join(out_dir, `${stem}_审计报告.svg`);
    const pngPath = path.join(out_dir, `${stem}_审计报告.png`);
    const docxPath = path.join(out_dir, `${stem}_审计报告.docx`);

    const { assignments, legend } = buildColorizeInput(report);
    const colorized = await colorizeAudit(dxf_path, colorizedPath, assignments, legend);
    fs.writeFileSync(svgPath, consistencyToSvg(doc, report));

    const exported = await exportAuditReport({
      colorizedDxfPath: colorized.outPath,
      pngPath, docxPath, dpi,
      meta: {
        模型: rec.summary.fileName,
        图纸: path.basename(dxf_path),
        生成时间: new Date().toISOString().slice(0, 19).replace('T', ' '),
      },
      report,
      guardrail: GUARDRAIL_NOTE,
    });

    const warnings = [...exported.warnings];
    if (colorized.errors.length > 0) warnings.push(`${colorized.errors.length} 条标注上色失败(不影响结论数字)`);

    const result: Record<string, unknown> = {
      summary: report.summary,
      files: {
        docx: exported.docx,
        png: exported.png,
        svg: svgPath,
        colorizedDxf: colorized.outPath,
      },
      drifted: report.drifted.map((d) => ({
        kind: d.dim.kind, handle: d.dim.handle, delta: d.delta, candidate: d.candidate.label,
      })),
      guardrail: GUARDRAIL_NOTE,
      warnings,
    };
    if (inline_preview && exported.png) {
      result[INLINE_IMAGE] = { data: fs.readFileSync(exported.png).toString('base64'), mimeType: 'image/png' };
    }
    return result;
  }));

  server.registerTool('show_overlay', {
    description:
      '把已完成分析的 FEA 应力云图(overlay)推送到宿主 viewer 的 3D 面板' +
      '显示——用于无面板的宿主(如 CLI agent)驱动 caliper 时,仍能在 viewer ' +
      '面板看到云图叠加。内部 PUT overlayUrl 到 `${viewerUrl}/api/viewer3d/overlay`' +
      '(viewerUrl 由 CALIPER_VIEWER_URL 配置,默认 http://localhost:5174)。study 不存在' +
      '/尚未完成/无结果报 E_STUDY_NOT_FOUND(请先 run_study);viewer 未运行时报 ' +
      'E_VIEWER_UNREACHABLE。',
    inputSchema: { study_id: z.string() },
  }, wrap(async ({ study_id }) => {
    const study = deps.studies.get(study_id); // 不存在时 get() 已抛 E_STUDY_NOT_FOUND
    if (study.status !== 'done' || !study.result) {
      const hint = study.status === 'failed'
        ? '该 study 已失败,请查 get_study_results 的 error 后重建'
        : '请先 run_study 并等待完成';
      throw new CaliperError('E_STUDY_NOT_FOUND',
        `作业 ${study_id} 尚未完成或无结果`, hint);
    }
    const overlayUrl = withSignedQuery(study.result.overlayUrl, study.id, config.jwtSecret);
    let res: Response;
    try {
      res = await fetch(`${config.viewerUrl}/api/viewer3d/overlay`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ overlayUrl }),
      });
    } catch (e) {
      throw new CaliperError('E_VIEWER_UNREACHABLE',
        `无法连接 3D 面板(${config.viewerUrl}):${String(e)}`,
        '请确认 viewer 正在运行,或用 CALIPER_VIEWER_URL 指定正确地址');
    }
    if (!res.ok) {
      throw new CaliperError('E_VIEWER_UNREACHABLE',
        `3D 面板拒绝了推送(HTTP ${res.status})`,
        '请确认 viewer 的 /api/viewer3d/overlay 端点可用且版本匹配');
    }
    return { ok: true, overlayUrl, viewerUrl: config.viewerUrl };
  }));

  server.registerTool('eval_drawing_annotation', {
    description:
      '比较候选标注 DXF(candidate_dxf,通常是本系统生成/注入的图纸)与参考答案库 DXF' +
      '(reference_dxf,通常是客户已标注图纸),给出 coverage(该标的位置标了没有)与 ' +
      'valueAccuracy(标了的里面值对了多少)两个正交指标。reference 里一个标注都没配上' +
      '位置时 valueAccuracy 无意义,返回"无可评对象"而非误导性的数字。',
    inputSchema: { candidate_dxf: z.string().describe('候选标注 DXF 的绝对路径'), reference_dxf: z.string().describe('参考答案库 DXF 的绝对路径') },
  }, wrap(async ({ candidate_dxf, reference_dxf }) => {
    const candidate = extractAnswers(parseDxf(readDxfFileGuarded(candidate_dxf)));
    const reference = extractAnswers(parseDxf(readDxfFileGuarded(reference_dxf)));
    const result = compareAnnotations(candidate, reference);
    return {
      coverage: result.coverage,
      valueAccuracy: result.valueAccuracy === null ? '无可评对象' : result.valueAccuracy,
      matched: result.matched,
      missed: result.missed,
      extra: result.extra,
      wrongValue: result.wrongValue,
    };
  }));

  server.registerTool('annotate_drawing', {
    description:
      '自动标注:把 3D 模型的真实尺寸(FeatureReport)标注到客户 DXF 图纸上——' +
      '轴向视图配准定比例尺,剖视图按该比例尺锚定坐标系,再按六类规则(直径序列/' +
      '轴向长度/孔组均布/45°倒角/大圆角/角度)生成标注,写出到 out_path(新图层 ' +
      'CALIPER_DIMS,原图不改)。自动标注仅尺寸,公差/粗糙度为 P2;跳过或未锚定的' +
      '视图请用 view_hints 指定分类/方向后重跑。',
    inputSchema: {
      model_id: z.string(),
      dxf_path: z.string().describe('待标注 DXF 的绝对路径(未标注或已标注均可,新标注写到独立图层)'),
      out_path: z.string().describe('标注结果输出 DXF 的绝对路径'),
      view_hints: z
        .array(
          z.object({
            viewId: z.number().int().describe('目标视图簇 id(取自上一次调用返回的 views[].viewId)'),
            kind: z.enum(['axial', 'section']).describe('人工指定该视图簇的分类,覆盖自动判定'),
            axisDir: z.enum(['horizontal', 'vertical']).optional().describe('剖视图回转轴在图上的走向(kind=section 时可选)'),
            zPos: z.union([z.literal(1), z.literal(-1)]).optional().describe('沿 axisDir 正方向对应 z 增大(1)还是减小(-1)(kind=section 时可选)'),
          }),
        )
        .optional()
        .describe('人工指定视图分类/剖视方向,用于让自动判定跳过或误判的视图重跑'),
    },
  }, wrap(async ({ model_id, dxf_path, out_path, view_hints }) => {
    await ensureModelSession(geo, registry, config, model_id);
    const rec = record(deps, model_id);
    const features = analyzeFeatures(rec.faces);
    return annotateDrawing(features, dxf_path, out_path, view_hints ? { viewHints: view_hints } : undefined);
  }));

  // ── 公差辅助(spec: 2026-07-08-caliper-tolerance-advisor-design.md)──
  server.registerTool('generate_drawing', {
    description:
      '**从 3D 模型直接生成整张工程图**——不需要任何底图:HLR 消隐投影出全剖主视图 + ' +
      '俯视图,自动排图,再按六类规则(直径序列/轴向长度/孔组均布/45°倒角/大圆角/角度)' +
      '标注,写出到 out_path,同时留一份同名 `.geom.dxf`(未标注的纯几何中间产物)。' +
      '与 annotate_drawing 的分工:annotate 是"在客户已有的未标注图上补标注"(要底图、' +
      '要视图配准);本工具是"从零出图"(不要底图、几何与标注天生同帧,不存在配准失败)。' +
      '用户说"给我出一张图""没有图纸能不能直接画一张""照这个模型出个图"时用本工具。' +
      '限制:只支持回转体(有回转轴的零件),非回转体报 E_UNSUPPORTED_GEOMETRY;' +
      'HLR 投影对复杂模型较慢(大型真件实测约 20s),可用 timeout_ms 放宽。' +
      '生成的是**初稿**:视图布局与标注取舍按通用规则,不替代绘图员的图面表达习惯。' + HONESTY,
    inputSchema: {
      model_id: z.string(),
      out_path: z.string().describe('输出 DXF 的绝对路径(同名 .geom.dxf 会一并写出)'),
      timeout_ms: z.number().int().positive().optional().describe('HLR 投影超时(毫秒),缺省 600000'),
    },
  }, wrap(async ({ model_id, out_path, timeout_ms }) => {
    await ensureModelSession(geo, registry, config, model_id);
    const rec = record(deps, model_id);
    const features = analyzeFeatures(rec.faces);
    if (!features.revolution) {
      throw new CaliperError('E_UNSUPPORTED_GEOMETRY',
        '该模型没有识别到回转轴,当前的生成出图只支持回转体',
        '非回转体请走 annotate_drawing(在已有未标注图上补标注),或等后续版本支持棱柱类零件');
    }
    try {
      return await composeDrawing({
        client: geo, modelId: model_id, features, faces: rec.faces,
        outPath: out_path, ...(timeout_ms ? { timeoutMs: timeout_ms } : {}),
      });
    } catch (e) {
      if (e instanceof CaliperError) throw e;   // HLR 超时/sidecar 缺失等已是结构化错误,原样透传
      throw new CaliperError('E_INTERNAL', `生成出图失败:${String(e)}`,
        '可先用 list_drawing_features 确认模型特征是否正常;复杂件可放宽 timeout_ms 后重试');
    }
  }));

  server.registerTool('extract_tolerance_habits', {
    description:
      '从客户已标注 DXF 提取公差习惯档案(±/上下偏差 → kind×尺寸段分桶统计)。' +
      '支持多张历史图合并学习。这是公差建议的"客户习惯"依据;返回桶摘要。' + HONESTY,
    inputSchema: { dxf_paths: z.array(z.string()).min(1) },
  }, wrap(async ({ dxf_paths }) => {
    const obs: ReturnType<typeof extractTolerancesDetailed>['obs'] = [];
    let suspects = 0;
    for (const dxf_path of dxf_paths) {
      const answers = extractAnswers(parseDxf(readDxfFileGuarded(dxf_path)));
      const detailed = extractTolerancesDetailed(answers);
      obs.push(...detailed.obs);
      suspects += detailed.suspects;
    }
    const profile = buildHabitProfile(obs);
    return {
      totalObservations: profile.totalObservations,
      buckets: profile.buckets,
      warnings: profile.warnings,
      files: dxf_paths.length,
      suspects,
      profile,   // 完整档案,供人工检查/落盘;advise_tolerances 接收 habits_dxf_path 自行重建,不接收 profile 回传
    };
  }));

  server.registerTool('get_face_stress', {
    description:
      '按面聚合 FEA 应力:每面 max/mean vonMises 与安全余量(yield/maxVM),按余量升序。' +
      '公差建议的"FEA 余量"依据;需已完成的 study。' + HONESTY,
    inputSchema: { study_id: z.string(), top_n: z.number().int().positive().optional() },
  }, wrap(async ({ study_id, top_n }) => {
    const study = deps.studies.get(study_id); // 不存在时 get() 已抛 E_STUDY_NOT_FOUND
    if (study.status !== 'done' || !study.result) {
      throw new CaliperError('E_STUDY_NOT_FOUND',
        `作业 ${study_id} 尚未完成或无结果`, '请先 run_study 并用 get_study_results 等待完成');
    }
    const rec = record(deps, study.def.model_id);
    const rows = computeFaceStress({
      jobDir: deps.studies.jobDir(study_id), glbPath: rec.glbPath,
      faces: rec.faces, yieldMPa: study.result.yield,
    });
    return top_n ? rows.slice(0, top_n) : rows;
  }));

  server.registerTool('advise_tolerances', {
    description:
      '公差建议卡(确定性引擎):对图纸上的每条带值尺寸给候选公差 + 三依据' +
      '(客户习惯/FEA 余量/GB IT 参照)+ 诚实降级标注。**不自动应用**,' +
      '请逐卡向工程师呈现,拍板后用 apply_tolerances 写回。' +
      '返回 {warnings, cards, skipped};study 缺失/未完成、尺寸超出 GB 覆盖范围' +
      '等情况降级并在 warnings 说明,超范围尺寸另计入 skipped。' + HONESTY,
    inputSchema: {
      model_id: z.string(),
      drawing_dxf_path: z.string(),
      habits_dxf_path: z.string().optional(),
      study_id: z.string().optional(),
    },
  }, wrap(async ({ model_id, drawing_dxf_path, habits_dxf_path, study_id }) => {
    const toolWarnings: string[] = [];
    const rec = record(deps, model_id);
    await ensureModelSession(geo, registry, config, model_id);
    const features = analyzeFeatures(rec.faces);
    const drawing = parseDxf(readDxfFileGuarded(drawing_dxf_path));
    const adviceDims = drawing.entities
      .filter((e): e is DimensionEntity => e.type === 'DIMENSION')
      .map(dimToAdvice)
      .filter((d): d is AdviceDim => d !== null);
    const habits = habits_dxf_path
      ? buildHabitProfile(extractTolerances(extractAnswers(parseDxf(readDxfFileGuarded(habits_dxf_path)))))
      : null;
    let faceStress = null;
    if (study_id) {
      let study: ReturnType<typeof deps.studies.get> | undefined;
      try {
        study = deps.studies.get(study_id);
      } catch {
        toolWarnings.push(`study ${study_id} 不存在,FEA 依据不可用`);
      }
      if (study) {
        if (study.status === 'done' && study.result) {
          try {
            faceStress = computeFaceStress({
              jobDir: deps.studies.jobDir(study_id), glbPath: rec.glbPath,
              faces: rec.faces, yieldMPa: study.result.yield,
            });
          } catch (err) {
            toolWarnings.push(`FEA 数据读取失败(${String(err).slice(0, 120)}),FEA 依据不可用`);
          }
        } else {
          toolWarnings.push(`study ${study_id} 未完成(status=${study.status}),FEA 依据不可用`);
        }
      }
    }
    const { cards, skipped } = adviseTolerancesDetailed({ dims: adviceDims, features, habits, faceStress });
    if (skipped.length > 0) {
      toolWarnings.push(`${skipped.length} 条尺寸超出 GB 覆盖范围未给建议`);
    }
    return { warnings: toolWarnings, cards, skipped };
  }));

  server.registerTool('apply_tolerances', {
    description:
      '把工程师拍板的公差写回 DXF(按 DIMENSION handle 改文字并重渲染)。' +
      '只接受人确认过的 decisions,单条失配跳过不废整批。',
    inputSchema: {
      dxf_path: z.string(), out_path: z.string(),
      decisions: z.array(z.object({ dim_handle: z.string(), tol_text: z.string() })),
    },
  }, wrap(async ({ dxf_path, out_path, decisions }) => {
    return updateDimensionTexts(dxf_path, out_path,
      decisions.map((d: { dim_handle: string; tol_text: string }) =>
        ({ handle: d.dim_handle, text: d.tol_text })));
  }));

  return server;
}
