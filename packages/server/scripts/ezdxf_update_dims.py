#!/usr/bin/env python3
"""Caliper ezdxf sidecar:按 handle 更新 DIMENSION 的 textOverride 并重渲染图形块。

人拍板写回(spec: tolerance-advisor §2)——探针已验证:
  dim.dxf.text = 新值; dim.override().render()
会重建匿名图形块,新文字在 CAD 打开时无需 REGEN 即可看到(与组码直改文字、
不重渲染的老路——那条被否决——不同)。

契约(与 sidecar.ts 的 updateDimensionTexts 一一对应):
  argv[1] = 源 DXF 路径,argv[2] = 输出 DXF 路径
  stdin   = JSON {"updates": [{"handle": str, "text": str}]}
  stdout  = 成功时输出单行 JSON
            {"updated": int, "errors": [{"handle","message"}],
             "auditErrors": int, "warnings": [str]}
  单条 handle 找不到/不是 DIMENSION/渲染出错 → 计入 errors,不中断其余条目
  (spec §5:单条失配跳过不废整批)。
  批处理级失败(读文件/写文件/JSON 解析出错)→ 非 0 退出码 + stderr,不写 stdout。
"""
import json
import sys

from ezdxf import recover


def main() -> int:
    if len(sys.argv) != 3:
        print("用法:ezdxf_update_dims.py <src.dxf> <out.dxf> < updates.json", file=sys.stderr)
        return 2
    src_path, out_path = sys.argv[1], sys.argv[2]
    payload = json.load(sys.stdin)
    updates = payload["updates"]

    doc, _aud = recover.readfile(src_path)
    updated = 0
    errors = []
    warnings = []
    renders = []
    for u in updates:
        handle, text = u["handle"], u["text"]
        entity = doc.entitydb.get(handle)
        if entity is None or entity.dxftype() != "DIMENSION":
            errors.append({"handle": handle, "message": "handle 不存在或不是 DIMENSION"})
            continue
        try:
            before = entity.dxf.get("geometry", "")
            entity.dxf.text = text
            entity.override().render()  # 重建图形块,写实文字(无 CAD REGEN 依赖)
            after = entity.dxf.get("geometry", "")
            renders.append({"handle": handle, "blockChanged": before != after})
            updated += 1
        except Exception as exc:  # noqa: BLE001 —— 单条失败不废整批(与 spec §5 一致)
            errors.append({"handle": handle, "message": str(exc)})

    doc.saveas(out_path)

    # 复读审计:确保写出的文件本身是合法 DXF(闸门原型的验收手段)。
    _doc2, aud2 = recover.readfile(out_path)

    print(json.dumps({
        "updated": updated,
        "errors": errors,
        "auditErrors": len(aud2.errors),
        "warnings": warnings,
        "renders": renders,
    }))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001 — 顶层兜底,统一走非 0 退出码 + stderr
        print(f"ezdxf_update_dims.py 失败:{exc}", file=sys.stderr)
        sys.exit(1)
