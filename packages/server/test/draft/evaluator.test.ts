import { describe, it, expect } from 'vitest';
import { parseDxf } from '../../src/draft/dxf-read.js';
import {
  extractAnswers,
  compareAnnotations,
  parseDimText,
  type AnswerDim,
  type AnswerSet,
} from '../../src/draft/evaluator.js';
import { mk } from './dxf-fixtures.js';

// 合成:两簇几何(簇 A 靠 INSERT 块展开定位、簇 B 用普通实体)+ 各 2 个 DIMENSION +
// 1 个 MTEXT 引线注释。两簇相距远超聚类间隙阈值,验证并查集聚类与
// DIMENSION/MTEXT 按最近簇归属。
// 块头按真实 DXF(R2000+)布局:0/BLOCK 后是 5/330/100/AcDbEntity/8/
// 100/AcDbBlockBegin,组码 2(块名)与 10/20(基点)在其后——锁死 parseBlocks
// 对真实布局的解析(旧实现假设 2 紧跟 0/BLOCK,对真实文件块名全空)。
// 基点取非零 (10,10),块内实体绕基点绘制([10,10]~[50,50]),INSERT 落在 (0,0):
// 展开平移 = 插入点 − 基点 = (−10,−10) → 簇 A 包围盒 [0,0,40,40]。若 basePoint
// 被忽略(直接按插入点平移),包围盒会错成 [10,10,50,50],下方断言即失败。
const CLUSTER_DXF = mk([
  [0, 'SECTION'], [2, 'HEADER'],
  [9, '$ACADVER'], [1, 'AC1015'],
  [9, '$HANDSEED'], [5, 'FFFF'],
  [0, 'ENDSEC'],
  [0, 'SECTION'], [2, 'BLOCKS'],
  [0, 'BLOCK'], [5, '20'], [330, '1F'], [100, 'AcDbEntity'], [8, '0'],
  [100, 'AcDbBlockBegin'], [2, 'FRAME'], [70, '0'], [10, '10'], [20, '10'], [30, '0'], [3, 'FRAME'], [1, ''],
  [0, 'LINE'], [5, 'V1'], [8, '0'], [10, '10'], [20, '10'], [11, '50'], [21, '10'],
  [0, 'LINE'], [5, 'V2'], [8, '0'], [10, '10'], [20, '10'], [11, '10'], [21, '50'],
  [0, 'ENDBLK'], [5, '21'],
  [0, 'ENDSEC'],
  [0, 'SECTION'], [2, 'ENTITIES'],
  [0, 'INSERT'], [5, 'E1'], [8, '0'], [2, 'FRAME'], [10, '0'], [20, '0'],
  [0, 'LINE'], [5, 'E2'], [8, '0'], [10, '500'], [20, '500'], [11, '540'], [21, '500'],
  [0, 'CIRCLE'], [5, 'E3'], [8, '0'], [10, '520'], [20, '520'], [40, '15'],
  // 簇 A: 线性(measurement 兜底)+ %%c 前缀强制 diameter(dimType 仍为 0)
  [0, 'DIMENSION'], [5, 'D1'], [8, '0'], [3, 'GB-35'], [70, '0'], [10, '20'], [20, '-5'], [11, '20'], [21, '-5'], [42, '40'], [1, ''],
  [0, 'DIMENSION'], [5, 'D2'], [8, '0'], [3, 'GB-35'], [70, '0'], [10, '20'], [20, '45'], [11, '20'], [21, '45'], [42, '-1'], [1, '%%c30'],
  // 簇 B: 半径(measurement 兜底)+ 角度(%%d 度数尾巴)
  [0, 'DIMENSION'], [5, 'D3'], [8, '0'], [3, 'GB-35'], [70, '4'], [10, '520'], [20, '495'], [11, '520'], [21, '495'], [42, '15'], [1, ''],
  [0, 'DIMENSION'], [5, 'D4'], [8, '0'], [3, 'GB-35'], [70, '2'], [10, '520'], [20, '545'], [11, '520'], [21, '545'], [42, '-1'], [1, '45%%d'],
  // 引线注释(螺纹规格复合文字,值不可解析)
  [0, 'MTEXT'], [5, 'E4'], [8, '0'], [10, '20'], [20, '50'], [1, '55-M20'],
  [0, 'ENDSEC'], [0, 'EOF'],
]);

