import { describe, it, expect } from 'vitest';
import iconv from 'iconv-lite';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { injectEntities, scanLines } from '../../src/draft/dxf-inject.js';
import type { InjectionResult } from '../../src/draft/dxf-inject.js';
import type { DxfDocument } from '../../src/draft/dxf-model.js';
import { mk, MINI } from './dxf-fixtures.js';

/**
 * 强字节保留断言:用 splices 从输出 Buffer 精确切除全部插入区间,
 * 再从两侧各去掉 $HANDSEED 值行(唯一允许的原地替换),剩余字节必须与原始 Buffer 逐字节相等。
 */
function expectBytePreservation(doc: DxfDocument, result: InjectionResult) {
  let out = result.buf;
  for (const s of [...result.splices].sort((a, b) => b.offset - a.offset)) {
    out = Buffer.concat([out.subarray(0, s.offset), out.subarray(s.offset + s.bytes)]);
  }
  const cutLine = (buf: Buffer, lineIdx: number) => {
    const l = scanLines(buf)[lineIdx];
    return Buffer.concat([buf.subarray(0, l.start), buf.subarray(l.eolEnd)]);
  };
  const rawLines = scanLines(doc.raw);
  expect(scanLines(out).length).toBe(rawLines.length); // 切除插入后行结构一致
  const h = doc.handseedValueLine;
  const expected = h >= 0 ? cutLine(doc.raw, h) : doc.raw;
  const actual = h >= 0 ? cutLine(out, h) : out;
  expect(actual.equals(expected)).toBe(true);
}

