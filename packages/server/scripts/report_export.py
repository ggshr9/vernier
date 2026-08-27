#!/usr/bin/env python3
"""图模审计报告导出 sidecar:上色 DXF → PNG 预览图 + Word(.docx)报告。

用法(与 ezdxf_write.py / ezdxf_colorize_audit.py 同款约定):
    python3 report_export.py            # 载荷走 stdin JSON,结果 JSON 走 stdout

stdin 载荷:
{
  "dxfPath":  "上色后的审计 DXF 绝对路径(必填)",
  "pngPath":  "PNG 输出路径或 null",
  "docxPath": "docx 输出路径或 null",
  "dpi":      200,
  "title":    "报告标题",
  "meta":     {"模型": "...", "图纸": "...", "生成时间": "..."},
  "summary":  [{"bucket":"matched","label":"吻合","count":42,"meaning":"..."}...],
  "drifted":  [{"kind":"diameter","handle":"2F1","delta":0.83,"candidate":"..."}],
  "orphans":  [{"kind":"linear","handle":"3A0","nearest":"最近 ... Δ=..."}],
  "modelOnly":[{"kind":"diameter","label":"cyl Ø40@z25","value":40.0}],
  "guardrail":"判读护栏文案"
}

stdout: {"png": path|null, "docx": path|null, "warnings": [...]}

诚实纪律:缺库不伪造产物——matplotlib 缺失则 png=null 并给 warning,python-docx
缺失则 docx=null 并给 warning,决不静默产出空文件让调用方以为成功。
"""
from __future__ import annotations   # py3.9 下 `str | None` 注解需要它(sidecar 可能跑在系统自带 3.9)

import json
import sys


def render_png(dxf_path: str, png_path: str, dpi: int, warnings: list) -> str | None:
    try:
        import ezdxf
        from ezdxf.addons.drawing import matplotlib as mpl_backend
    except ImportError as e:
        warnings.append(f'PNG 预览图未生成:缺 matplotlib({e})。装:pip3 install matplotlib')
        return None
    doc = ezdxf.readfile(dxf_path)
    mpl_backend.qsave(doc.modelspace(), png_path, dpi=dpi, bg='#ffffff')
    return png_path


def build_docx(payload: dict, png_path: str | None, warnings: list) -> str | None:
    docx_path = payload['docxPath']
    try:
        from docx import Document
        from docx.shared import Pt, Inches, RGBColor
        from docx.enum.text import WD_ALIGN_PARAGRAPH
    except ImportError as e:
        warnings.append(f'Word 报告未生成:缺 python-docx({e})。装:pip3 install python-docx')
        return None

    BUCKET_RGB = {
        'drifted': RGBColor(0xCC, 0x00, 0x00),
        'orphan': RGBColor(0xE6, 0x7E, 0x22),
        'near': RGBColor(0xC8, 0xA2, 0x00),
        'matched': RGBColor(0x1E, 0x8E, 0x3E),
        'unverifiable': RGBColor(0x77, 0x77, 0x77),
        'modelOnly': RGBColor(0x33, 0x66, 0xCC),
    }

    doc = Document()
    doc.add_heading(payload.get('title', '图模一致性审计报告'), level=0)

    meta = payload.get('meta', {})
    for k, v in meta.items():
        p = doc.add_paragraph()
        p.add_run(f'{k}:').bold = True
        p.add_run(str(v))
        p.paragraph_format.space_after = Pt(2)

    doc.add_heading('一、结论摘要', level=1)
    rows = payload.get('summary', [])
    table = doc.add_table(rows=1, cols=3)
    table.style = 'Light Grid Accent 1'
    hdr = table.rows[0].cells
    hdr[0].text, hdr[1].text, hdr[2].text = '分类', '条数', '含义'
    for r in rows:
        c = table.add_row().cells
        run = c[0].paragraphs[0].add_run(r['label'])
        run.bold = True
        color = BUCKET_RGB.get(r.get('bucket', ''))
        if color is not None:
            run.font.color.rgb = color
        c[1].text = str(r['count'])
        c[2].text = r.get('meaning', '')

    doc.add_heading('二、怎么读这份报告', level=1)
    guard = doc.add_paragraph(payload.get('guardrail', ''))
    guard.paragraph_format.space_after = Pt(6)

    drifted = payload.get('drifted', [])
    doc.add_heading(f'三、漂移明细({len(drifted)} 条)', level=1)
    if not drifted:
        doc.add_paragraph('本次未发现漂移——可核对的标注与 3D 模型全部吻合。')
    else:
        t = doc.add_table(rows=1, cols=4)
        t.style = 'Light Grid Accent 1'
        h = t.rows[0].cells
        h[0].text, h[1].text, h[2].text, h[3].text = '类型', 'DXF handle', '偏差 Δ', '模型侧候选'
        for d in drifted:
            c = t.add_row().cells
            c[0].text = d.get('kind', '')
            c[1].text = d.get('handle', '')
            c[2].text = f"{d.get('delta', 0):.3f}"
            c[3].text = d.get('candidate', '')

    orphans = payload.get('orphans', [])
    if orphans:
        doc.add_heading(f'四、无着落(需人工判读,前 {len(orphans)} 条)', level=1)
        doc.add_paragraph(
            '这些标注在审计词汇表覆盖范围之外(键槽宽、径向距、非轴向尺寸等),'
            '模型侧找不到对应候选——**不等于图纸有错**,需人工判读。'
        )
        for o in orphans:
            doc.add_paragraph(
                f"{o.get('kind', '')} handle={o.get('handle', '')}"
                + (f"  {o['nearest']}" if o.get('nearest') else ''),
                style='List Bullet',
            )

    model_only = payload.get('modelOnly', [])
    if model_only:
        doc.add_heading(f'五、模型独有(3D 有、图上没标,前 {len(model_only)} 条)', level=1)
        for m in model_only:
            doc.add_paragraph(f"{m.get('label', '')}", style='List Bullet')

    if png_path:
        doc.add_heading('六、上色审计图', level=1)
        doc.add_paragraph('颜色即分类:绿=吻合,红=漂移,橙=无着落,黄=近似命中,灰=词汇表外。')
        doc.add_picture(png_path, width=Inches(6.5))
        doc.paragraphs[-1].alignment = WD_ALIGN_PARAGRAPH.CENTER

    tail = doc.add_paragraph()
    tail.add_run(
        '本报告由 Caliper 自动生成:标注取自 DXF,真值取自 3D 模型,逐条数值比对。'
        '结论仅覆盖审计词汇表内的尺寸,不构成对整张图纸的合格性判定。'
    ).italic = True

    doc.save(docx_path)
    return docx_path


def main() -> int:
    payload = json.load(sys.stdin)
    warnings: list = []
    png = None
    if payload.get('pngPath'):
        png = render_png(payload['dxfPath'], payload['pngPath'], int(payload.get('dpi', 200)), warnings)
    docx = None
    if payload.get('docxPath'):
        docx = build_docx(payload, png, warnings)
    json.dump({'png': png, 'docx': docx, 'warnings': warnings}, sys.stdout, ensure_ascii=False)
    return 0


if __name__ == '__main__':
    sys.exit(main())