// 边界案例:'3×45%%d' 若以 DIMENSION textOverride 出现(非典型,brief 特别指出的
// 反例)——无 %%c 前缀不强制 diameter,kind 落回原 dimType(0→linear);
// value 不可解析(不能读出开头的 "3")→ null。
const EDGE_DXF = mk([
  [0, 'SECTION'], [2, 'HEADER'],
  [9, '$ACADVER'], [1, 'AC1015'],
  [9, '$HANDSEED'], [5, 'FFFF'],
  [0, 'ENDSEC'],
  [0, 'SECTION'], [2, 'ENTITIES'],
  [0, 'LINE'], [5, 'E1'], [8, '0'], [10, '0'], [20, '0'], [11, '10'], [21, '0'],
  [0, 'DIMENSION'], [5, 'D1'], [8, '0'], [3, 'GB-35'], [70, '0'], [10, '5'], [20, '-2'], [11, '5'], [21, '-2'], [42, '-1'], [1, '3×45%%d'],
  [0, 'ENDSEC'], [0, 'EOF'],
]);

describe('parseDimText: 标注文字数值解析(纯函数)', () => {
  it('%%c 前缀直径值', () => expect(parseDimText('%%c1730')).toBe(1730));
  it('± 公差尾巴取基本值', () => expect(parseDimText('2140±2')).toBe(2140));
  it('%%p 公差尾巴(± 的组码写法)同样取基本值', () => expect(parseDimText('100%%p0.1')).toBe(100));
  it('%%P 大写同样识别(大小写不敏感)', () => expect(parseDimText('100%%P0.1')).toBe(100));
  it('纯度数尾巴(角度标注)', () => expect(parseDimText('45%%d')).toBe(45));
  it('上下偏差尾巴 "NUM/-NUM" 型', () => expect(parseDimText('50 0/-0.5')).toBe(50));
  it('螺纹规格复合文字("55-M20")不可解析 → null', () => expect(parseDimText('55-M20')).toBeNull());
  it('倒角规格复合文字("3×45%%d")不可解析 → null(不可读取开头数字 3)', () =>
    expect(parseDimText('3×45%%d')).toBeNull());
  it('纯文字/空串/纯空白 → null', () => {
    expect(parseDimText('技术要求')).toBeNull();
    expect(parseDimText('')).toBeNull();
    expect(parseDimText('   ')).toBeNull();
  });
  it('负值', () => expect(parseDimText('-12.5')).toBe(-12.5));

  // P1b task-8 kickoff 复核第 3 项:ZWCAD 匿名标注块缓存文本常见的 \U+2205 转义前缀
  it('\\U+2205 前缀直径值(ZWCAD 转义变体,同 %%c 语义)', () =>
    expect(parseDimText('\\U+22051550')).toBe(1550));
  it('\\U+2205 前缀 + 公差尾巴', () => expect(parseDimText('\\U+22051550±0.5')).toBe(1550));
  it('\\U+2205 前缀 + 均布孔计数前缀文字("2-\\U+220580")不可解析 → null(数字不在开头)', () =>
    expect(parseDimText('2-\\U+220580')).toBeNull());

  // P1b task-8 kickoff 复核第 4 项:圆角/倒角半径 DIMENSION 常见的 R 前缀覆盖文字
  it('R 前缀半径值("R6")', () => expect(parseDimText('R6')).toBe(6));
  it('R 前缀 + 小数半径值("R10.5")', () => expect(parseDimText('R10.5')).toBe(10.5));
  it('R 前缀 + 中文位置描述("R1230（距中心线）")仍不可解析 → null(R 剥离不放宽尾巴校验)', () =>
    expect(parseDimText('R1230（距中心线）')).toBeNull());
});

