#!/usr/bin/env python3
"""Caliper ezdxf sidecar:审计结果 DXF 上色版——按桶把 handle 挪到对应审计图层。

技术事实(已探针验证,见 spec: 2026-07-09-caliper-audit-visualization-design.md):
零重渲染,但需下钻烘焙层的块内子实体——ezdxf 渲染 DIMENSION 时,箭头(INSERT)
与尺寸文字(MTEXT)被烘焙在渲染时刻的层(通常是源 DIMENSION 所在层,如
CALIPER_DIMS)上,只有延伸线/尺寸线本身留在层 '0'。因此只挪 DIMENSION 实体
本体的 `entity.dxf.layer` 不够——CAD 里会看到"线变色、数字/箭头不变色"。
正确做法:挪层成功后,再下钻该 DIMENSION 的匿名图形块(组码 2,`entity.dxf.
geometry`,ezdxf 暴露为 `entity.dxf.get("geometry")`),把块内除 Defpoints(定义
点图层,不可见,必须保留原图层)外的全部子实体(箭头 INSERT、文字 MTEXT、
线/折线)一并挪到同一审计图层——挪层后颜色仍走 BYLAYER 自动传导,不调用
override().render() 重新生成几何(与 ezdxf_update_dims.py 改写文字内容需要
render() 的场景不同,这里只改实体归属图层,不改任何坐标/文字内容)。匿名
*D* 图形块每条 DIMENSION 独占一份,块间无交叉污染。箭头 INSERT 挪层后,其
引用的标准箭头块(如 _CLOSEDFILLED)内容本身是 BYBLOCK/层0,颜色随宿主 INSERT
的新层传导,无需额外下钻。MTEXT 实体(引线注释)没有 geometry 图形块,直接
跳过下钻。

契约(与 src/draft/sidecar.ts 的 colorizeAudit 一一对应):
  argv[1] = 源 DXF 路径,argv[2] = 输出 DXF 路径
  stdin   = JSON {"assignments": [{"handle": str, "bucket": str}],
                  "legend": {"counts": {bucket: int, ...}, "note": str}}
  stdout  = 成功时输出单行 JSON
            {"colored": int, "errors": [{"handle","message"}], "auditErrors": int}
  单条 handle 找不到/不是 DIMENSION 或 MTEXT → 计入 errors,不中断其余条目
  (与 ezdxf_update_dims.py 同款纪律:单条失配跳过不废整批)。
  批处理级失败(读文件/写文件/JSON 解析出错)→ 非 0 退出码 + stderr,不写 stdout。
"""
import json
import sys

import ezdxf
from ezdxf import bbox, recover

# 桶→(图层名, ACI 色号):与 TS 侧 AuditBucket、SVG 报告图共享同一套映射
# (spec Global Constraints:AUDIT_DRIFTED=1红/AUDIT_ORPHAN=30橙/AUDIT_NEAR=2黄/
# AUDIT_MATCHED=3绿/AUDIT_UNVERIFIABLE=8灰)。
BUCKET_LAYERS = {
    "drifted": ("AUDIT_DRIFTED", 1),
    "orphan": ("AUDIT_ORPHAN", 30),
    "near": ("AUDIT_NEAR", 2),
    "matched": ("AUDIT_MATCHED", 3),
    "unverifiable": ("AUDIT_UNVERIFIABLE", 8),
}
LEGEND_LAYER = "AUDIT_LEGEND"
LEGEND_COLOR = 8  # 灰:与 AUDIT_UNVERIFIABLE 同色,图例本身不是审计结论的一部分
BUCKET_LABELS = {
    "drifted": "漂移(drifted)",
    "orphan": "无着落(orphan)",
    "near": "近似命中(near)",
    "matched": "吻合(matched)",
    "unverifiable": "词汇表外(unverifiable)",
}


def ensure_layer(doc, name, color):
    if not doc.layers.has_entry(name):
        doc.layers.add(name, color=color)


def legend_insert_point(msp):
    """图例插入点:模型空间 bbox 右上角外侧一点,取不到 bbox(空图纸)时回退原点。"""
    try:
        ext = bbox.extents(msp)
        margin = max((ext.extmax.x - ext.extmin.x) * 0.02, 5.0)
        return (ext.extmax.x + margin, ext.extmax.y)
    except Exception:  # noqa: BLE001 —— 空模型空间等边界情况,图例仍要能画出来
        return (0.0, 0.0)


