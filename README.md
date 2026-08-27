# Caliper(卡尺)

面向 agent 的工程能力 MCP server:让没有商业 CAD/CAE 软件的用户在对话里完成**几何验证**(看模型、测尺寸、干涉检查、质量属性)、**出图/审图/公差建议**和**线性静力分析**("这个铝支架能不能承受 500N")。

- 几何内核:opencascade.js(WASM);仿真:Gmsh + CalculiX;仿真基准:悬臂梁位移与解析解偏差 2.16%。

## 运行

```bash
pnpm install
pnpm dev          # 起 server,默认 http://localhost:9601
curl http://localhost:9601/health
```

## 快速体验(样例模型)

`samples/` 内置两个合成 STEP(单位 mm,可自由分发):**台阶轴**(入门)与**双孔组法兰盘**(能看到孔组+螺纹规格的语义识别)。在接入了 caliper 的对话里直接说:

> 用 caliper 导入 samples/flange-two-hole-groups.step,看看它的特征

详见 `samples/README.md`(含逐工具的试玩台词)。

要求 Node ≥ 20。数据目录默认 `~/.caliper`(环境变量 `CALIPER_DATA_DIR` 覆盖),端口 `CALIPER_PORT` 覆盖。

## 接入 MCP 客户端

在任意支持远程 MCP 的客户端注册:`http://localhost:9601/mcp`(streamable HTTP,无状态)。

## MCP 工具(24 个)

**几何**

| 工具 | 说明 |
|---|---|
| `list_samples` | 列内置合成样例的绝对路径(用户说"随便找个零件试试"时先调它)|
| `import_model` | 导入 STEP/STL(≤50MB),返回摘要 + `meshUrl`(GLB,含 faceMap)|
| `list_parts` | 零件树 |
| `list_faces` | 面元数据(faceId/曲面类型/面积/质心/圆柱面直径与轴向),供语言定位面 |
| `measure` | distance(两面最小距离)/ hole_diameter / bbox,单位 mm |
| `mass_properties` | 体积 mm³ / 重心 / 质量(**克**;材料名查库或直接给 density g/cm³)|
| `check_interference` | 零件两两布尔求交,返回干涉对与交叠体积 |

**3D 面板(宿主 viewer)**

| 工具 | 说明 |
|---|---|
| `show_in_panel` | 把模型推到宿主 viewer 的 3D 面板 |
| `highlight_faces` | 在面板里高亮指定 faceId——把"哪个孔组/哪条尺寸对应哪个面"直接指出来 |
| `show_overlay` | 把已完成分析的应力云图推到面板 |

**出图 / 图纸**

| 工具 | 说明 |
|---|---|
| `list_drawing_features` | 回转轴、台阶序列、内孔、均布孔组(按 GB 底孔表反推可能螺纹)、倒角、圆角 |
| `generate_drawing` | **不要底图**,从 3D 直接生成整张图:HLR 出全剖主视图+俯视图 → 排图 → 自动标注(仅回转体)|
| `annotate_drawing` | 把 3D 真值标注到客户 DXF 上(新图层 `CALIPER_DIMS`,原图不改)|
| `eval_drawing_annotation` | 候选标注图 vs 客户已标注图:coverage / valueAccuracy |
| `audit_drawing_consistency` | 图模一致性审计六桶,可选产出上色 DXF 与 SVG 报告图 |
| `export_audit_report` | 审计结果导出 **Word 报告**(摘要表/漂移明细/内嵌上色图)+ PNG 预览(可对话内预览)|

**公差**

| 工具 | 说明 |
|---|---|
| `extract_tolerance_habits` | 从客户历史图学公差习惯(kind×尺寸段分桶)|
| `advise_tolerances` | 逐条公差建议卡 + 三依据(客户习惯 / FEA 余量 / GB IT),**不自动落图** |
| `apply_tolerances` | 把工程师拍板的公差写回 DXF |
| `get_face_stress` | 面级应力摘要(供公差建议的 FEA 依据)|

**仿真**

| 工具 | 说明 |
|---|---|
| `list_materials` | 内置材料库(21 种金属/塑料:E/ν/密度/屈服)|
| `create_study` | 线性静力分析定义:材料 + 固定面 + 载荷面与合力(N)|
| `run_study` | 入串行队列执行(Gmsh 二阶四面体 → CalculiX → .frd 解析)|
| `get_study_results` | 最大 von Mises / 最大位移 / 安全系数 + 假设声明 + resultUrl(节点级数据)|

所有工具错误均为结构化中文对象 `{ code, message, suggestion }`。STL 无 B-Rep:仅查看/近似质量属性,拒绝面测量与仿真;仿真当前限单零件(装配需接触定义,未支持)。**结果定位是快速工程验证,非认证计算**——工具描述与结果均内置假设声明。

## 仿真求解器

需要 Gmsh 与 CalculiX(ccx)二进制。定位顺序:`CALIPER_GMSH_PATH`/`CALIPER_CCX_PATH` 环境变量 → `~/.caliper/bin/` → PATH。缺失时工具会报 `E_SOLVER_MISSING` 并附安装指引:

```bash
brew install gmsh                     # Gmsh
# CalculiX(conda-forge 有 osx-arm64 官方构建):
brew install micromamba
micromamba create -y -p ~/.caliper/conda-ccx -c conda-forge calculix
ln -sf ~/.caliper/conda-ccx/bin/ccx ~/.caliper/bin/ccx
```

作业产物(网格/求解输入输出/结果 JSON)落盘 `~/.caliper/jobs/{id}/`,可追溯可重算;子进程超时 600 秒;约束不足会被翻译为"固定约束不足以限制刚体运动"。

## 信任边界(重要)

本 server 是**本地单机工具**:绑定 `127.0.0.1`、无鉴权、`import_model` 接受本机任意绝对路径读取文件。这是"数据不出机器"定位下的既定取舍。**切勿将端口暴露到非回环地址**;多用户/远程场景需要另行加鉴权与路径白名单(不在当前范围)。CORS 仅放行本机回环源(localhost/127.0.0.1 任意端口)的浏览器页面。

**鉴权(可选)**:设 `CALIPER_JWT_SECRET` 即开启 OAuth 2.1 鉴权——`/mcp` 强制 `Authorization: Bearer <JWT>`(裸连返回 401 + RFC 9728 challenge,MCP 客户端可自动发现授权服务器完成动态注册 + PKCE 登录);mesh/features/jobs 浏览器路由强制 HMAC 签名 URL(工具返回的链接已带签名,24h 有效,过期重调工具即可)。用户自助注册于授权页(账号存 `~/.caliper/auth/users.json`,scrypt;手工把某用户的 `gen` +1 = 即时撤销其全部存量令牌)。未设 `CALIPER_JWT_SECRET` 时行为与历史版本完全一致(本地单机、无鉴权)。远程部署建议:`CALIPER_HOST=0.0.0.0` + `CALIPER_JWT_SECRET` + `CALIPER_PUBLIC_BASE_URL` 三件套。

## 开发

```bash
pnpm test                          # 12 个测试文件 / 37 测试(vitest)
pnpm -F @caliper/server fixtures   # 重新生成测试 fixture(OCCT 自举,含已知解析值)
```

架构要点:opencascade.js(WASM)驻 worker 线程(崩溃自动重启,模型会话随之失效);tessellation 产出 GLB,`mesh.extras.faceMap` 记录 B-Rep face ID ↔ 三角形区间(three.js 面拾取的桥梁);faceId = TopExp_Explorer 遍历序,全系统唯一权威。

测试输出中两行 `ERR StepFile` 是损坏文件用例触发的 OCCT stderr,属预期。