describe('extractAnswers: 视图聚类 + DIMENSION/MTEXT 提取', () => {
  const doc = parseDxf(Buffer.from(CLUSTER_DXF, 'ascii'));
  const ans = extractAnswers(doc);

  it('并查集把几何实体聚成 2 个视图簇(间隙远超阈值)', () => {
    expect(ans.clusters).toHaveLength(2);
    expect(ans.clusters[0].bbox).toEqual([0, 0, 40, 40]); // INSERT 展开: 平移=插入点(0,0)−基点(10,10)
    expect(ans.clusters[1].bbox[0]).toBeCloseTo(500, 5);
  });

  it('提取 4 个 DIMENSION + 1 个 MTEXT leader,按顺序 kind/value/簇归属均正确', () => {
    expect(ans.dims).toHaveLength(5);
    expect(ans.dims[0]).toMatchObject({ kind: 'linear', value: 40, viewCluster: 0 });
    expect(ans.dims[1]).toMatchObject({ kind: 'diameter', value: 30, viewCluster: 0 }); // %%c 强制,dimType 仍 0
    expect(ans.dims[2]).toMatchObject({ kind: 'radius', value: 15, viewCluster: 1 });
    expect(ans.dims[3]).toMatchObject({ kind: 'angular', value: 45, viewCluster: 1 });
    expect(ans.dims[4]).toMatchObject({ kind: 'leader', value: null, viewCluster: 0, raw: '55-M20' });
  });

  it('3×45%%d 若以 DIMENSION textOverride 出现: kind 保持原 dimType(linear),value null', () => {
    const edgeDoc = parseDxf(Buffer.from(EDGE_DXF, 'utf8'));
    const edgeAns = extractAnswers(edgeDoc);
    const dim = edgeAns.dims.find((d) => d.raw.includes('45'));
    expect(dim).toBeDefined();
    expect(dim!.kind).toBe('linear');
    expect(dim!.value).toBeNull();
  });

  it('CLUSTER_DXF 里的 DIMENSION 无组码 13/14 → featureAnchor 回退 defpoint(=at,行为不变)', () => {
    // CLUSTER_DXF 的 4 条 DIMENSION 均未写组码 13/14(合成 fixture 沿用旧写法),
    // featureAnchor 应回退到 defpoint(即 at 本身),证明"无 ext 时零回归"。
    expect(ans.dims[0].featureAnchor).toEqual(ans.dims[0].at);
    expect(ans.dims[1].featureAnchor).toEqual(ans.dims[1].at);
    expect(ans.dims[2].featureAnchor).toEqual(ans.dims[2].at);
    expect(ans.dims[3].featureAnchor).toEqual(ans.dims[3].at);
  });
});