def escape_dxf_unicode(s):
    """把非 ASCII 字符手动转成 `\\U+XXXX`(大写十六进制)DXF 转义序列。

    探针实测发现的 ezdxf 往返 bug:doc.saveas() 对非 UTF-8 编码的 DXF(本场景
    源文件是 ANSI 系代码页)遇到不可编码字符时,走 dxf_backslash_replace 生成
    **小写**十六进制的 `\\U+xxxx` 转义;但 recover.readfile() 复读解码这类转义
    时用的正则 `BACKSLASH_UNICODE` 只匹配**大写** `[A-F0-9]{4}`——小写十六进制
    数字(如 5ba1 里的 b/a)落在正则匹配范围外,导致把过长的一段(直到下一个
    大写转义或字符串结尾)整体误当一个转义序列去 `int(..., 16)`,复读直接抛
    ValueError,连带把 auditErrors 一起打挂(recover 都跑不完)。绕过办法:
    我们自己在写入前就把非 ASCII 字符转成合规的大写转义,这样整段文字在写出
    时已是纯 ASCII,doc.saveas() 不需要再动它,recover 复读也能用同一套大写
    正则正确切分还原。
    """
    return "".join(f"\\U+{ord(ch):04X}" if ord(ch) > 0x7F else ch for ch in s)


def build_legend_text(legend):
    counts = legend["counts"]
    note = legend["note"]
    lines = ["审计图例"]
    for bucket, (_layer, _color) in BUCKET_LAYERS.items():
        lines.append(f"{BUCKET_LABELS[bucket]}: {counts.get(bucket, 0)}")
    if "modelOnly" in legend and legend["modelOnly"]:
        lines.append(f"模型独有(图上未标): {legend['modelOnly']}")
    lines.append(note)
    return escape_dxf_unicode("\\P".join(lines))


def main() -> int:
    if len(sys.argv) != 3:
        print("用法:ezdxf_colorize_audit.py <src.dxf> <out.dxf> < payload.json", file=sys.stderr)
        return 2
    src_path, out_path = sys.argv[1], sys.argv[2]
    payload = json.load(sys.stdin)
    assignments = payload["assignments"]
    legend = payload["legend"]

    doc, _aud = recover.readfile(src_path)
    msp = doc.modelspace()

    for bucket, (layer_name, aci) in BUCKET_LAYERS.items():
        ensure_layer(doc, layer_name, aci)
    ensure_layer(doc, LEGEND_LAYER, LEGEND_COLOR)

    colored = 0
    errors = []
    for a in assignments:
        handle, bucket = a["handle"], a["bucket"]
        layer_info = BUCKET_LAYERS.get(bucket)
        if layer_info is None:
            errors.append({"handle": handle, "message": f"未知桶名:{bucket}"})
            continue
        entity = doc.entitydb.get(handle)
        if entity is None or entity.dxftype() not in ("DIMENSION", "MTEXT"):
            errors.append({"handle": handle, "message": "handle 不存在或不是 DIMENSION/MTEXT"})
            continue
        try:
            layer_name = layer_info[0]
            entity.dxf.layer = layer_name
            if entity.dxftype() == "DIMENSION":
                blk_name = entity.dxf.get("geometry", None)
                if blk_name and blk_name in doc.blocks:
                    for sub in doc.blocks.get(blk_name):
                        if sub.dxf.get("layer", "").lower() == "defpoints":
                            continue  # 定义点不可见,保留原图层
                        sub.dxf.layer = layer_name
            colored += 1
        except Exception as exc:  # noqa: BLE001 —— 单条失败不废整批(同 ezdxf_update_dims.py 纪律)
            errors.append({"handle": handle, "message": str(exc)})

    msp.add_mtext(
        build_legend_text(legend),
        dxfattribs={
            "layer": LEGEND_LAYER,
            "insert": legend_insert_point(msp),
            "char_height": 2.5,
        },
    )

    doc.saveas(out_path)

    # 复读审计:确保写出的文件本身是合法 DXF(闸门原型的验收手段,同 ezdxf_update_dims.py)。
    _doc2, aud2 = recover.readfile(out_path)

    print(json.dumps({
        "colored": colored,
        "errors": errors,
        "auditErrors": len(aud2.errors),
    }))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001 —— 顶层兜底,统一走非 0 退出码 + stderr
        print(f"ezdxf_colorize_audit.py 失败:{exc}", file=sys.stderr)
        sys.exit(1)
