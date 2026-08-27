import iconv from 'iconv-lite';
import { CaliperError } from '../errors.js';
import type { DxfBlock, DxfDocument, DxfEntity, DxfPair } from './dxf-model.js';

function parseErr(msg: string): CaliperError {
  return new CaliperError('E_DXF_PARSE', `DXF 解析失败:${msg}`, '请检查文件是否为有效的 DXF ASCII 文件');
}

function isAsciiBuffer(buf: Buffer): boolean {
  for (const b of buf) if (b > 0x7f) return false;
  return true;
}

/** 严格校验字节序列是否为合法 UTF-8(非法序列会抛错,而非静默替换为 U+FFFD)。 */
function isValidUtf8(buf: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

/**
 * 探测 DXF 文件编码。
 * 优先读取 HEADER 段 `$DWGCODEPAGE`(纯 ASCII 结构,不受实际编码影响,故直接以
 * latin1 逐字节解码扫描即可,不依赖编码探测结果):ANSI_936 → gbk。
 * 缺失时启发式:纯 ASCII 字节 → ascii;否则尝试 GBK 解码,若得到中文字符 → gbk;否则 utf8。
 */
export function detectDxfEncoding(buf: Buffer): 'gbk' | 'utf8' | 'ascii' {
  const latin1 = buf.toString('latin1');
  const lines = latin1.split(/\r\n|\r|\n/);
  let codepage: string | undefined;
  for (let i = 0; i + 3 < lines.length; i++) {
    if (lines[i].trim() === '9' && lines[i + 1].trim() === '$DWGCODEPAGE' && lines[i + 2].trim() === '3') {
      codepage = lines[i + 3].trim();
      break;
    }
  }
  if (codepage !== undefined) {
    const cp = codepage.toUpperCase();
    if (cp === 'ANSI_936') return 'gbk';
    if (cp === 'ANSI_1252' || cp === 'ANSI_1200' || cp === 'ANSI_1201' || cp === '') {
      return isAsciiBuffer(buf) ? 'ascii' : 'utf8';
    }
    throw new CaliperError(
      'E_DXF_ENCODING',
      `不支持的 DXF 代码页:${cp}`,
      '当前仅支持 ANSI_936(GBK)与常见西文代码页,请另存为 GBK 或 UTF-8 编码的 DXF',
    );
  }
  if (isAsciiBuffer(buf)) return 'ascii';
  // 先严格校验 UTF-8:GBK 中文字节序列几乎不可能同时是合法 UTF-8,所以这一步能可靠地
  // 把真正的 UTF-8 文件挑出来,避免下面“GBK 解码后含中文”的启发式误判(把 UTF-8 字节
  // 当 GBK 解码,凑巧落在中文区段的情况并不罕见)。
  if (isValidUtf8(buf)) return 'utf8';
  const gbkText = iconv.decode(buf, 'gbk');
  if (/[一-鿿]/.test(gbkText)) return 'gbk';
  return 'utf8';
}

function tokenizeLines(lines: string[]): DxfPair[] {
  const pairs: DxfPair[] = [];
  let i = 0;
  while (i < lines.length) {
    // 文件末尾拆行产生的空尾行(源文本以 \n 结尾)予以忽略
    if (i === lines.length - 1 && lines[i].trim() === '') break;
    if (i + 1 >= lines.length) {
      throw parseErr(`第 ${i} 行是孤立的组码行,缺少对应的值行`);
    }
    const codeLine = lines[i].trim();
    const code = Number.parseInt(codeLine, 10);
    if (!codeLine || Number.isNaN(code)) {
      throw parseErr(`第 ${i} 行不是合法的组码:"${lines[i]}"`);
    }
    pairs.push({ code, value: lines[i + 1], line: i });
    i += 2;
  }
  return pairs;
}

function first(body: DxfPair[], code: number): string | undefined {
  return body.find((p) => p.code === code)?.value;
}

function all(body: DxfPair[], code: number): string[] {
  return body.filter((p) => p.code === code).map((p) => p.value);
}

function num(v: string | undefined, def = 0): number {
  if (v === undefined) return def;
  const n = Number.parseFloat(v);
  return Number.isNaN(n) ? def : n;
}

function buildEntity(rawType: string, body: DxfPair[]): DxfEntity {
  const handle = first(body, 5) ?? '';
  const layer = first(body, 8) ?? '';
  switch (rawType) {
    case 'LINE':
      return {
        type: 'LINE', layer, handle,
        x1: num(first(body, 10)), y1: num(first(body, 20)),
        x2: num(first(body, 11)), y2: num(first(body, 21)),
      };
    case 'CIRCLE':
      return {
        type: 'CIRCLE', layer, handle,
        cx: num(first(body, 10)), cy: num(first(body, 20)), r: num(first(body, 40)),
      };
    case 'ARC':
      return {
        type: 'ARC', layer, handle,
        cx: num(first(body, 10)), cy: num(first(body, 20)), r: num(first(body, 40)),
        a1: num(first(body, 50)), a2: num(first(body, 51)),
      };
    case 'LWPOLYLINE': {
      const xs = all(body, 10).map((v) => num(v));
      const ys = all(body, 20).map((v) => num(v));
      const pts: [number, number][] = xs.map((x, idx) => [x, ys[idx]]);
      const flags = Number.parseInt(first(body, 70) ?? '0', 10);
      return { type: 'LWPOLYLINE', layer, handle, pts, closed: (flags & 1) !== 0 };
    }
    case 'TEXT':
      return {
        type: 'TEXT', layer, handle,
        x: num(first(body, 10)), y: num(first(body, 20)),
        text: first(body, 1) ?? '', height: num(first(body, 40)),
      };
    case 'MTEXT': {
      // MTEXT 长文字可能拆成若干组码 3 的“中间段”+ 组码 1 的“末段”
      const chunks = all(body, 3);
      const tail = first(body, 1) ?? '';
      return {
        type: 'MTEXT', layer, handle,
        x: num(first(body, 10)), y: num(first(body, 20)),
        text: chunks.join('') + tail,
      };
    }
    case 'INSERT':
      return {
        type: 'INSERT', layer, handle,
        blockName: first(body, 2) ?? '',
        x: num(first(body, 10)), y: num(first(body, 20)),
        sx: num(first(body, 41), 1), sy: num(first(body, 42), 1),
        rot: num(first(body, 50)),
      };
    case 'DIMENSION': {
      const flags = Number.parseInt(first(body, 70) ?? '0', 10);
      // 组码 42(实测值):缺省或字面值 -1 均表示"未存实测值",统一归一为 null;
      // 值不可解析时经 num() 兜底为 -1,同样归入 null。
      const measurementNum = num(first(body, 42), -1);
      // 组码 13/23、14/24(界线1/界线2定义点):仅线性/对齐标注携带,缺省视为
      // 未提供(可选字段,向后兼容)——用组码 13(而非 20 系的 y)判存在性,
      // 因为 x=0 是合法坐标值,不能用 num() 的默认值兜底判断"有没有该组码"。
      const ext1X = first(body, 13);
      const ext2X = first(body, 14);
      const dim: Extract<DxfEntity, { type: 'DIMENSION' }> = {
        type: 'DIMENSION', layer, handle,
        dimType: flags & 7, // 低 3 位:0=线性 2=角度 3=直径 4=半径
        defX: num(first(body, 10)), defY: num(first(body, 20)),
        textMidX: num(first(body, 11)), textMidY: num(first(body, 21)),
        measurement: measurementNum === -1 ? null : measurementNum,
        textOverride: first(body, 1) ?? '',
        dimStyle: first(body, 3) ?? '',
      };
      if (ext1X !== undefined) dim.ext1 = [num(ext1X), num(first(body, 23))];
      if (ext2X !== undefined) dim.ext2 = [num(ext2X), num(first(body, 24))];
      return dim;
    }
    default:
      return { type: 'UNKNOWN', rawType, layer, handle };
  }
}

/** 把一段组码流(不含起始 SECTION/2/NAME)切成若干实体,每个实体始于组码 0。 */
function parseEntities(pairs: DxfPair[]): DxfEntity[] {
  const entities: DxfEntity[] = [];
  let k = 0;
  while (k < pairs.length) {
    if (pairs[k].code !== 0) { k++; continue; }
    let j = k + 1;
    while (j < pairs.length && pairs[j].code !== 0) j++;
    entities.push(buildEntity(pairs[k].value, pairs.slice(k + 1, j)));
    k = j;
  }
  return entities;
}

function parseHeader(body: DxfPair[]): { version: string; handseed: string; handseedValueLine: number } {
  let version = '';
  let handseed = '';
  let handseedValueLine = -1;
  for (let k = 0; k < body.length; k++) {
    if (body[k].code === 9) {
      const varName = body[k].value;
      const dataPair = body[k + 1];
      if (dataPair) {
        if (varName === '$ACADVER') version = dataPair.value;
        else if (varName === '$HANDSEED') {
          handseed = dataPair.value;
          handseedValueLine = dataPair.line + 1;
        }
      }
      k++; // 跳过紧邻的数据组码,继续扫描下一个 $变量
    }
  }
  return { version, handseed, handseedValueLine };
}

function parseTables(body: DxfPair[]): { layers: string[]; dimStyles: string[] } {
  const layers: string[] = [];
  const dimStyles: string[] = [];
  let currentTable = '';
  for (let k = 0; k < body.length; k++) {
    const p = body[k];
    if (p.code !== 0) continue;
    if (p.value === 'TABLE') {
      const nameP = body[k + 1];
      currentTable = nameP && nameP.code === 2 ? nameP.value : '';
      continue;
    }
    if (p.value === 'ENDTAB') { currentTable = ''; continue; }
    if (p.value === currentTable) {
      // 真实 DXF(R2000+)的表项名并非紧跟记录起始的组码 0:记录布局为
      //   0/LAYER, 5/<handle>, 330/<owner>, 100/AcDbSymbolTableRecord,
      //   100/AcDbLayerTableRecord, 2/<name>, 70/<flags>, ...
      // 因此在记录体内(下一个组码 0 之前)扫描首个组码 2 作名
      // (与 parseBlocks 解析真实块头的手法一致;简化布局"2 紧跟 0"天然兼容)。
      let name = '';
      for (let j = k + 1; j < body.length && body[j].code !== 0; j++) {
        if (body[j].code === 2) { name = body[j].value; break; }
      }
      if (currentTable === 'LAYER') layers.push(name);
      else if (currentTable === 'DIMSTYLE') dimStyles.push(name);
    }
  }
  return { layers, dimStyles };
}

function parseBlocks(body: DxfPair[]): DxfBlock[] {
  const blocks: DxfBlock[] = [];
  let k = 0;
  while (k < body.length) {
    const p = body[k];
    if (p.code === 0 && p.value === 'BLOCK') {
      // 真实 DXF(R2000+)的块名并非紧跟 0/BLOCK:块头布局为
      //   0/BLOCK, 5/<handle>, 330/<owner>, 100/AcDbEntity, 8/<layer>, [67/…],
      //   100/AcDbBlockBegin, 2/<name>, 70/<flags>, 10/20/30(基点), 3/<name>, 1/<xref>
      // 因此在块头范围内(首个实体的组码 0 之前)扫描:首个组码 2 → 块名,
      // 首个组码 10/20 → 基点(INSERT 展开时按"插入点 − 基点"平移,见 DxfBlock)。
      let headerEnd = k + 1;
      let name = '';
      let baseX: number | undefined;
      let baseY: number | undefined;
      while (headerEnd < body.length && body[headerEnd].code !== 0) {
        const h = body[headerEnd];
        if (h.code === 2 && name === '') name = h.value;
        else if (h.code === 10 && baseX === undefined) baseX = Number.parseFloat(h.value);
        else if (h.code === 20 && baseY === undefined) baseY = Number.parseFloat(h.value);
        headerEnd++;
      }
      let j = headerEnd;
      let endblkIdx = -1;
      while (j < body.length) {
        if (body[j].code === 0 && body[j].value === 'ENDBLK') { endblkIdx = j; break; }
        j++;
      }
      if (endblkIdx === -1) throw parseErr(`BLOCK "${name}" 缺少 ENDBLK`);
      const block: DxfBlock = { name, entities: parseEntities(body.slice(headerEnd, endblkIdx)) };
      if (baseX !== undefined && baseY !== undefined && Number.isFinite(baseX) && Number.isFinite(baseY)) {
        block.basePoint = [baseX, baseY];
      }
      blocks.push(block);
      k = endblkIdx + 1;
    } else {
      k++;
    }
  }
  return blocks;
}

export function parseDxf(buf: Buffer): DxfDocument {
  const encoding = detectDxfEncoding(buf);
  const text = encoding === 'gbk' ? iconv.decode(buf, 'gbk') : buf.toString('utf8');
  const lines = text.split(/\r\n|\r|\n/);
  const pairs = tokenizeLines(lines);
  if (pairs.length === 0) throw parseErr('文件不包含任何组码对');

  let version = '';
  let handseed = '';
  let handseedValueLine = -1;
  const layers: string[] = [];
  const dimStyles: string[] = [];
  const entities: DxfEntity[] = [];
  const blocks: DxfBlock[] = [];
  let entitiesEndsecLine = -1;

  let i = 0;
  while (i < pairs.length) {
    const p = pairs[i];
    if (p.code === 0 && p.value === 'SECTION') {
      const nameP = pairs[i + 1];
      if (!nameP || nameP.code !== 2) throw parseErr(`SECTION(第 ${p.line} 行)缺少组码 2 的段名`);
      const sectionName = nameP.value;
      const bodyStart = i + 2;
      let j = bodyStart;
      let endsecIdx = -1;
      while (j < pairs.length) {
        if (pairs[j].code === 0 && pairs[j].value === 'ENDSEC') { endsecIdx = j; break; }
        j++;
      }
      if (endsecIdx === -1) throw parseErr(`SECTION ${sectionName} 缺少 ENDSEC`);
      const body = pairs.slice(bodyStart, endsecIdx);
      switch (sectionName) {
        case 'HEADER': {
          const hdr = parseHeader(body);
          version = hdr.version;
          handseed = hdr.handseed;
          handseedValueLine = hdr.handseedValueLine;
          break;
        }
        case 'TABLES': {
          const t = parseTables(body);
          layers.push(...t.layers);
          dimStyles.push(...t.dimStyles);
          break;
        }
        case 'BLOCKS':
          blocks.push(...parseBlocks(body));
          break;
        case 'ENTITIES':
          entities.push(...parseEntities(body));
          entitiesEndsecLine = pairs[endsecIdx].line;
          break;
        default:
          break; // CLASSES/OBJECTS 等段暂不解析
      }
      i = endsecIdx + 1;
    } else {
      i++;
    }
  }

  if (!version) throw parseErr('HEADER 段缺少 $ACADVER');
  if (entitiesEndsecLine < 0) throw parseErr('缺少 ENTITIES 段');

  return {
    version, encoding, handseed, layers, dimStyles, entities, blocks,
    raw: buf, entitiesEndsecLine, handseedValueLine,
  };
}