describe('extractAnswers: featureAnchor(尺寸界线锚点,替代 at 做位置匹配)', () => {
  // linear(dimType 0):defpoint(10/20)= 尺寸线定义点(偏移量是绘图习惯,at 用这个);
  // ext1(13/23)= [100,0]、ext2(14/24)= [140,0] 是界线实际触到的两个几何点——
  // featureAnchor 应取两者中点 [120,0],与偏移很远的 defpoint([100,60]) 无关。
  const LINEAR_WITH_EXT = mk([
    [0, 'SECTION'], [2, 'HEADER'],
    [9, '$ACADVER'], [1, 'AC1015'],
    [9, '$HANDSEED'], [5, 'FFFF'],
    [0, 'ENDSEC'],
    [0, 'SECTION'], [2, 'ENTITIES'],
    [0, 'LINE'], [5, 'E1'], [8, '0'], [10, '0'], [20, '0'], [11, '200'], [21, '0'],
    [0, 'DIMENSION'], [5, 'D1'], [8, '0'], [3, 'GB-35'], [70, '0'],
      [10, '100'], [20, '60'], [11, '120'], [21, '65'],
      [13, '100'], [23, '0'], [14, '140'], [24, '0'],
      [42, '40'], [1, ''],
    [0, 'ENDSEC'], [0, 'EOF'],
  ]);

  // 只有 ext1(界线1)、缺 ext2 的病态情形(理论上不该出现,但解析器不该崩):
  // featureAnchor 回退 defpoint。
  const LINEAR_ONLY_EXT1 = mk([
    [0, 'SECTION'], [2, 'HEADER'],
    [9, '$ACADVER'], [1, 'AC1015'],
    [9, '$HANDSEED'], [5, 'FFFF'],
    [0, 'ENDSEC'],
    [0, 'SECTION'], [2, 'ENTITIES'],
    [0, 'LINE'], [5, 'E1'], [8, '0'], [10, '0'], [20, '0'], [11, '200'], [21, '0'],
    [0, 'DIMENSION'], [5, 'D1'], [8, '0'], [3, 'GB-35'], [70, '0'],
      [10, '100'], [20, '60'], [11, '120'], [21, '65'],
      [13, '100'], [23, '0'],
      [42, '40'], [1, ''],
    [0, 'ENDSEC'], [0, 'EOF'],
  ]);

  // diameter(dimType 3):defpoint(10/20)在圆上——featureAnchor = defpoint = at。
  const DIAMETER_DXF = mk([
    [0, 'SECTION'], [2, 'HEADER'],
    [9, '$ACADVER'], [1, 'AC1015'],
    [9, '$HANDSEED'], [5, 'FFFF'],
    [0, 'ENDSEC'],
    [0, 'SECTION'], [2, 'ENTITIES'],
    [0, 'CIRCLE'], [5, 'E1'], [8, '0'], [10, '0'], [20, '0'], [40, '15'],
    [0, 'DIMENSION'], [5, 'D1'], [8, '0'], [3, 'GB-35'], [70, '3'],
      [10, '15'], [20, '0'], [11, '20'], [21, '5'], [42, '30'], [1, ''],
    [0, 'ENDSEC'], [0, 'EOF'],
  ]);

  it('linear 且 ext1/ext2 都有 → featureAnchor = 两者中点(与 defpoint/at 不同)', () => {
    const doc = parseDxf(Buffer.from(LINEAR_WITH_EXT, 'utf8'));
    const ans = extractAnswers(doc);
    const dim = ans.dims[0];
    expect(dim.kind).toBe('linear');
    expect(dim.at).toEqual([100, 60]); // 旧行为:at 仍是 defpoint,零回归
    expect(dim.featureAnchor).toEqual([120, 0]); // 新:ext1/ext2 中点
  });

  it('linear 但只有 ext1(缺 ext2)→ featureAnchor 回退 defpoint(=at)', () => {
    const doc = parseDxf(Buffer.from(LINEAR_ONLY_EXT1, 'utf8'));
    const ans = extractAnswers(doc);
    const dim = ans.dims[0];
    expect(dim.featureAnchor).toEqual(dim.at);
    expect(dim.featureAnchor).toEqual([100, 60]);
  });

  it('diameter → featureAnchor = defpoint(组码 10,圆上的点)= at', () => {
    const doc = parseDxf(Buffer.from(DIAMETER_DXF, 'utf8'));
    const ans = extractAnswers(doc);
    const dim = ans.dims[0];
    expect(dim.kind).toBe('diameter');
    expect(dim.featureAnchor).toEqual([15, 0]);
    expect(dim.featureAnchor).toEqual(dim.at);
  });

  it('leader(MTEXT)→ featureAnchor = insert 点 = at', () => {
    const doc = parseDxf(Buffer.from(CLUSTER_DXF, 'ascii'));
    const ans = extractAnswers(doc);
    const leader = ans.dims.find((d) => d.kind === 'leader')!;
    expect(leader.featureAnchor).toEqual(leader.at);
  });
});

