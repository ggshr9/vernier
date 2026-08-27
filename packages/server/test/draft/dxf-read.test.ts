import { describe, it, expect } from 'vitest';
import iconv from 'iconv-lite';
import { parseDxf, detectDxfEncoding } from '../../src/draft/dxf-read.js';
import { mk, MINI } from './dxf-fixtures.js';

describe('dxf-read', () => {
  const gbkBuf = iconv.encode(MINI, 'gbk');

  it('编码探测: ANSI_936 → gbk', () => expect(detectDxfEncoding(gbkBuf)).toBe('gbk'));

  it('解析文档结构', () => {
    const d = parseDxf(gbkBuf);
    expect(d.version).toBe('AC1015');
    expect(d.handseed).toBe('FFFF');
    expect(d.layers).toContain('7标注');
    expect(d.dimStyles).toContain('GB-35');
    expect(d.blocks[0].name).toBe('V1');
    expect(d.blocks[0].entities[0].type).toBe('LINE');
    const [line, circle, text, dim] = d.entities;
    expect(line).toMatchObject({ type: 'LINE', x2: 10, y2: 20 });
    expect(circle).toMatchObject({ type: 'CIRCLE', cx: 50, r: 8 });
    expect(text).toMatchObject({ type: 'TEXT', text: '零件', layer: '7标注' });
    expect(dim).toMatchObject({ type: 'DIMENSION', dimType: 0, measurement: 10, dimStyle: 'GB-35' });
    expect(d.entitiesEndsecLine).toBeGreaterThan(0);
  });

  it('handseedValueLine 指向 $HANDSEED 的值所在行(可直接原地替换)', () => {
    const d = parseDxf(gbkBuf);
    const decoded = iconv.decode(gbkBuf, 'gbk');
    const lines = decoded.split(/\r\n|\r|\n/);
    expect(lines[d.handseedValueLine]).toBe('FFFF');
  });

  it('entitiesEndsecLine 指向 ENTITIES 段 ENDSEC 的组码 0 行', () => {
    const d = parseDxf(gbkBuf);
    const decoded = iconv.decode(gbkBuf, 'gbk');
    const lines = decoded.split(/\r\n|\r|\n/);
    expect(lines[d.entitiesEndsecLine].trim()).toBe('0');
    expect(lines[d.entitiesEndsecLine + 1]).toBe('ENDSEC');
  });

  it('真实 DXF 块头布局(5/330/100/8/100 在组码 2 之前)也能解析出块名与基点', () => {
    // R2000+ 真实布局:0/BLOCK, 5, 330, 100/AcDbEntity, 8, 100/AcDbBlockBegin,
    // 2/<name>, 70, 10/20/30(基点), 3/<name>, 1/<xref>——块名不紧跟 0/BLOCK。
    const real = mk([
      [0, 'SECTION'], [2, 'HEADER'],
      [9, '$ACADVER'], [1, 'AC1015'],
      [9, '$HANDSEED'], [5, '100'],
      [0, 'ENDSEC'],
      [0, 'SECTION'], [2, 'BLOCKS'],
      [0, 'BLOCK'], [5, '20'], [330, '1F'], [100, 'AcDbEntity'], [8, '0'],
      [100, 'AcDbBlockBegin'], [2, 'REALBLK'], [70, '0'],
      [10, '100'], [20, '200'], [30, '0'], [3, 'REALBLK'], [1, ''],
      [0, 'LINE'], [5, 'A1'], [8, '0'], [10, '100'], [20, '200'], [11, '140'], [21, '200'],
      [0, 'ENDBLK'], [5, '21'],
      [0, 'ENDSEC'],
      [0, 'SECTION'], [2, 'ENTITIES'],
      [0, 'LINE'], [5, 'B1'], [8, '0'], [10, '0'], [20, '0'], [11, '1'], [21, '1'],
      [0, 'ENDSEC'], [0, 'EOF'],
    ]);
    const d = parseDxf(Buffer.from(real, 'utf8'));
    expect(d.blocks).toHaveLength(1);
    expect(d.blocks[0].name).toBe('REALBLK'); // 旧实现读 body[k+1](组码 5)会得空串
    expect(d.blocks[0].basePoint).toEqual([100, 200]);
    expect(d.blocks[0].entities).toHaveLength(1);
    expect(d.blocks[0].entities[0]).toMatchObject({ type: 'LINE', x1: 100, y2: 200 });
  });

  it('MINI 简化块头(2 紧跟 0/BLOCK,无 10/20)仍兼容:名称正确,basePoint 缺省', () => {
    const d = parseDxf(gbkBuf);
    expect(d.blocks[0].name).toBe('V1');
    expect(d.blocks[0].basePoint).toBeUndefined();
  });

  it('真实 DXF 表项布局(5/330/100×2 在组码 2 之前)也能解析出 LAYER/DIMSTYLE 名', () => {
    // MINI 的 TABLES 段即真实布局(见 dxf-fixtures.ts):旧实现读 body[k+1]
    // (组码 5/105)会得全空串,ensureLayer/ensureDimStyle 去重随之失效。
    const d = parseDxf(gbkBuf);
    expect(d.layers).toEqual(['0', '7标注']);
    expect(d.dimStyles).toEqual(['GB-35']);
  });

  it('简化表项布局(2 紧跟记录起始)仍兼容(dxf-inject 追加的最小条目即此布局)', () => {
    const simple = mk([
      [0, 'SECTION'], [2, 'HEADER'],
      [9, '$ACADVER'], [1, 'AC1015'],
      [9, '$HANDSEED'], [5, '100'],
      [0, 'ENDSEC'],
      [0, 'SECTION'], [2, 'TABLES'],
      [0, 'TABLE'], [2, 'LAYER'], [0, 'LAYER'], [2, 'CALIPER_TEST'], [70, '0'], [0, 'ENDTAB'],
      [0, 'TABLE'], [2, 'DIMSTYLE'], [0, 'DIMSTYLE'], [2, 'GB-25'], [70, '0'], [0, 'ENDTAB'],
      [0, 'ENDSEC'],
      [0, 'SECTION'], [2, 'ENTITIES'], [0, 'ENDSEC'], [0, 'EOF'],
    ]);
    const d = parseDxf(Buffer.from(simple, 'utf8'));
    expect(d.layers).toEqual(['CALIPER_TEST']);
    expect(d.dimStyles).toEqual(['GB-25']);
  });

  it('损坏输入 → E_DXF_PARSE', () => {
    expect(() => parseDxf(Buffer.from('not a dxf'))).toThrowError(
      expect.objectContaining({ code: 'E_DXF_PARSE' }));
  });

  it('缺少 ENDSEC → E_DXF_PARSE', () => {
    const broken = mk([[0, 'SECTION'], [2, 'HEADER'], [9, '$ACADVER'], [1, 'AC1015']]);
    expect(() => parseDxf(Buffer.from(broken, 'utf8'))).toThrowError(
      expect.objectContaining({ code: 'E_DXF_PARSE' }));
  });

  describe('实体类型覆盖', () => {
    const doc = mk([
      [0, 'SECTION'], [2, 'HEADER'],
      [9, '$ACADVER'], [1, 'AC1015'],
      [9, '$HANDSEED'], [5, '100'],
      [0, 'ENDSEC'],
      [0, 'SECTION'], [2, 'ENTITIES'],
      [0, 'ARC'], [5, 'C1'], [8, '0'], [10, '0'], [20, '0'], [40, '5'], [50, '0'], [51, '90'],
      [0, 'LWPOLYLINE'], [5, 'C2'], [8, '0'], [70, '1'],
        [10, '0'], [20, '0'], [10, '10'], [20, '0'], [10, '10'], [20, '10'],
      [0, 'LWPOLYLINE'], [5, 'C3'], [8, '0'], [70, '0'], [10, '0'], [20, '0'], [10, '5'], [20, '0'],
      [0, 'MTEXT'], [5, 'C4'], [8, '0'], [10, '1'], [20, '1'], [1, '多行'], [3, '文字'],
      [0, 'INSERT'], [5, 'C5'], [8, '0'], [2, 'V1'], [10, '3'], [20, '4'], [41, '2'], [42, '1.5'], [50, '90'],
      [0, 'DIMENSION'], [5, 'C6'], [8, '0'], [3, 'GB-35'], [70, '0'], [10, '0'], [20, '0'], [11, '1'], [21, '1'], [1, ''],
      [0, 'DIMENSION'], [5, 'C8'], [8, '0'], [3, 'GB-35'], [70, '0'], [10, '0'], [20, '0'], [11, '1'], [21, '1'], [42, '-1'], [1, ''],
      [0, 'ACAD_PROXY_ENTITY'], [5, 'C7'], [8, '0'],
      [0, 'ENDSEC'], [0, 'EOF'],
    ]);
    const d = parseDxf(Buffer.from(doc, 'utf8'));

    it('ARC 解析', () => {
      expect(d.entities[0]).toMatchObject({ type: 'ARC', cx: 0, cy: 0, r: 5, a1: 0, a2: 90 });
    });

    it('LWPOLYLINE 闭合标志与顶点', () => {
      expect(d.entities[1]).toMatchObject({
        type: 'LWPOLYLINE', closed: true,
        pts: [[0, 0], [10, 0], [10, 10]],
      });
      expect(d.entities[2]).toMatchObject({ type: 'LWPOLYLINE', closed: false });
    });

    it('MTEXT 拼接分段文字', () => {
      expect(d.entities[3]).toMatchObject({ type: 'MTEXT', text: '文字多行' });
    });

    it('INSERT 解析块引用/缩放/旋转', () => {
      expect(d.entities[4]).toMatchObject({
        type: 'INSERT', blockName: 'V1', x: 3, y: 4, sx: 2, sy: 1.5, rot: 90,
      });
    });

    it('DIMENSION 缺省组码 42 → measurement=null', () => {
      expect(d.entities[5]).toMatchObject({ type: 'DIMENSION', measurement: null });
    });

    it('DIMENSION 组码 42 字面值 -1(未存实测值)→ measurement=null', () => {
      expect(d.entities[6]).toMatchObject({ type: 'DIMENSION', handle: 'C8', measurement: null });
    });

    it('未知实体 → UNKNOWN 兜底保留 rawType', () => {
      expect(d.entities[7]).toMatchObject({ type: 'UNKNOWN', rawType: 'ACAD_PROXY_ENTITY', handle: 'C7' });
    });
  });

  describe('DIMENSION 界线定义点(组码 13/23、14/24)', () => {
    it('带 13/23、14/24 → 解析出 ext1/ext2(界线触到的几何点)', () => {
      const doc = mk([
        [0, 'SECTION'], [2, 'HEADER'],
        [9, '$ACADVER'], [1, 'AC1015'],
        [9, '$HANDSEED'], [5, '100'],
        [0, 'ENDSEC'],
        [0, 'SECTION'], [2, 'ENTITIES'],
        [0, 'DIMENSION'], [5, 'D1'], [8, '0'], [3, 'GB-35'], [70, '0'],
          [10, '25'], [20, '-5'], [11, '25'], [21, '-8'],
          [13, '20'], [23, '0'], [14, '30'], [24, '0'],
          [42, '10'], [1, ''],
        [0, 'ENDSEC'], [0, 'EOF'],
      ]);
      const d = parseDxf(Buffer.from(doc, 'utf8'));
      expect(d.entities[0]).toMatchObject({
        type: 'DIMENSION', ext1: [20, 0], ext2: [30, 0],
      });
    });

    it('缺 13/23、14/24(如直径/半径/角度标注)→ ext1/ext2 均为 undefined(向后兼容)', () => {
      const doc = mk([
        [0, 'SECTION'], [2, 'HEADER'],
        [9, '$ACADVER'], [1, 'AC1015'],
        [9, '$HANDSEED'], [5, '100'],
        [0, 'ENDSEC'],
        [0, 'SECTION'], [2, 'ENTITIES'],
        [0, 'DIMENSION'], [5, 'D1'], [8, '0'], [3, 'GB-35'], [70, '4'],
          [10, '50'], [20, '50'], [11, '55'], [21, '55'], [42, '15'], [1, ''],
        [0, 'ENDSEC'], [0, 'EOF'],
      ]);
      const d = parseDxf(Buffer.from(doc, 'utf8'));
      expect(d.entities[0]).toMatchObject({ type: 'DIMENSION' });
      const dim = d.entities[0] as Extract<typeof d.entities[0], { type: 'DIMENSION' }>;
      expect(dim.ext1).toBeUndefined();
      expect(dim.ext2).toBeUndefined();
    });
  });

  describe('编码探测边界', () => {
    it('纯 ASCII 无 $DWGCODEPAGE → ascii', () => {
      const plain = mk([[0, 'SECTION'], [2, 'HEADER'], [9, '$ACADVER'], [1, 'AC1015'], [0, 'ENDSEC']]);
      expect(detectDxfEncoding(Buffer.from(plain, 'ascii'))).toBe('ascii');
    });

    it('无 $DWGCODEPAGE 但内容为 UTF-8 中文 → utf8 启发式', () => {
      const withCjk = mk([
        [0, 'SECTION'], [2, 'HEADER'], [9, '$ACADVER'], [1, 'AC1015'], [0, 'ENDSEC'],
        [0, 'SECTION'], [2, 'ENTITIES'], [0, 'TEXT'], [5, 'D1'], [8, '0'], [1, '你好'], [0, 'ENDSEC'],
      ]);
      expect(detectDxfEncoding(Buffer.from(withCjk, 'utf8'))).toBe('utf8');
    });

    it('不支持的代码页 → E_DXF_ENCODING', () => {
      const weird = mk([
        [0, 'SECTION'], [2, 'HEADER'],
        [9, '$ACADVER'], [1, 'AC1015'],
        [9, '$DWGCODEPAGE'], [3, 'ANSI_950'],
        [0, 'ENDSEC'],
      ]);
      expect(() => detectDxfEncoding(Buffer.from(weird, 'ascii'))).toThrowError(
        expect.objectContaining({ code: 'E_DXF_ENCODING' }));
    });
  });
});
