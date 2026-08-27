// DXF 注入式写出器:除下列三类改动外,原文件字节一律不动。
//   ① ENTITIES 段 ENDSEC 前插入新实体文本(自动补 5/句柄、8/图层)
//   ② $HANDSEED 值原地替换为 max(原值, 最后分配句柄 + 1)
//   ③ ensureLayer/ensureDimStyle 且表中缺失时,在对应 TABLE 的 ENDTAB 前追加最小条目
//
// 铁律实现方式:**字节级拼接**,绝不对原有字节做解码-重编码。
// iconv 的 GBK 往返并非恒等映射(实测 `A3 A0`(全角空格变体)重编码变 `A1 A1`、
// `A2 E3`(€)变 `0x80`),整文件 decode→re-encode 会静默改写未触碰区域的字节。
// 因此输出 = doc.raw 的原始字节切片原样拼接,仅在插入点拼入**新编码的插入文本字节**
// (只对新内容 iconv.encode),以及把 $HANDSEED 值行的内容字节替换为新值字节。
//
// 行号约定与 dxf-model.ts 中 DxfPair/DxfDocument 的注释一致:按 `split(/\r\n|\r|\n/)`
// 语义的行下标(0 起始)。scanLines 在字节层面复刻同一语义(GBK 尾字节区间为
// 0x40–0xFE,不含 0x0A/0x0D,故直接按字节找换行符不会误切多字节字符)。
import iconv from 'iconv-lite';
import { CaliperError } from '../errors.js';
import type { DxfDocument } from './dxf-model.js';

/** 一次插入的元数据:在原文件第 atLine 行之前、输出 Buffer 的 offset 处插入了 bytes 个字节。 */
export interface InjectionSplice {
  atLine: number;
  offset: number;
  bytes: number;
}

/**
 * ensure 动作的三态结果(对 layer/dimStyle 分别独立判定):
 * - 'existed':请求的图层/样式名在表中已存在,no-op(未插入任何字节);
 * - 'added':表中不存在,已在对应 TABLE 的 ENDTAB 前追加最小条目;
 * - 'table-missing':整个 TABLE(LAYER/DIMSTYLE)在源文件里都找不到——既不能
 *   判断"是否已存在"也无处可追加,不再像旧版那样静默当作"已存在"处理,
 *   显式暴露给调用方决定如何兜底(如提示用户、走别的写出路径)。
 * 未请求对应 ensure 选项(ensureLayer/ensureDimStyle 未传)时该字段固定为
 * 'existed'(语义:未执行 ensure 检查,等同"无需动作")。
 */
export type EnsureState = 'existed' | 'added' | 'table-missing';

export interface InjectionResult {
  buf: Buffer;
  newHandles: string[];
  /** 全部插入区间(仅新增字节;$HANDSEED 行的原地替换不在其中)。供字节保留断言精确切除。 */
  splices: InjectionSplice[];
  /** ensure 动作的三态结果,见 EnsureState。 */
  ensured: { layer: EnsureState; dimStyle: EnsureState };
}

export interface InjectOptions {
  layer: string;
  ensureLayer?: boolean;
  ensureDimStyle?: string;
}

/** 一行在 Buffer 中的字节区间:内容 [start, end),行尾换行符 [end, eolEnd)。 */
export interface ByteLine {
  start: number;
  end: number;
  eolEnd: number;
}

/**
 * 字节级行扫描,严格对齐 `text.split(/\r\n|\r|\n/)` 的行数与下标语义
 * (含末尾换行符之后的空尾行)。GBK 多字节序列的尾字节 ≥ 0x40,不会与
 * 0x0A/0x0D 冲突,因此按字节找换行符是安全的。
 */
export function scanLines(buf: Buffer): ByteLine[] {
  const lines: ByteLine[] = [];
  let start = 0;
  let i = 0;
  while (i < buf.length) {
    const b = buf[i];
    if (b === 0x0a) {
      lines.push({ start, end: i, eolEnd: i + 1 });
      i += 1;
      start = i;
    } else if (b === 0x0d) {
      const eolEnd = i + 1 < buf.length && buf[i + 1] === 0x0a ? i + 2 : i + 1;
      lines.push({ start, end: i, eolEnd });
      i = eolEnd;
      start = i;
    } else {
      i++;
    }
  }
  lines.push({ start, end: buf.length, eolEnd: buf.length });
  return lines;
}

