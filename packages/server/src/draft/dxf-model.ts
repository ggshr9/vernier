// DXF 文档模型:纯类型定义,不含解析逻辑(解析见 dxf-read.ts)。

/**
 * DXF 原始组码对。
 * `line` 为该组码本身(即 code 所在)在解码后按行 split(`text.split(/\r\n|\r|\n/)`)
 * 得到的行数组中的下标(0 起始);其值 `value` 恒在紧邻的下一行(`line + 1`)。
 * 保留行号是为了给 dxf-inject.ts(Task 2)提供精确的字节级定位依据。
 */
export interface DxfPair {
  code: number;
  value: string;
  line: number;
}

export type DxfEntity =
  | { type: 'LINE'; layer: string; handle: string; x1: number; y1: number; x2: number; y2: number }
  | { type: 'CIRCLE'; layer: string; handle: string; cx: number; cy: number; r: number }
  | { type: 'ARC'; layer: string; handle: string; cx: number; cy: number; r: number; a1: number; a2: number }
  | { type: 'LWPOLYLINE'; layer: string; handle: string; pts: [number, number][]; closed: boolean }
  | { type: 'TEXT'; layer: string; handle: string; x: number; y: number; text: string; height: number }
  | { type: 'MTEXT'; layer: string; handle: string; x: number; y: number; text: string }
  | {
      type: 'INSERT';
      layer: string;
      handle: string;
      blockName: string;
      x: number;
      y: number;
      sx: number;
      sy: number;
      rot: number;
    }
  | {
      type: 'DIMENSION';
      layer: string;
      handle: string;
      dimType: number;
      defX: number;
      defY: number;
      textMidX: number;
      textMidY: number;
      measurement: number | null;
      textOverride: string;
      dimStyle: string;
      /**
       * 界线1定义点(组码 13/23,WCS)——线性/对齐标注里界线实际触到的几何点,
       * 与绘图习惯无关(不同于组码 10 的尺寸线定义点,后者的偏移量是绘图员
       * 决定的)。可选字段,向后兼容:非线性标注或旧数据缺该组码时缺省。
       */
      ext1?: [number, number];
      /** 界线2定义点(组码 14/24,WCS)。语义同 ext1。 */
      ext2?: [number, number];
    }
  | { type: 'UNKNOWN'; rawType: string; layer: string; handle: string };

export interface DxfBlock {
  name: string;
  /**
   * 块基点(块头组码 10/20)。INSERT 展开时块内实体坐标须按
   * `插入点 − 基点` 平移(基点非零的真实块直接按插入点平移会错位)。
   * 可选字段,向后兼容:块头无 10/20 时缺省,消费方按 [0,0] 处理。
   */
  basePoint?: [number, number];
  entities: DxfEntity[];
}

/**
 * 解析后的 DXF 文档模型。
 *
 * 行号语义(entitiesEndsecLine / handseedValueLine):
 * 两者均为 parseDxf 按检测到的编码把整份文件解码为字符串后,对该字符串执行
 * `text.split(/\r\n|\r|\n/)` 得到的行数组下标(0 起始)。与 DxfPair.line 的约定一致
 * (line 指向组码本身所在行,值在 line+1)。
 * - entitiesEndsecLine:ENTITIES 段收尾 `0`\n`ENDSEC` 这一对组码里,组码 `0`
 *   所在的行号(即该 DxfPair.line)。dxf-inject.ts(Task 2)在这一行**之前**插入新实体文本。
 * - handseedValueLine:HEADER 段 `$HANDSEED` 变量的**值**所在行号(即对应组码 5 的
 *   DxfPair.line + 1)。dxf-inject.ts 直接原地替换这一行文本为新的 handseed 十六进制值。
 */
export interface DxfDocument {
  version: string; // $ACADVER,如 AC1015
  encoding: 'gbk' | 'utf8' | 'ascii';
  handseed: string; // $HANDSEED 十六进制串
  layers: string[];
  dimStyles: string[];
  entities: DxfEntity[]; // ENTITIES 段(模型空间)
  blocks: DxfBlock[];
  raw: Buffer; // 原始字节(未解码,注入器要用)
  entitiesEndsecLine: number;
  handseedValueLine: number;
}
