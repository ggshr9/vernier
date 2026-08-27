# 样例模型(合成件,单位 mm,可自由分发)

两个纯合成 STEP,用于快速体验 Caliper。在接入了 caliper 的 MCP 对话里直接说:

> 用 caliper 导入 samples/stepped-shaft.step,看看它的特征

## stepped-shaft.step — 台阶轴(入门,13KB)

Ø80×40 + Ø40×60 同轴叠放,Ø16 通孔贯穿。适合第一次跑通:

- `import_model` → 包围盒/零件树/meshUrl(可推到 3D 面板)
- `list_drawing_features` → 回转轴、2 段台阶、1 个内孔
- `measure` / `mass_properties` → 量孔径、算重量(试试"用 45 钢算多重")

## flange-two-hole-groups.step — 双孔组法兰盘(进阶,82KB)

三段外径(Ø30 颈 / Ø50 轴 / Ø150 法兰),法兰面上两组均布孔:
**6×Ø10.2 @BCD80**(M12 螺纹底孔)+ **12×Ø8.5 @BCD120**(M10 螺纹底孔)。

看点:`list_drawing_features` 会把两组孔分别识别出来,并按 GB 粗牙底孔表
反推出"可能的螺纹规格"——纯几何输入,语义输出。再试:

- "把这两圈孔在 3D 里高亮"(show_in_panel + Inspector 点 chip)
- "给它自动出一张标注图"(annotate_drawing 需先有未标注 DXF;或等 compose 出图工具)
  —— 合成样例没有配套 DXF;出图链可用 `generate_drawing` 直接从 3D 生成整张图。

## 提示

- 真实客户模型同样走 `import_model`,支持 STEP(推荐,AP214/AP242)与 STL(仅查看,无法测量/仿真)。