/** 探测原文件换行风格:统计 \r\n 在全部换行符中的占比,过半则视为 CRLF(仅用于新插入文本)。 */
function detectEol(lines: ByteLine[]): string {
  let total = 0;
  let crlf = 0;
  for (const l of lines) {
    if (l.eolEnd === l.end) continue; // 末行无换行符
    total++;
    if (l.eolEnd - l.end === 2) crlf++;
  }
  if (total === 0) return '\n';
  return crlf / total > 0.5 ? '\r\n' : '\n';
}

function encodeNew(text: string, encoding: DxfDocument['encoding']): Buffer {
  return encoding === 'gbk' ? iconv.encode(text, 'gbk') : Buffer.from(text, 'utf8');
}

interface Pair {
  code: number;
  value: string;
}

/** 把一段"完整实体组码文本"(不含句柄行)按行拆成组码/值对。 */
function splitPairs(text: string): Pair[] {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length % 2 !== 0 && lines[lines.length - 1].trim() === '') lines.pop();
  const pairs: Pair[] = [];
  for (let i = 0; i < lines.length; i += 2) {
    pairs.push({ code: Number.parseInt(lines[i].trim(), 10), value: lines[i + 1] });
  }
  return pairs;
}

/**
 * 在实体组码对中插入/替换句柄(5)与图层(8):
 * - 已带组码 5 → 原地替换为新分配的句柄;缺失 → 在组码 0(实体类型)之后插入。
 * - 已带组码 8 → 保留原值不动;缺失 → 在组码 0 之后插入 opts.layer。
 */
function injectHandleAndLayer(pairs: Pair[], handle: string, layer: string): Pair[] {
  const hasHandle = pairs.some((p) => p.code === 5);
  const hasLayer = pairs.some((p) => p.code === 8);
  const out: Pair[] = [pairs[0]]; // 组码 0 / 实体类型
  if (!hasHandle) out.push({ code: 5, value: handle });
  if (!hasLayer) out.push({ code: 8, value: layer });
  for (let i = 1; i < pairs.length; i++) {
    const p = pairs[i];
    out.push(p.code === 5 && hasHandle ? { code: 5, value: handle } : p);
  }
  return out;
}

function pairsToLines(pairs: Pair[]): string[] {
  return pairs.flatMap((p) => [String(p.code), p.value]);
}

function buildEntityLines(text: string, handle: string, layer: string): string[] {
  return pairsToLines(injectHandleAndLayer(splitPairs(text), handle, layer));
}

function buildLayerLines(name: string): string[] {
  return ['0', 'LAYER', '2', name, '70', '0', '62', '7', '6', 'Continuous'];
}

function buildDimStyleLines(name: string): string[] {
  return ['0', 'DIMSTYLE', '2', name, '70', '0'];
}

/**
 * 在(解码后的)行数组中定位指定 TABLE(如 LAYER/DIMSTYLE)的 ENDTAB 行号
 * (即该 ENDTAB 组码 0 所在的行,语义与 entitiesEndsecLine 一致——插入点在此行之前)。
 * 解码仅用于只读比对,输出仍是原始字节拼接。未找到对应 TABLE 时返回 null。
 */
function findTableEndtabLine(textLines: string[], tableName: string): number | null {
  for (let i = 0; i + 3 < textLines.length; i += 2) {
    if (
      textLines[i].trim() === '0' && textLines[i + 1] === 'TABLE' &&
      textLines[i + 2]?.trim() === '2' && textLines[i + 3] === tableName
    ) {
      for (let j = i + 4; j + 1 < textLines.length; j += 2) {
        if (textLines[j].trim() === '0' && textLines[j + 1] === 'ENDTAB') return j;
      }
    }
  }
  return null;
}

