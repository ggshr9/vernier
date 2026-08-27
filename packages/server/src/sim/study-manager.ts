import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import type { GeometryClient } from '../geometry/client.js';
import type { ModelRegistry } from '../registry.js';
import type { CaliperConfig } from '../config.js';
import { CaliperError } from '../errors.js';
import { getMaterial } from '../materials/index.js';
import { decodeGlb } from '../geometry/glb.js';
import { locateSolver } from './solver-locator.js';
import { runGmsh, parseInpMesh } from './gmsh.js';
import { matchNodesToFaces } from './face-matcher.js';
import { buildCcxInp } from './inp-writer.js';
import { parseFrd, summarize, vonMises } from './frd-parser.js';
import { studyDefSchema, type StudyDef, type StudyStatus, type StudyResult } from './study.js';
import { buildOverlay } from './overlay.js';
import { ensureModelSession } from '../persistence.js';

export interface StudyRecord {
  id: string;
  def: StudyDef;
  status: StudyStatus;
  error?: { code: string; message: string; suggestion: string };
  result?: StudyResult;
  createdAt: string;
}

const ASSUMPTIONS = [
  '线性静力分析',
  '材料各向同性',
  '未做网格收敛性研究',
  '结果用于快速工程验证,非认证计算',
];

// 本机实测(ccx 2.23, conda-forge, spooles 求解器): 约束不足以消除刚体自由度时,
// ccx 仍以退出码 0 正常结束、stdout 不含 singular/pivot 等诊断字样,frd 中的位移
// 却是 1e9~1e12mm 量级的数值噪声(真实弹性位移在此类几何/载荷下是 1e-3~1mm 量级)。
// 因此错误翻译不能只依赖 stdout 文本匹配, 必须在解出位移后做量级校验兜底。
const RIGID_BODY_DISPLACEMENT_FACTOR = 100; // maxDisplacement > bbox 对角线 × 此倍数 视为奇异/刚体解

export class StudyManager {
  private studies = new Map<string, StudyRecord>();
  private queue: string[] = [];
  private running = false;

  constructor(private deps: { geo: GeometryClient; registry: ModelRegistry; config: CaliperConfig }) {}

  jobDir(id: string) { return path.join(this.deps.config.dataDir, 'jobs', id); }

  create(def: StudyDef): StudyRecord {
    const parsed = studyDefSchema.parse(def);
    const rec = this.deps.registry.get(parsed.model_id);
    if (!rec) throw new CaliperError('E_MODEL_NOT_FOUND', `模型 ${parsed.model_id} 不存在`, '请重新 import_model');
    getMaterial(parsed.material); // 未知材料在此抛 E_INVALID_STUDY
    if (rec.summary.kind === 'mesh') {
      throw new CaliperError('E_INVALID_STUDY', 'STL 网格模型不支持仿真', '请提供 STEP 文件');
    }
    if (rec.summary.parts.length > 1) {
      throw new CaliperError('E_INVALID_STUDY',
        '当前仅支持单零件仿真(装配需要接触定义,尚未支持)', '请导入单个零件的 STEP 再建分析');
    }
    const valid = new Set(rec.faces.map((f) => f.faceId));
    const wanted = [...parsed.fixed_face_ids, ...parsed.loads.flatMap((l) => l.face_ids)];
    const bad = wanted.filter((f) => !valid.has(f));
    if (bad.length) {
      throw new CaliperError('E_INVALID_STUDY', `面 ${bad.join(', ')} 不存在`, '请用 list_faces 查看有效 faceId');
    }
    const study: StudyRecord = {
      id: crypto.randomUUID(), def: parsed, status: 'queued', createdAt: new Date().toISOString(),
    };
    this.studies.set(study.id, study);
    this.persist(study);
    return study;
  }

  run(id: string): StudyRecord {
    const study = this.get(id);
    if (study.status === 'queued' && !this.queue.includes(id)) {
      this.queue.push(id);
      void this.pump();
    }
    return study;
  }

  get(id: string): StudyRecord {
    const s = this.studies.get(id);
    if (!s) throw new CaliperError('E_STUDY_NOT_FOUND', `作业 ${id} 不存在`, '请先 create_study');
    return s;
  }

  /**
   * 扫描 jobs 目录下每个作业子目录的 status.json 重建 studies Map(server 重启后调用)。
   * queued/meshing/solving(重启前正在跑或排队, 进程已死)一律改判 failed 并回写 status.json;
   * done/failed 原样恢复。坏 status.json 跳过 + warn。返回成功恢复的作业条数。
   */
  restoreFromDisk(): number {
    const jobsDir = path.join(this.deps.config.dataDir, 'jobs');
    if (!fs.existsSync(jobsDir)) return 0;
    let count = 0;
    for (const id of fs.readdirSync(jobsDir)) {
      const statusPath = path.join(jobsDir, id, 'status.json');
      try {
        const raw = fs.readFileSync(statusPath, 'utf8');
        const rec = JSON.parse(raw) as StudyRecord;
        if (rec.status === 'queued' || rec.status === 'meshing' || rec.status === 'solving') {
          rec.status = 'failed';
          rec.error = {
            code: 'E_SOLVE_FAILED',
            message: 'server 重启中断了该作业',
            suggestion: '请重新 create_study 并运行',
          };
          fs.writeFileSync(statusPath, JSON.stringify(rec, null, 2));
        }
        this.studies.set(rec.id, rec);
        count++;
      } catch (e) {
        console.warn(`[caliper] 跳过损坏的作业记录(${id}):`, e instanceof Error ? e.message : e);
      }
    }
    return count;
  }

