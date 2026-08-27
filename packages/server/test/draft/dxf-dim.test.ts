import { describe, it, expect } from 'vitest';
import iconv from 'iconv-lite';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { injectEntities } from '../../src/draft/dxf-inject.js';
import {
  linearDim,
  diameterDimOnSection,
  radiusDim,
  angularDim,
  leaderNote,
  splitLeaderNote,
} from '../../src/draft/dxf-dim.js';
import { MINI } from './dxf-fixtures.js';

describe('dxf-dim', () => {
  const gbkBuf = iconv.encode(MINI, 'gbk');

  it('linearDim 水平: dimType=0, defpoint 落在尺寸线 Y, 界线 13/23=(x1,y1) 14/24=(x2,y2)', () => {
    const doc = parseDxf(gbkBuf);
    const txt = linearDim({ x1: 0, y1: 0, x2: 10, y2: 0, dimLineY: -8, angle: 0, style: 'GB-35' });
    // 界线点 13/23=(0,0)、14/24=(10,0):parseDxf 的 DIMENSION 模型不暴露这些组码,
    // 用原始文本断言(锚定在 AcDbAlignedDimension 子类标记之后,组码/值严格逐行连续,
    // 不会误匹配到坐标值行)。
    expect(txt).toContain(
      '100\nAcDbAlignedDimension\n13\n0\n23\n0\n14\n10\n24\n0\n100\nAcDbRotatedDimension',
    );
    const result = injectEntities(doc, [txt], { layer: '7标注' });
    const re = parseDxf(result.buf);
    const dim = re.entities.at(-1);
    expect(dim).toMatchObject({
      type: 'DIMENSION',
      dimType: 0,
      defY: -8,
      dimStyle: 'GB-35',
      textOverride: '',
    });
  });

  it('linearDim 竖直: angle=90 时组码 50=90(经 dimStyle/defpoint 间接验证走了竖直分支)', () => {
    const doc = parseDxf(gbkBuf);
    const txt = linearDim({ x1: 0, y1: 0, x2: 0, y2: 10, dimLineX: 6, angle: 90, style: 'GB-35' });
    expect(txt).toMatch(/\n50\n90\b/);
    const result = injectEntities(doc, [txt], { layer: '7标注' });
    const re = parseDxf(result.buf);
    const dim = re.entities.at(-1);
    expect(dim).toMatchObject({ type: 'DIMENSION', dimType: 0, defX: 6 });
  });

  it('diameterDimOnSection: 线性尺寸 + 文字覆盖 %%c10', () => {
    const doc = parseDxf(gbkBuf);
    const txt = diameterDimOnSection({ xLeft: -5, xRight: 5, y: 0, dimLineY: 12, style: 'GB-35', text: '%%c10' });
    const result = injectEntities(doc, [txt], { layer: '7标注' });
    const re = parseDxf(result.buf);
    const dim = re.entities.at(-1);
    expect(dim).toMatchObject({ type: 'DIMENSION', dimType: 0, textOverride: '%%c10', defY: 12 });
  });

  it('radiusDim: dimType=4, defpoint=圆心, 文字覆盖可选', () => {
    const doc = parseDxf(gbkBuf);
    const txt = radiusDim({ cx: 50, cy: 50, px: 58, py: 50, style: 'GB-35', textOverride: 'R8' });
    const result = injectEntities(doc, [txt], { layer: '7标注' });
    const re = parseDxf(result.buf);
    const dim = re.entities.at(-1);
    expect(dim).toMatchObject({ type: 'DIMENSION', dimType: 4, defX: 50, defY: 50, textOverride: 'R8', dimStyle: 'GB-35' });
  });

  it('angularDim: dimType=2, defpoint=第二线起点, 11/21=弧线定位点, 15/25与16/26 原始文本断言', () => {
    const doc = parseDxf(gbkBuf);
    // 非退化坐标(每个字段值互不相同),字段映射串位在下方断言里会被发现
    const txt = angularDim({
      x1a: 1, y1a: 2, x1b: 11, y1b: 2,
      x2a: 3, y2a: 4, x2b: 3, y2b: 14,
      arcX: 7, arcY: 9,
      style: 'GB-35',
    });
    // 第一线端点 13/23=(1,2) 14/24=(11,2);第二线终点 15/25=(3,14);弧线定位点 16/26=(7,9)
    // ——parseDxf 不暴露这些组码,用原始文本断言(组码/值逐行连续,锚定子类标记)。
    expect(txt).toContain(
      '100\nAcDb2LineAngularDimension\n13\n1\n23\n2\n14\n11\n24\n2\n15\n3\n25\n14\n16\n7\n26\n9',
    );
    const result = injectEntities(doc, [txt], { layer: '7标注' });
    const re = parseDxf(result.buf);
    const dim = re.entities.at(-1);
    expect(dim).toMatchObject({
      type: 'DIMENSION',
      dimType: 2,
      dimStyle: 'GB-35',
      defX: 3, defY: 4, // 10/20 = 第二线起点 (x2a,y2a)
      textMidX: 7, textMidY: 9, // 11/21 = 弧线定位点 (arcX,arcY)
    });
  });

  it('leaderNote: LEADER + MTEXT 拆分后各自成实体, MTEXT 文本正确', () => {
    const doc = parseDxf(gbkBuf);
    const combined = leaderNote({ x: 1, y: 1, tx: 20, ty: 20, text: '淬火 HRC45-50', style: 'GB-35' });
    const [leaderTxt, mtextTxt] = splitLeaderNote(combined);
    expect(leaderTxt.startsWith('0\nLEADER')).toBe(true);
    expect(mtextTxt.startsWith('0\nMTEXT')).toBe(true);

    const result = injectEntities(doc, [leaderTxt, mtextTxt], { layer: '7标注' });
    expect(result.newHandles).toHaveLength(2);
    const re = parseDxf(result.buf);
    const last2 = re.entities.slice(-2);
    // LEADER 不在 DxfEntity 的已知联合类型内,解析器兜底为 UNKNOWN(rawType='LEADER')——
    // 这与 Task 1 既有的 UNKNOWN 兜底机制一致,不属于本任务扩展范围。
    expect(last2[0]).toMatchObject({ type: 'UNKNOWN', rawType: 'LEADER' });
    expect(last2[1]).toMatchObject({ type: 'MTEXT', text: '淬火 HRC45-50', x: 20, y: 20 });
    // LEADER 创建标志 73=0(带文字注释创建;3 是"无注释"——规范值勿混)
    expect(leaderTxt).toContain('\n73\n0\n');
  });

  it('splitLeaderNote 边界安全: 坐标值恰为 0 时不误判分割点', () => {
    const combined = leaderNote({ x: 0, y: 0, tx: 0, ty: 0, text: 'A', style: 'GB-35' });
    const [leaderTxt, mtextTxt] = splitLeaderNote(combined);
    expect(leaderTxt.startsWith('0\nLEADER')).toBe(true);
    expect(mtextTxt.startsWith('0\nMTEXT')).toBe(true);
  });

  it('linearDim/radiusDim/diameterDimOnSection 均不写组码 2(块名)——依赖 REGEN 重建', () => {
    const texts = [
      linearDim({ x1: 0, y1: 0, x2: 10, y2: 0, dimLineY: -8, angle: 0, style: 'GB-35' }),
      radiusDim({ cx: 50, cy: 50, px: 58, py: 50, style: 'GB-35' }),
      diameterDimOnSection({ xLeft: -5, xRight: 5, y: 0, dimLineY: 12, style: 'GB-35', text: '%%c10' }),
    ];
    for (const t of texts) {
      // 组码 2(块名)必须不出现;文本行严格按 "code\nvalue" 交替,故用整行匹配避免误伤坐标值。
      const lines = t.split('\n');
      const hasCode2 = lines.some((line, i) => i % 2 === 0 && line === '2');
      expect(hasCode2).toBe(false);
    }
  });
});