describe('compareAnnotations: 覆盖率(coverage)/正确率(valueAccuracy)', () => {
  // featureAnchor 缺省与 at 一致(合成 fixture 无 ext1/ext2 时的回退行为,见
  // extractAnswers 的"零回归"设计)——除非调用方在 over 里显式传 featureAnchor。
  const mkDim = (over: Partial<AnswerDim>): AnswerDim => {
    const base: AnswerDim = { kind: 'linear', value: 40, raw: '40', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0], ...over };
    if (!('featureAnchor' in over)) base.featureAnchor = base.at;
    return base;
  };
  const reference: AnswerSet = {
    dims: [
      mkDim({ kind: 'linear', value: 40, viewCluster: 0 }),
      mkDim({ kind: 'diameter', value: 30, viewCluster: 0 }),
      mkDim({ kind: 'radius', value: 15, viewCluster: 1 }),
      mkDim({ kind: 'angular', value: 45, viewCluster: 1 }),
    ],
    clusters: [
      { center: [20, 20], bbox: [0, 0, 40, 40] },
      { center: [520, 520], bbox: [500, 500, 540, 540] },
    ],
  };

  it('候选缺 1 个 → coverage 降到 0.75(valueAccuracy 不受影响), 缺失的那条进 missed', () => {
    const candidate: AnswerSet = { dims: reference.dims.slice(0, 3), clusters: reference.clusters };
    const r = compareAnnotations(candidate, reference);
    expect(r.matched).toBe(3);
    expect(r.coverage).toBeCloseTo(0.75, 6); // (3 matched + 0 wrongValue) / 4
    expect(r.valueAccuracy).toBe(1); // 找到位置的 3 条值全对
    expect(r.missed).toHaveLength(1);
    expect(r.missed[0].kind).toBe('angular');
    expect(r.wrongValue).toHaveLength(0);
    expect(r.extra).toHaveLength(0);
  });

  it('候选值错 1 个(超容差)→ coverage 不降(位置找到了), valueAccuracy 降到 0.75', () => {
    const candidate: AnswerSet = {
      dims: [
        reference.dims[0],
        { ...reference.dims[1], value: 33 }, // 参照 30, tol=max(0.3,0.05)=0.3, 偏差 3 远超
        reference.dims[2],
        reference.dims[3],
      ],
      clusters: reference.clusters,
    };
    const r = compareAnnotations(candidate, reference);
    expect(r.matched).toBe(3);
    expect(r.missed).toHaveLength(0);
    expect(r.wrongValue).toHaveLength(1);
    expect(r.wrongValue[0].ref.value).toBe(30);
    expect(r.wrongValue[0].got.value).toBe(33);
    expect(r.coverage).toBe(1); // (3 matched + 1 wrongValue) / 4 —— 两指标正交:值错只降 valueAccuracy
    expect(r.valueAccuracy).toBeCloseTo(0.75, 6); // 3 / (3+1)
  });

  it('候选为空且参考非空 → coverage 0, valueAccuracy null("无可评"不是"全对")', () => {
    const candidate: AnswerSet = { dims: [], clusters: reference.clusters };
    const r = compareAnnotations(candidate, reference);
    expect(r.matched).toBe(0);
    expect(r.coverage).toBe(0);
    expect(r.valueAccuracy).toBeNull();
    expect(r.missed).toHaveLength(4);
    expect(r.wrongValue).toHaveLength(0);
    expect(r.extra).toHaveLength(0);
  });

  it('候选值在默认容差内(30.2 vs 30)→ 判定匹配,非 wrongValue', () => {
    const candidate: AnswerSet = {
      dims: [reference.dims[0], { ...reference.dims[1], value: 30.2 }, reference.dims[2], reference.dims[3]],
      clusters: reference.clusters,
    };
    const r = compareAnnotations(candidate, reference);
    expect(r.matched).toBe(4);
    expect(r.coverage).toBe(1);
    expect(r.valueAccuracy).toBe(1);
  });

  it('多余标注进 extra;reference 为空时 coverage 视为满(vacuous)', () => {
    const candidate: AnswerSet = {
      dims: [...reference.dims, mkDim({ kind: 'leader', value: null, viewCluster: 0 })],
      clusters: reference.clusters,
    };
    const r = compareAnnotations(candidate, reference);
    expect(r.matched).toBe(4);
    expect(r.extra).toHaveLength(1);
    expect(r.extra[0].kind).toBe('leader');

    const emptyRef: AnswerSet = { dims: [], clusters: [] };
    const r2 = compareAnnotations(candidate, emptyRef);
    expect(r2.coverage).toBe(1); // 参考为空 → vacuous 满覆盖
    expect(r2.valueAccuracy).toBeNull(); // 但没有任何配对可评值对错 → null
    expect(r2.extra).toHaveLength(candidate.dims.length);
  });

  it('tol 参数覆盖默认容差下限(比例项固定 0.01,tol 只调"下限")', () => {
    const zeroRef: AnswerSet = { dims: [mkDim({ kind: 'linear', value: 0, viewCluster: 0 })], clusters: reference.clusters };
    const zeroCandidate: AnswerSet = {
      dims: [mkDim({ kind: 'linear', value: 0.06, viewCluster: 0 })],
      clusters: reference.clusters,
    };
    // 参照值 0 → 比例项为 0,默认 tol=0.05 下 0.06 超差
    expect(compareAnnotations(zeroCandidate, zeroRef).matched).toBe(0);
    // 放宽 tol 到 0.1 后应判定匹配
    expect(compareAnnotations(zeroCandidate, zeroRef, { tol: 0.1 }).matched).toBe(1);
  });

  it('null 值双方都为 null 才算匹配(leader 值不可解析的情形)', () => {
    const refLeader: AnswerSet = { dims: [mkDim({ kind: 'leader', value: null, viewCluster: 0 })], clusters: reference.clusters };
    const candNull: AnswerSet = { dims: [mkDim({ kind: 'leader', value: null, viewCluster: 0 })], clusters: reference.clusters };
    expect(compareAnnotations(candNull, refLeader).matched).toBe(1);

    const candNum: AnswerSet = { dims: [mkDim({ kind: 'leader', value: 5, viewCluster: 0 })], clusters: reference.clusters };
    const r = compareAnnotations(candNum, refLeader);
    expect(r.matched).toBe(0);
    expect(r.wrongValue).toHaveLength(1);
  });
});

