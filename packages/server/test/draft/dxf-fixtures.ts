// DXF 合成测试夹具:组码拼装辅助(mk)与最小合法 DXF 样例(MINI)。
// 供 Task 1(dxf-read)及后续 Task 2/3/6(dxf-inject/dxf-dim/synthetic 等)测试复用,
// 因此不放在具体测试文件内,统一从这里导出。

/** 把 [组码, 值] 对列表拼成 DXF ASCII 文本(组码行 3 字符右对齐 + 值行,交替出现)。 */
export const mk = (pairs: [number, string][]) =>
  pairs.map(([c, v]) => `${String(c).padStart(3)}\n${v}`).join('\n') + '\n';

/**
 * 最小合法 DXF 样例:
 * - HEADER:$ACADVER=AC1015、$DWGCODEPAGE=ANSI_936(→GBK)、$HANDSEED=FFFF
 * - TABLES:LAYER×2('0'、'7标注')、DIMSTYLE×1('GB-35')——表项记录采用真实
 *   AutoCAD 布局(0/LAYER 之后先有 5/330/100×2 等组码,名称组码 2 不紧跟记录
 *   起始),锁定 parseTables 对真实文件的解析回归(客户两文件实测布局如此)。
 * - BLOCKS:块 V1,内含 1 条 LINE
 * - ENTITIES:LINE / CIRCLE / TEXT(中文,GBK)/ DIMENSION(线性,含实测值)
 */
export const MINI = mk([
  [0, 'SECTION'], [2, 'HEADER'],
  [9, '$ACADVER'], [1, 'AC1015'],
  [9, '$DWGCODEPAGE'], [3, 'ANSI_936'],
  [9, '$HANDSEED'], [5, 'FFFF'],
  [0, 'ENDSEC'],
  [0, 'SECTION'], [2, 'TABLES'],
  [0, 'TABLE'], [2, 'LAYER'], [5, '2'], [330, '0'], [100, 'AcDbSymbolTable'], [70, '2'],
  [0, 'LAYER'], [5, '10'], [330, '2'], [100, 'AcDbSymbolTableRecord'], [100, 'AcDbLayerTableRecord'], [2, '0'], [70, '0'],
  [0, 'LAYER'], [5, '11'], [330, '2'], [100, 'AcDbSymbolTableRecord'], [100, 'AcDbLayerTableRecord'], [2, '7标注'], [70, '0'],
  [0, 'ENDTAB'],
  [0, 'TABLE'], [2, 'DIMSTYLE'], [5, 'A'], [330, '0'], [100, 'AcDbSymbolTable'], [70, '1'],
  [0, 'DIMSTYLE'], [105, '27'], [330, 'A'], [100, 'AcDbSymbolTableRecord'], [100, 'AcDbDimStyleTableRecord'], [2, 'GB-35'], [70, '0'],
  [0, 'ENDTAB'],
  [0, 'ENDSEC'],
  [0, 'SECTION'], [2, 'BLOCKS'],
  [0, 'BLOCK'], [2, 'V1'], [0, 'LINE'], [5, 'A1'], [8, '0'], [10, '0'], [20, '0'], [11, '5'], [21, '0'], [0, 'ENDBLK'],
  [0, 'ENDSEC'],
  [0, 'SECTION'], [2, 'ENTITIES'],
  [0, 'LINE'], [5, 'B1'], [8, '0'], [10, '0'], [20, '0'], [11, '10'], [21, '20'],
  [0, 'CIRCLE'], [5, 'B2'], [8, '0'], [10, '50'], [20, '50'], [40, '8'],
  [0, 'TEXT'], [5, 'B3'], [8, '7标注'], [10, '1'], [20, '2'], [40, '3.5'], [1, '零件'],
  [0, 'DIMENSION'], [5, 'B4'], [8, '7标注'], [3, 'GB-35'], [70, '0'], [10, '0'], [20, '-5'], [11, '5'], [21, '-5'], [42, '10'], [1, ''],
  [0, 'ENDSEC'], [0, 'EOF'],
]);