  /** 磁盘清理(cleanupJobsDir)删除某作业目录后, 同步从内存移除对应记录, 并清出队列(防 pump 崩溃)。 */
  remove(id: string): void {
    this.studies.delete(id);
    this.queue = this.queue.filter((x) => x !== id);
  }

  private persist(s: StudyRecord) {
    fs.mkdirSync(this.jobDir(s.id), { recursive: true });
    fs.writeFileSync(path.join(this.jobDir(s.id), 'status.json'), JSON.stringify(s, null, 2));
  }

  private setStatus(s: StudyRecord, status: StudyStatus) {
    s.status = status;
    this.persist(s);
  }

  private async pump() {
    if (this.running) return;
    this.running = true;
    try {
      let id: string | undefined;
      while ((id = this.queue.shift()) !== undefined) {
        const study = this.studies.get(id);
        if (!study) continue; // 入队后被 remove()(如磁盘清理)驱逐,跳过而非崩溃
        try {
          await this.execute(study);
        } catch (err) {
          const e = err instanceof CaliperError ? err
            : new CaliperError('E_SOLVE_FAILED', `作业执行异常:${String(err)}`, '请查看作业目录日志');
          study.error = e.toJSON();
          this.setStatus(study, 'failed');
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async execute(study: StudyRecord) {
    const { geo, registry, config } = this.deps;
    const dir = this.jobDir(study.id);
    const rec = registry.get(study.def.model_id);
    if (!rec) throw new CaliperError('E_MODEL_NOT_FOUND', '模型会话已丢失(内核可能重启过)', '请重新 import_model 后再建作业');
    const gmshPath = locateSolver('gmsh', config.dataDir);
    const ccxPath = locateSolver('ccx', config.dataDir);

    this.setStatus(study, 'meshing');
    await ensureModelSession(geo, registry, config, study.def.model_id);
    const stepPath = path.join(dir, 'model.step');
    await geo.exportStep(study.def.model_id, stepPath);
    const b = rec.summary.bbox;
    const diag = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
    const meshSize = study.def.mesh_size ?? diag / 15;
    const inpMeshPath = path.join(dir, 'mesh.inp');
    await runGmsh(gmshPath, stepPath, inpMeshPath, { meshSize, timeoutMs: config.solverTimeoutMs });
    const mesh = parseInpMesh(fs.readFileSync(inpMeshPath, 'utf8'));

    const parts = decodeGlb(fs.readFileSync(rec.glbPath));
    const tol = 2 * Math.max(diag * 0.004, 0.01);
    const targets = [...new Set([...study.def.fixed_face_ids, ...study.def.loads.flatMap((l) => l.face_ids)])];
    const matched = matchNodesToFaces(parts, targets, mesh.nodes, tol);
    const nodesOf = (faceIds: number[]) => {
      const set = new Set<number>();
      for (const f of faceIds) {
        const ns = matched.get(f) ?? [];
        if (ns.length === 0) {
          throw new CaliperError('E_INVALID_STUDY', `面 ${f} 上未匹配到网格节点`,
            '尝试调小网格尺寸(mesh_size),或确认该面确实属于此模型');
        }
        ns.forEach((n) => set.add(n));
      }
      return [...set];
    };
    const fixedNodeIds = study.def.fixed_face_ids.length ? nodesOf(study.def.fixed_face_ids) : [];
    const material = getMaterial(study.def.material);
    // 固定面与载荷面可能共享棱边节点。ccx 对被固定的自由度直接吃掉 CLOAD(进支反力,不产生
    // 变形),而均分除数若按"全部匹配节点数"计, 实际传入结构的合力就会变成
    // F×(自由节点数/全部节点数), 静默流失。因此按力均分前必须先剔除固定节点, 让均分除数
    // 与真正参与传力的自由节点数一致, 合力才守恒。
    const fixedSet = new Set(fixedNodeIds);
    const loads = study.def.loads.map((l) => {
      const nodeIds = nodesOf(l.face_ids).filter((n) => !fixedSet.has(n));
      if (nodeIds.length === 0) {
        throw new CaliperError('E_INVALID_STUDY',
          '载荷面的节点全部位于固定面上,载荷无法传入结构', '请检查固定面与载荷面的选择是否重叠');
      }
      return { nodeIds, force: l.force };
    });
    const inp = buildCcxInp({
      nodes: mesh.nodes, elements: mesh.elements, fixedNodeIds,
      loads,
      material: { E: material.E, nu: material.nu },
    });
    fs.writeFileSync(path.join(dir, 'solve.inp'), inp);

    this.setStatus(study, 'solving');
    await this.runCcx(ccxPath, dir);

    const frd = parseFrd(fs.readFileSync(path.join(dir, 'solve.frd'), 'utf8'));
    const { maxVonMises, maxDisplacement } = summarize(frd);
    // 本机实测: 约束不足时 ccx 仍以退出码 0 正常结束、stdout 无诊断字样, 但位移量级
    // 会炸到 1e9~1e12mm(真实弹性位移在这类几何/载荷下是 1e-3~1mm 量级)。stdout 文本
    // 匹配对此类情况完全失效, 必须在此处按位移量级二次校验, 详见 runCcx 内注释。
    if (!Number.isFinite(maxDisplacement) || maxDisplacement > diag * RIGID_BODY_DISPLACEMENT_FACTOR) {
      throw new CaliperError('E_SOLVE_FAILED',
        '固定约束不足以限制刚体运动,求解结果出现异常大位移(疑似求解矩阵奇异)',
        '请检查固定面是否足以约束模型的全部刚体自由度');
    }
    const nodeResults = [...frd.displacements.entries()].map(([node, d]) => ({
      node, displacement: d, vonMises: frd.stresses.has(node) ? vonMises(frd.stresses.get(node)!) : 0,
    }));
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({
      summary: { maxVonMises, maxDisplacement }, nodes: nodeResults,
    }));
    const overlay = buildOverlay(parts, mesh.nodes, nodeResults);
    if (overlay.vertexCount !== parts.reduce((s, p) => s + p.positions.length / 3, 0)) {
      throw new CaliperError('E_SOLVE_FAILED', 'overlay 顶点数与网格不一致', '请报告此问题');
    }
    fs.writeFileSync(path.join(dir, 'overlay.json'), JSON.stringify(overlay));
    study.result = {
      maxVonMises, maxDisplacement,
      safetyFactor: maxVonMises > 0 ? material.yield / maxVonMises : Infinity,
      material: material.name, yield: material.yield,
      nodeCount: mesh.nodes.ids.length, elementCount: mesh.elements.ids.length,
      assumptions: ASSUMPTIONS,
      resultUrl: `${this.deps.config.publicBaseUrl}/jobs/${study.id}/result.json`,
      overlayUrl: `${this.deps.config.publicBaseUrl}/jobs/${study.id}/overlay.json`,
    };
    this.setStatus(study, 'done');
  }

  private runCcx(ccxPath: string, dir: string): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile(ccxPath, ['-i', 'solve'], {
        cwd: dir, timeout: this.deps.config.solverTimeoutMs, maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, OMP_NUM_THREADS: '2' },
      }, (err, stdout, stderr) => {
        const all = `${stdout}\n${stderr}`;
        fs.writeFileSync(path.join(dir, 'solve.log'), all);
        // 保留 stdout 文本特征匹配作为第一道防线(某些 ccx 版本/非线性步确实会打印这些诊断行);
        // 但本机实测(ccx 2.23 + spooles)约束不足时并不会打印任何这类诊断——退出码 0、
        // 无 singular/pivot 字样、frd 正常写出但位移量级炸到 1e9+。真正兜底的量级校验在
        // execute() 里 parseFrd 之后进行(见那里的注释)。
        if (/singular|zero pivot|too many cutbacks|displacements are extremely large/i.test(all)) {
          return reject(new CaliperError('E_SOLVE_FAILED',
            '固定约束不足以限制刚体运动,求解矩阵奇异', '请检查固定面是否足以约束模型的全部刚体自由度'));
        }
        if (err && (err as any).killed) {
          return reject(new CaliperError('E_SOLVE_FAILED',
            `求解超过 ${this.deps.config.solverTimeoutMs / 1000} 秒被终止`, '请调大网格尺寸减少自由度后重试'));
        }
        if (err) {
          const tail = all.trim().split('\n').slice(-5).join('\n');
          // nonpositive jacobian = 单元翻转(二阶四面体在曲面/小圆角处被网格尺寸压塌),
          // 不是模型或边界条件的问题,减小 mesh_size 重划即可——本机实测:样例法兰在
          // 默认尺寸(bbox 对角线/15 ≈ 11mm)下必翻,mesh_size=6 即通过。给出可执行的
          // 下一步,而不是让用户去翻 solve.log。
          const suggestion = /nonpositive jacobian/i.test(all)
            ? '网格单元翻转(多见于孔壁/圆角处网格过粗):请把 mesh_size 调小(如取包围盒对角线的 1/25~1/40)后重新 create_study'
            : '请查看作业目录 solve.log';
          return reject(new CaliperError('E_SOLVE_FAILED', `ccx 求解失败:\n${tail}`, suggestion));
        }
        resolve();
      });
    });
  }
}