describe('compareAnnotations: posTol 位置感知匹配(消除低覆盖误配假象)', () => {
  // featureAnchor 缺省与 at 一致(合成 fixture 无 ext1/ext2 时的回退行为,见
  // extractAnswers 的"零回归"设计)——除非调用方在 over 里显式传 featureAnchor。
  const mkDim = (over: Partial<AnswerDim>): AnswerDim => {
    const base: AnswerDim = { kind: 'linear', value: 40, raw: '40', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0], ...over };
    if (!('featureAnchor' in over)) base.featureAnchor = base.at;
    return base;
  };

  // 参考两条:R1 在 [0,0] 值 40;R2 在远处 [1000,1000] 值 45(同 kind+簇)。
  // 候选两条:C1 在 [0,0](挨着 R1)但值是 44(接近 R2 的 45,不接近 R1 的 40);
  //           C2 在 [1000,1000](挨着 R2)但值恰好是 40(与 R1 的值精确相等)。
  // 值容差 tol=max(0.01*|ref|,0.05):对 R1(40)约 0.4,对 R2(45)约 0.45。
  // 旧行为(不看位置):第一轮 R1 找值最接近的候选——C2 值恰好等于 40(diff=0)
  // 胜过 C1(diff=4)→ R1 误配到远在 [1000,1000] 的 C2(空间无关却计入 matched)。
  // 第二轮 R2 只剩 C1 可配,diff=1,超出 R2 的容差 0.45 → 计入 wrongValue,但
  // ref.at([1000,1000]) 与 got.at([0,0]) 相距甚远——同样是空间无关的误配。
  const reference: AnswerSet = {
    dims: [
      mkDim({ value: 40, at: [0, 0] }), // R1
      mkDim({ value: 45, at: [1000, 1000] }), // R2
    ],
    clusters: [{ center: [500, 500], bbox: [0, 0, 1000, 1000] }],
  };
  const candidate: AnswerSet = {
    dims: [
      mkDim({ value: 44, at: [0, 0] }), // C1:位置贴 R1,值贴 R2
      mkDim({ value: 40, at: [1000, 1000] }), // C2:位置贴 R2,值精确等于 R1
    ],
    clusters: reference.clusters,
  };
  const dist = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]); // ≈1414

  it('缺省(无 posTol)= 旧行为:按值凑近误配成 1 matched(位置对不上)+ 1 wrongValue(位置也对不上)', () => {
    const r = compareAnnotations(candidate, reference);
    expect(r.matched).toBe(1);
    expect(r.wrongValue).toHaveLength(1);
    expect(r.missed).toHaveLength(0);
    // 误配的实锤:wrongValue 那对 ref/got 的位置相距甚远(空间无关却被凑成一对)。
    expect(dist(r.wrongValue[0].ref.at, r.wrongValue[0].got.at)).toBeGreaterThan(100);
  });

  it('传 posTol(远小于两簇跨度 ~1414,远大于同位置的 0)→ 按位置正确配对,两条都 wrongValue 但位置吻合', () => {
    const r = compareAnnotations(candidate, reference, { posTol: 10 });
    // 位置约束下,值凑近的跨簇配对被拒绝:两条参考都只能配到"贴着自己"的候选,
    // 而各自的值都超出值容差 → 2 条 wrongValue,0 条 matched(不再有假 matched),
    // 且每一对 ref/got 位置一致(未越界误配)。
    expect(r.matched).toBe(0);
    expect(r.wrongValue).toHaveLength(2);
    expect(r.missed).toHaveLength(0);
    for (const { ref, got } of r.wrongValue) {
      expect(dist(ref.at, got.at)).toBeLessThanOrEqual(10);
    }
  });

  it('posTol 严于两簇跨度但仍允许同位置 → coverage 不变(仍全"找到位置"),valueAccuracy 从假 0.5 变真 0(真实是两条值都错)', () => {
    const withoutPosTol = compareAnnotations(candidate, reference);
    const withPosTol = compareAnnotations(candidate, reference, { posTol: 10 });
    expect(withoutPosTol.valueAccuracy).toBeCloseTo(0.5, 6); // 假象:1 matched / 2
    expect(withPosTol.valueAccuracy).toBe(0); // 真实:0 matched / 2(两条值确实都错)
    expect(withoutPosTol.coverage).toBe(1);
    expect(withPosTol.coverage).toBe(1); // coverage 本身不受影响(两条"位置"都仍算标了)
  });
});