describe('dxf-inject', () => {
  const gbkBuf = iconv.encode(MINI, 'gbk');

  it('注入 1 条 LINE:句柄分配/HANDSEED 更新/其余字节逐字节不动', () => {
    const doc = parseDxf(gbkBuf);
    const result = injectEntities(
      doc,
      [mk([[0, 'LINE'], [10, '0'], [20, '0'], [11, '1'], [21, '1']]).trim()],
      { layer: '7标注' },
    );
    const { buf, newHandles, splices, ensured } = result;
    expect(newHandles).toEqual(['FFFF']);
    const re = parseDxf(buf);
    expect(re.entities.filter((e) => e.type === 'LINE')).toHaveLength(2);
    expect(re.entities.at(-1)).toMatchObject({ handle: 'FFFF', layer: '7标注' });
    expect(parseInt(re.handseed, 16)).toBe(parseInt('FFFF', 16) + 1);
    expect(splices).toHaveLength(1);
    expect(splices[0].atLine).toBe(doc.entitiesEndsecLine);
    expect(ensured).toEqual({ layer: 'existed', dimStyle: 'existed' });
    expectBytePreservation(doc, result);
  });

  it('非规范 GBK 字节保真:A3 A0 经注入后原样保留(iconv 往返会把它改写为 A1 A1)', () => {
    // 前提确认:iconv 的 GBK decode→encode 对 A3 A0 非恒等(这正是禁止全文件重编码的原因)
    const roundtrip = iconv.encode(iconv.decode(Buffer.from([0xa3, 0xa0]), 'gbk'), 'gbk');
    expect(roundtrip.equals(Buffer.from([0xa3, 0xa0]))).toBe(false);

    // 把 MINI 中 TEXT 实体的文字值 '零件' 的字节替换为非规范序列 A3 A0
    const target = iconv.encode('零件', 'gbk');
    const idx = gbkBuf.indexOf(target);
    expect(idx).toBeGreaterThan(-1);
    const rawWithOddBytes = Buffer.concat([
      gbkBuf.subarray(0, idx),
      Buffer.from([0xa3, 0xa0]),
      gbkBuf.subarray(idx + target.length),
    ]);
    const doc = parseDxf(rawWithOddBytes);
    const result = injectEntities(
      doc,
      [mk([[0, 'LINE'], [10, '0'], [20, '0'], [11, '1'], [21, '1']]).trim()],
      { layer: '7标注' },
    );
    expect(result.buf.indexOf(Buffer.from([0xa3, 0xa0]))).toBeGreaterThan(-1);
    expectBytePreservation(doc, result);
  });

  it('CRLF 文件:注入后 EOL 保真(无裸 LF),字节保留断言同样通过', () => {
    const crlfBuf = iconv.encode(MINI.replace(/\n/g, '\r\n'), 'gbk');
    const doc = parseDxf(crlfBuf);
    const result = injectEntities(
      doc,
      [mk([[0, 'TEXT'], [10, '0'], [20, '0'], [40, '3.5'], [1, '技术要求']]).trim()],
      { layer: '7标注' },
    );
    // 输出中每个 0x0A 前必须是 0x0D
    for (let i = 0; i < result.buf.length; i++) {
      if (result.buf[i] === 0x0a) expect(result.buf[i - 1]).toBe(0x0d);
    }
    expect(
      parseDxf(result.buf).entities.some((e) => e.type === 'TEXT' && (e as any).text === '技术要求'),
    ).toBe(true);
    expectBytePreservation(doc, result);
  });

  it('ensureLayer: 缺失图层被追加进 LAYER 表(ensured.layer="added")', () => {
    const doc = parseDxf(gbkBuf);
    const result = injectEntities(doc, [], { layer: '9新层', ensureLayer: true });
    expect(parseDxf(result.buf).layers).toContain('9新层');
    expect(result.ensured).toEqual({ layer: 'added', dimStyle: 'existed' });
    expectBytePreservation(doc, result);
  });

  it('ensureLayer no-op: 图层已存在则不追加(ensured.layer="existed",输出与原始逐字节相等)', () => {
    const doc = parseDxf(gbkBuf);
    const result = injectEntities(doc, [], { layer: '7标注', ensureLayer: true });
    expect(result.ensured).toEqual({ layer: 'existed', dimStyle: 'existed' });
    expect(result.splices).toHaveLength(0);
    expect(result.buf.equals(doc.raw)).toBe(true); // 无实体、无追加 → 完全恒等
  });

  it('ensureDimStyle: 缺失样式被追加进 DIMSTYLE 表;已存在则 no-op', () => {
    const doc = parseDxf(gbkBuf);
    const added = injectEntities(doc, [], { layer: '7标注', ensureDimStyle: 'GB-25' });
    expect(parseDxf(added.buf).dimStyles).toContain('GB-25');
    expect(added.ensured).toEqual({ layer: 'existed', dimStyle: 'added' });
    expectBytePreservation(doc, added);

    const noop = injectEntities(doc, [], { layer: '7标注', ensureDimStyle: 'GB-35' });
    expect(noop.ensured.dimStyle).toBe('existed');
    expect(noop.buf.equals(doc.raw)).toBe(true);
  });

  it('ensureDimStyle: DIMSTYLE 表整体缺失时不静默,返回 "table-missing"', () => {
    // 构造一份完全没有 DIMSTYLE 表(TABLES 段只有 LAYER)的 mini DXF:
    // findTableEndtabLine('DIMSTYLE') 找不到该 TABLE,旧版行为会把这种情况和
    // "样式已存在"一样计为 false(静默、不可区分);新版须显式暴露为 'table-missing'。
    const noDimStyleTableDxf = mk([
      [0, 'SECTION'], [2, 'HEADER'],
      [9, '$ACADVER'], [1, 'AC1015'],
      [9, '$DWGCODEPAGE'], [3, 'ANSI_936'],
      [9, '$HANDSEED'], [5, 'FFFF'],
      [0, 'ENDSEC'],
      [0, 'SECTION'], [2, 'TABLES'],
      [0, 'TABLE'], [2, 'LAYER'], [5, '2'], [330, '0'], [100, 'AcDbSymbolTable'], [70, '1'],
      [0, 'LAYER'], [5, '10'], [330, '2'], [100, 'AcDbSymbolTableRecord'], [100, 'AcDbLayerTableRecord'], [2, '0'], [70, '0'],
      [0, 'ENDTAB'],
      [0, 'ENDSEC'],
      [0, 'SECTION'], [2, 'ENTITIES'],
      [0, 'LINE'], [5, 'B1'], [8, '0'], [10, '0'], [20, '0'], [11, '10'], [21, '20'],
      [0, 'ENDSEC'], [0, 'EOF'],
    ]);
    const doc = parseDxf(iconv.encode(noDimStyleTableDxf, 'gbk'));
    expect(doc.dimStyles).toEqual([]);
    const result = injectEntities(doc, [], { layer: '0', ensureDimStyle: 'GB-35' });
    expect(result.ensured).toEqual({ layer: 'existed', dimStyle: 'table-missing' });
    expect(result.splices).toHaveLength(0);
    expect(result.buf.equals(doc.raw)).toBe(true); // 无处可插,输出应与原始完全恒等
  });

  it('$HANDSEED 缺失: 抛 E_DXF_PARSE,不再静默产出 NaN 句柄', () => {
    const noSeedDxf = mk([
      [0, 'SECTION'], [2, 'HEADER'],
      [9, '$ACADVER'], [1, 'AC1015'],
      [0, 'ENDSEC'],
      [0, 'SECTION'], [2, 'ENTITIES'],
      [0, 'LINE'], [5, 'B1'], [8, '0'], [10, '0'], [20, '0'], [11, '10'], [21, '20'],
      [0, 'ENDSEC'], [0, 'EOF'],
    ]);
    const doc = parseDxf(iconv.encode(noSeedDxf, 'gbk'));
    expect(doc.handseed).toBe('');
    expect(() =>
      injectEntities(doc, [mk([[0, 'LINE'], [10, '0'], [20, '0'], [11, '1'], [21, '1']]).trim()], { layer: '0' }),
    ).toThrowError(expect.objectContaining({ code: 'E_DXF_PARSE' }));
  });

  it('实体自带 5/8 组码:句柄被替换为新分配值,图层保留原值', () => {
    const doc = parseDxf(gbkBuf);
    const text = mk([
      [0, 'LINE'], [5, 'DEADBEEF'], [8, '既有层'], [10, '0'], [20, '0'], [11, '1'], [21, '1'],
    ]).trim();
    const result = injectEntities(doc, [text], { layer: '7标注' });
    const last = parseDxf(result.buf).entities.at(-1);
    expect(last).toMatchObject({ type: 'LINE', handle: 'FFFF', layer: '既有层' });
    expectBytePreservation(doc, result);
  });

  it('单次注入 3 实体:句柄 FFFF→10000→10001 进位,HANDSEED=10002', () => {
    const doc = parseDxf(gbkBuf);
    const texts = [0, 1, 2].map((i) =>
      mk([[0, 'LINE'], [10, String(i)], [20, '0'], [11, String(i)], [21, '1']]).trim(),
    );
    const result = injectEntities(doc, texts, { layer: '7标注' });
    expect(result.newHandles).toEqual(['FFFF', '10000', '10001']);
    const re = parseDxf(result.buf);
    expect(re.handseed).toBe('10002');
    expect(re.entities.filter((e) => e.type === 'LINE')).toHaveLength(4);
    expectBytePreservation(doc, result);
  });

  it('GBK 中文注入 roundtrip', () => {
    const doc = parseDxf(gbkBuf);
    const result = injectEntities(
      doc,
      [mk([[0, 'TEXT'], [10, '0'], [20, '0'], [40, '3.5'], [1, '技术要求']]).trim()],
      { layer: '7标注' },
    );
    expect(
      parseDxf(result.buf).entities.some((e) => e.type === 'TEXT' && (e as any).text === '技术要求'),
    ).toBe(true);
    expectBytePreservation(doc, result);
  });
});