export function injectEntities(
  doc: DxfDocument,
  entityTexts: string[],
  opts: InjectOptions,
): InjectionResult {
  const raw = doc.raw;
  const lines = scanLines(raw);
  const eol = detectEol(lines);

  // ① 句柄分配:从 $HANDSEED 十六进制值递增,大写。$HANDSEED 缺失(空串)或非法十六
  // 进制值时 Number.parseInt 会静默产出 NaN——NaN.toString(16) 是字符串 "nan",会被
  // 当作一个"看起来正常"的句柄写入文件,污染输出且难以事后察觉,故这里改为主动抛错。
  const handleCounter0 = Number.parseInt(doc.handseed, 16);
  if (Number.isNaN(handleCounter0)) {
    throw new CaliperError(
      'E_DXF_PARSE',
      `DXF 解析失败:$HANDSEED 缺失或不是合法十六进制值(原值:${JSON.stringify(doc.handseed)})`,
      '请检查源文件 HEADER 段是否包含合法的 $HANDSEED(组码 5)',
    );
  }
  let handleCounter = handleCounter0;
  const newHandles: string[] = [];
  const entityLines: string[] = [];
  for (const t of entityTexts) {
    const handle = handleCounter.toString(16).toUpperCase();
    handleCounter += 1;
    newHandles.push(handle);
    entityLines.push(...buildEntityLines(t, handle, opts.layer));
  }

  const inserts: Array<{ atLine: number; text: string }> = [];
  if (entityLines.length > 0) {
    inserts.push({ atLine: doc.entitiesEndsecLine, text: entityLines.join(eol) + eol });
  }

  // ③ ensureLayer/ensureDimStyle:表中缺失时,在对应 TABLE 的 ENDTAB 前追加最小条目;
  // TABLE 本身都找不到时不再静默(旧版行为等同"已存在"的 false,会掩盖真实问题),
  // 显式返回 'table-missing'。解码整份文件仅用于定位(只读),行下标与 scanLines 严格一致。
  const ensured: InjectionResult['ensured'] = { layer: 'existed', dimStyle: 'existed' };
  if (opts.ensureLayer || opts.ensureDimStyle) {
    const textLines = (doc.encoding === 'gbk' ? iconv.decode(raw, 'gbk') : raw.toString('utf8'))
      .split(/\r\n|\r|\n/);
    if (opts.ensureLayer && !doc.layers.includes(opts.layer)) {
      const at = findTableEndtabLine(textLines, 'LAYER');
      if (at !== null) {
        inserts.push({ atLine: at, text: buildLayerLines(opts.layer).join(eol) + eol });
        ensured.layer = 'added';
      } else {
        ensured.layer = 'table-missing';
      }
    }
    if (opts.ensureDimStyle && !doc.dimStyles.includes(opts.ensureDimStyle)) {
      const at = findTableEndtabLine(textLines, 'DIMSTYLE');
      if (at !== null) {
        inserts.push({ atLine: at, text: buildDimStyleLines(opts.ensureDimStyle).join(eol) + eol });
        ensured.dimStyle = 'added';
      } else {
        ensured.dimStyle = 'table-missing';
      }
    }
  }
  inserts.sort((a, b) => a.atLine - b.atLine);

  // ② $HANDSEED 原地替换:仅在确实分配了新句柄时才改动这一行(值为 ASCII 十六进制)。
  const replaceHandseed = entityTexts.length > 0 && doc.handseedValueLine >= 0;
  const newSeedBytes = Buffer.from(handleCounter.toString(16).toUpperCase(), 'ascii');

  // 字节级拼接:逐行原样搬运原始字节切片;插入点处拼入新编码字节;
  // HANDSEED 行仅替换内容字节、保留该行自身的换行符字节(混合换行的少数派行也不受影响)。
  const chunks: Buffer[] = [];
  const splices: InjectionSplice[] = [];
  let outOffset = 0;
  let insIdx = 0;
  for (let li = 0; li < lines.length; li++) {
    while (insIdx < inserts.length && inserts[insIdx].atLine === li) {
      const bytes = encodeNew(inserts[insIdx].text, doc.encoding);
      splices.push({ atLine: li, offset: outOffset, bytes: bytes.length });
      chunks.push(bytes);
      outOffset += bytes.length;
      insIdx++;
    }
    const l = lines[li];
    if (replaceHandseed && li === doc.handseedValueLine) {
      chunks.push(newSeedBytes, raw.subarray(l.end, l.eolEnd));
      outOffset += newSeedBytes.length + (l.eolEnd - l.end);
    } else {
      chunks.push(raw.subarray(l.start, l.eolEnd));
      outOffset += l.eolEnd - l.start;
    }
  }

  return { buf: Buffer.concat(chunks), newHandles, splices, ensured };
}