describe('compareAnnotations: posTol 用 featureAnchor(界线锚点)而非 at(尺寸线定义点)——核心修复场景', () => {
  const mkDim = (over: Partial<AnswerDim>): AnswerDim => {
    const base: AnswerDim = { kind: 'linear', value: 40, raw: '40', viewCluster: 0, at: [0, 0], featureAnchor: [0, 0], ...over };
    if (!('featureAnchor' in over)) base.featureAnchor = base.at;
    return base;
  };

  // 同一个真实特征,客户与我们标注时尺寸线(at,组码 10)偏移量不同(纯绘图习惯,
  // 与几何无关)——但界线触到的几何点(featureAnchor,组码 13/23、14/24 中点)
  // 完全重合。at 相距 500(远超任何合理 posTol);featureAnchor 相距 0。
  const reference: AnswerSet = {
    dims: [mkDim({ kind: 'linear', value: 40, viewCluster: 0, at: [0, 500], featureAnchor: [50, 50] })],
    clusters: [{ center: [50, 50], bbox: [0, 0, 100, 100] }],
  };
  const candidate: AnswerSet = {
    dims: [mkDim({ kind: 'linear', value: 40, viewCluster: 0, at: [0, -500], featureAnchor: [50, 50] })],
    clusters: reference.clusters,
  };

  it('featureAnchor 重合 + posTol=5(远小于 at 间距 1000)→ 匹配成功(1 matched)', () => {
    const r = compareAnnotations(candidate, reference, { posTol: 5 });
    expect(r.matched).toBe(1);
    expect(r.missed).toHaveLength(0);
    expect(r.wrongValue).toHaveLength(0);
  });

  it('若仍按旧的 at 做位置约束,posTol=5 会因 at 相距 1000 而误判不匹配——这正是本修复要消除的场景', () => {
    // 直接验证 at 确实相距甚远(旧实现的失效前提),防止本测试因未来重构而
    // 失去意义(featureAnchor 恰好等于 at 之类的退化情形)。
    const dist = Math.hypot(
      reference.dims[0].at[0] - candidate.dims[0].at[0],
      reference.dims[0].at[1] - candidate.dims[0].at[1],
    );
    expect(dist).toBeGreaterThan(100);
    // 且 featureAnchor 确实重合(距离 0),两个前提同时成立,上一个 it 的
    // "匹配成功"才能证明 compareAnnotations 真的改用了 featureAnchor。
    const anchorDist = Math.hypot(
      reference.dims[0].featureAnchor[0] - candidate.dims[0].featureAnchor[0],
      reference.dims[0].featureAnchor[1] - candidate.dims[0].featureAnchor[1],
    );
    expect(anchorDist).toBe(0);
  });
});
