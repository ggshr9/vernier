# @caliper/viewer

浏览器端 3D 查看器:加载 caliper server 产出的 `mesh.glb`,叠加 `overlay.json`(应力/位移云图),支持点选面高亮与位移放大动画。核心逻辑(scene/glb/colormap)可在 Node/headless 环境下单测;`ViewerCore`/`Viewer` 组件走浏览器 API(Canvas/WebGL/ResizeObserver),验收走 `demo/`。

## 安装

`@caliper/viewer` 只暴露 `dependencies: three-mesh-bvh`,其余通过 peerDependencies 由宿主项目提供:

```jsonc
// 宿主项目需自行安装
"peerDependencies": {
  "react": ">=18",
  "react-dom": ">=18",
  "three": ">=0.170"
}
```

```bash
pnpm add @caliper/viewer react react-dom three
```

## `<Viewer>` Props

| Prop | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `meshUrl` | `string` | 必填 | caliper server `import_model` 返回的 `meshUrl`(`.glb`,自定义 extras 携带 partIndex/faceId 映射)。 |
| `overlay` | `OverlayJson \| null` | `undefined` | 云图数据,通常是 `fetch(overlayUrl).then(r => r.json())` 的结果;`null`/未传时不显示云图与图例。 |
| `overlayField` | `'vonMises' \| 'displacement'` | `'vonMises'` | 当前显示的云图字段。 |
| `selection` | `number[]` | `[]` | 受控选中的 `faceId` 列表(与 `onSelectionChange` 配对使用)。 |
| `onSelectionChange` | `(faceIds: number[]) => void` | — | 点选回调:普通点击=单选(替换整个数组),Shift+点击=增删(命中面已选中则移除,否则追加);点击空白=清空(非 Shift)或不变(Shift)。 |
| `deformationScale` | `number` | `0` | 位移放大系数;`0`/`undefined` 表示不变形,显示原始几何。 |
| `style` | `React.CSSProperties` | — | 透传到最外层容器 `div`(内部再套 100%×100% 的 `<canvas>`,容器尺寸变化由 `ResizeObserver` 驱动重绘)。 |

组件同时导出 `Legend`(图例,`overlay` 存在时由 `Viewer` 内部自动渲染,无需单独接入)与底层 headless API(`buildViewerMeshes`/`pickFaceId`/`setSelection`/`applyOverlay`/`applyDeformation`/`parseCaliperGlb`/`rampColor`/`mapValuesToColors`/`ViewerCore`),供需要自定义渲染流程的调用方使用。

## overlay.json 契约

与 `packages/server/src/sim/overlay.ts` 的 `OverlayJson` 保持一致(viewer 侧在 `src/overlay-types.ts` 手动复制类型,不 import server 运行时代码):

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `vertexCount` | `number` | 全部零件顶点数之和,须与 `meshUrl` 对应 glb 的总顶点数一致;不一致时 `Viewer` 拒绝染色并报错,不会错染。 |
| `fields.vonMises` | `OverlayField` | Von Mises 应力场。 |
| `fields.displacement` | `OverlayField` | 位移幅值场。 |
| `fields.*.values` | `number[]`(长度 = `vertexCount`) | 逐顶点标量值。 |
| `fields.*.min` / `max` | `number` | 该字段的最小/最大值,用于图例与色阶归一化。 |
| `fields.*.unit` | `string` | 单位(如 `MPa`、`mm`),图例中间显示。 |
| `displacementVectors` | `number[]`(长度 = `vertexCount * 3`) | 逐顶点位移向量 `[dx, dy, dz, ...]`,`deformationScale` 变形时用于顶点偏移。 |
| `parts` | `{ start: number; count: number }[]` | 各零件在扁平顶点数组中的起止范围,须与 glb 内零件顺序一致。 |

## caliper server 如何产出 meshUrl / overlayUrl

1. `import_model`(MCP 工具)导入 STEP/STL,返回 `meshUrl: {publicBaseUrl}/models/{modelId}/mesh.glb`。
2. `create_study` + `run_study` 创建并执行线性静力分析(材料/固定面/载荷面/合力);`get_study_results` 轮询到 `status: 'done'` 后返回 `overlayUrl: {publicBaseUrl}/jobs/{studyId}/overlay.json`。
3. `publicBaseUrl` 默认 `http://localhost:9601`(`CALIPER_PORT` 环境变量可改端口);两个 URL 都是普通 HTTP GET,可直接 `curl` 或粘贴进 demo 的输入框。

## demo 用法

`demo/` 是零 server 耦合的纯视图验收壳:不调 MCP,只接受手动粘贴的 `meshUrl`/`overlayUrl`,受控演示 selection/overlay 字段切换/变形滑杆。

```bash
# 终端 1:起 caliper server(9601)
pnpm -F @caliper/server dev

# 终端 2:用 MCP client 或 curl 依次调 import_model → create_study → run_study → get_study_results,
# 拿到 meshUrl 与 overlayUrl

# 终端 3:起 viewer demo(5173)
pnpm -F @caliper/viewer demo
```

打开 `http://localhost:5173`,把 `meshUrl` 粘进左侧输入框(模型立即加载),`overlayUrl` 粘进第二个输入框(自动 `fetch` 并渲染云图),用「字段」下拉切换 vonMises/位移,拖动「变形」滑杆放大位移动画,鼠标左键点选面高亮(Shift+点选多选/取消)。

## 手动验收清单结果

以下 5 项验收清单:

1. 带孔板渲染、相机取景(轨道/缩放/平移流畅)— 已通过(2026-07-02 浏览器验收)
2. 点选高亮、Shift 多选与取消、拖拽不误触 — 已通过(2026-07-02 浏览器验收)
3. vonMises 与位移云图 + 图例(0.032–8.394MPa 与 API 一致)、字段切换 — 已通过(2026-07-02 浏览器验收)
4. 变形滑杆放大与归零还原 — 已通过(2026-07-02 浏览器验收)
5. 坏 overlay(result.json 冒充)→ 红色错误条 + 模型保持可用,恢复合法 overlay 后正常 — 已通过(2026-07-02 浏览器验收)

本次(实现者侧)已验证:`pnpm -F @caliper/viewer demo` 可正常起服务,`http://localhost:5173/` 返回 HTTP 200 且 HTML 含 `<div id="root">`;`pnpm -F @caliper/viewer test`(vitest + tsc --noEmit)全绿,无回归。
