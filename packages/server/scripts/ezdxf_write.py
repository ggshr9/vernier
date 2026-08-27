#!/usr/bin/env python3
"""Caliper ezdxf sidecar:读指令 JSON,用 ezdxf 正规 API 在既有 DXF 上写标注。

契约(与 src/draft/sidecar.ts 的 writeAnnotations 一一对应,勿单方面改动):
  argv[1] = 源 DXF 路径,argv[2] = 输出 DXF 路径
  stdin   = JSON {"instrs": AnnotationInstr[], "layer": str, "dimStyle": str}
  stdout  = 成功时输出单行 JSON {"written": int, "auditErrors": int, "warnings": [str]}
  失败(任一指令渲染出错/文件读写出错)→ 非 0 退出码 + 出错信息写 stderr,
  不写 stdout——调用方(TS 侧)据此判定失败并包成 CaliperError。

AnnotationInstr 五类(与 sidecar.ts 的 TS 类型同构):
  linear           {p1,p2,base,text?,angle?}
  diameter_linear  {p1,p2,base,text,angle?}    # 剖视直径 = 线性尺寸 + %%c 文字覆盖
  radius           {center,radius,angle,text?}
  angular          {vertex,line1End,line2End,base,text?}
  leader           {vertices,text,textPos}

写法蓝本:闸门原型 planb-proto.py(已验证 add_linear_dim/add_radius_dim/
add_angular_dim_2l/add_leader+add_mtext 在客户原始 DXF 上写标注、复读审计 0 错误)。
"""
import json
import sys

import ezdxf
from ezdxf import recover

FALLBACK_DIMSTYLE = "ISO-25"


def to_point(p):
    return (float(p[0]), float(p[1]))


def finalize(override):
    """render() 之后手动补写组码 42(实测值,DIMENSION.dxf.actual_measurement)。

    ezdxf 的 add_linear_dim/add_radius_dim/add_angular_dim_2l 只把测量值算进
    渲染出的几何块文字(以及 text='<>' 时的显示),并不会把它写回 DIMENSION
    实体自身的组码 42——真实 AutoCAD 输出的 DIMENSION 却总带这个字段(见
    dxf-read.ts/evaluator.ts 的 measurement 回退路径,以及 test/draft 里
    对客户已标注文件的解析)。写死这一行,让我们写出的 DIMENSION 与真实
    AutoCAD 输出同构,回读时不必依赖文字覆盖也能拿到真值。
    """
    override.render()
    dim = override.dimension
    dim.dxf.actual_measurement = dim.get_measurement()
    return dim


def render_instr(msp, instr, dimstyle, layer, warnings):
    kind = instr["type"]
    common = {"dimstyle": dimstyle, "dxfattribs": {"layer": layer}}

    if kind == "linear":
        kwargs = dict(common)
        if "text" in instr and instr["text"] is not None:
            kwargs["text"] = instr["text"]
        if "angle" in instr and instr["angle"] is not None:
            kwargs["angle"] = float(instr["angle"])
        finalize(msp.add_linear_dim(
            base=to_point(instr["base"]),
            p1=to_point(instr["p1"]),
            p2=to_point(instr["p2"]),
            **kwargs,
        ))
        return 1

    if kind == "diameter_linear":
        # 剖视直径惯例:图纸上量到的是半径向截面的一条线性距离,真实语义是直径——
        # 用线性尺寸构造几何(尺寸线/箭头/界线),但文字覆盖成 "%%c<值>"(Ø<值>)。
        # angle(P1c 孔组直径 bug 修复,照 linear 分支写法):p1/p2 这条弦若不水平
        # (如孔组分布圆直径,弦方向取决于 rotationDeg),缺省 angle=0 会让
        # add_linear_dim 按水平投影量测,量出错误值——显式传入弦的真实角度。
        kwargs = dict(common)
        kwargs["text"] = instr["text"]
        if "angle" in instr and instr["angle"] is not None:
            kwargs["angle"] = float(instr["angle"])
        finalize(msp.add_linear_dim(
            base=to_point(instr["base"]),
            p1=to_point(instr["p1"]),
            p2=to_point(instr["p2"]),
            **kwargs,
        ))
        return 1

    if kind == "radius":
        kwargs = dict(common)
        if "text" in instr and instr["text"] is not None:
            kwargs["text"] = instr["text"]
        finalize(msp.add_radius_dim(
            center=to_point(instr["center"]),
            radius=float(instr["radius"]),
            angle=float(instr["angle"]),
            **kwargs,
        ))
        return 1

    if kind == "angular":
        vertex = to_point(instr["vertex"])
        kwargs = dict(common)
        if "text" in instr and instr["text"] is not None:
            kwargs["text"] = instr["text"]
        finalize(msp.add_angular_dim_2l(
            base=to_point(instr["base"]),
            line1=(vertex, to_point(instr["line1End"])),
            line2=(vertex, to_point(instr["line2End"])),
            **kwargs,
        ))
        return 1

    if kind == "leader":
        vertices = [to_point(v) for v in instr["vertices"]]
        msp.add_leader(vertices=vertices, dxfattribs={"layer": layer})
        msp.add_mtext(
            instr["text"],
            dxfattribs={"layer": layer, "insert": to_point(instr["textPos"])},
        )
        return 2

    raise ValueError(f"未知的标注指令类型:{kind!r}")


def main():
    if len(sys.argv) != 3:
        print("用法:ezdxf_write.py <src.dxf> <out.dxf> < instrs.json", file=sys.stderr)
        return 2
    src_path, out_path = sys.argv[1], sys.argv[2]
    payload = json.load(sys.stdin)
    instrs = payload["instrs"]
    layer = payload["layer"]
    requested_dimstyle = payload["dimStyle"]

    doc, _aud = recover.readfile(src_path)

    if layer not in doc.layers:
        doc.layers.add(layer)

    warnings = []
    if requested_dimstyle in doc.dimstyles:
        dimstyle = requested_dimstyle
    else:
        dimstyle = FALLBACK_DIMSTYLE
        warnings.append(
            f"dimStyle '{requested_dimstyle}' 不存在于源文件,回退为 '{FALLBACK_DIMSTYLE}'"
        )

    msp = doc.modelspace()
    written = 0
    for instr in instrs:
        written += render_instr(msp, instr, dimstyle, layer, warnings)

    doc.saveas(out_path)

    # 复读审计:确保写出的文件本身是合法 DXF(闸门原型的验收手段)。
    _doc2, aud2 = recover.readfile(out_path)

    print(json.dumps({
        "written": written,
        "auditErrors": len(aud2.errors),
        "warnings": warnings,
    }))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001 — 顶层兜底,统一走非 0 退出码 + stderr
        print(f"ezdxf_write.py 失败:{exc}", file=sys.stderr)
        sys.exit(1)
