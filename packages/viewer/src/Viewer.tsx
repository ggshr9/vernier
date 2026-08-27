import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { ViewerCore } from './core.js';
import { parseCaliperGlb } from './glb.js';
import type { OverlayJson } from './overlay-types.js';
import { Legend } from './Legend.js';
import { Inspector } from './Inspector.js';
import { deriveFeaturesUrl, type InspectData } from './inspect.js';

export interface ViewerProps {
  meshUrl: string;
  overlay?: OverlayJson | null;
  overlayField?: 'vonMises' | 'displacement'; // 缺省 vonMises
  selection?: number[]; // 受控
  onSelectionChange?: (faceIds: number[]) => void; // 点选切换: 普通点=单选, shift=增删
  deformationScale?: number; // 0/undefined = 不变形
  featuresUrl?: string; // 缺省: 从 meshUrl 推导(.../mesh.glb → .../features)
  style?: React.CSSProperties;
}

/** InspectData 结构粗校验:字段齐全即可,不做深度递归——features 路由是 caliper 内部只读接口,
 * 校验目的仅为挡住"非 caliper URL/网络异常返回 HTML 或空对象"这类降级场景,不是防御恶意输入。
 * 关键:features 的五个子字段(steps/bores/holeGroups/chamfers/fillets)必须都是数组——
 * 否则 buildOverview/buildFaceFeatureIndex 里的 `[...features.steps]` spread 会对 undefined
 * 抛 TypeError 崩渲染树。`{faces:[],features:{}}`(非 caliper 端点可能返)必须在此判无效.
 * faces 每个元素也做浅校验(非 null 对象 + faceId:number + surface:string)——否则
 * `{faces:[null],...}` 能通过 Array.isArray 检查, faceDetail 里 `faces.find(f=>f.faceId===...)`
 * 对 null 求值直接 TypeError 崩渲染树。不深查 area/center 等其余字段,与本守卫一贯的浅查风格一致。 */
export function isValidInspectData(v: unknown): v is InspectData {
  if (typeof v !== 'object' || v === null) return false;
  const x = v as Partial<InspectData>;
  if (!Array.isArray(x.faces)) return false;
  for (const face of x.faces) {
    if (typeof face !== 'object' || face === null) return false;
    const fc = face as Partial<InspectData['faces'][number]>;
    if (typeof fc.faceId !== 'number' || typeof fc.surface !== 'string') return false;
  }
  const f = x.features as Partial<InspectData['features']> | undefined;
  if (typeof f !== 'object' || f === null) return false;
  return (
    Array.isArray(f.steps) &&
    Array.isArray(f.bores) &&
    Array.isArray(f.holeGroups) &&
    Array.isArray(f.chamfers) &&
    Array.isArray(f.fillets)
  );
}

const FIELD_NAMES: Record<'vonMises' | 'displacement', string> = {
  vonMises: 'Von Mises 应力',
  displacement: '位移',
};

/** overlay 结构校验: 结构不符 → 明确报错占位, 不静默错染/不崩溃组件树 */
export function isValidOverlay(o: unknown): o is OverlayJson {
  if (typeof o !== 'object' || o === null) return false;
  const x = o as Partial<OverlayJson>;
  if (
    typeof x.vertexCount !== 'number' ||
    !Array.isArray(x.fields?.vonMises?.values) ||
    !Array.isArray(x.fields?.displacement?.values) ||
    !Array.isArray(x.displacementVectors)
  ) {
    return false;
  }
  // 每 field 的 values.length 必须等于 GLB 总顶点数(Global Constraints);
  // displacementVectors 是逐顶点 (x,y,z) 三元组,长度必须是 vertexCount 的 3 倍。
  // 截断的数组能通过上面的结构检查,但会在渲染/变形时越界产出 NaN 顶点,故在此直接拦截。
  return (
    x.fields!.vonMises.values.length === x.vertexCount &&
    x.fields!.displacement.values.length === x.vertexCount &&
    x.displacementVectors.length === x.vertexCount * 3
  );
}

export function Viewer(props: ViewerProps): JSX.Element {
  const { meshUrl, overlay, overlayField, selection, onSelectionChange, deformationScale, featuresUrl, style } =
    props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const coreRef = useRef<ViewerCore | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [overlayError, setOverlayError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [inspectData, setInspectData] = useState<InspectData | null>(null);
  // overlay 是否已被 core 接受(结构+顶点数都通过); effects 按声明顺序执行, deformation effect 读到的是本轮 overlay effect 的结论
  const overlayOkRef = useRef(false);

  const field = overlayField ?? 'vonMises';
  // 结构校验(同步, 渲染与 effects 共用同一结论)
  const overlayStructValid = overlay == null || isValidOverlay(overlay);
  const safeOverlay = overlayStructValid ? overlay ?? null : null;

  // 受控 selection / onSelectionChange 走 ref, 让挂载时创建的 handlePick 始终读到最新值
  //(父组件传内联回调也不失效, 且不必因 props 变化重建 ViewerCore)
  const selectionRef = useRef<number[] | undefined>(selection);
  useEffect(() => {
    selectionRef.current = selection;
  }, [selection]);
  const onSelectionChangeRef = useRef<ViewerProps['onSelectionChange']>(onSelectionChange);
  useEffect(() => {
    onSelectionChangeRef.current = onSelectionChange;
  }, [onSelectionChange]);

  // 挂载: 创建 ViewerCore(仅一次, 卸载时 dispose)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handlePick = (pick: { faceId: number; partIndex: number } | null, additive: boolean) => {
      const onSelectionChange = onSelectionChangeRef.current;
      if (!onSelectionChange) return;
      const cur = selectionRef.current ?? [];
      if (!pick) {
        onSelectionChange(additive ? cur : []);
        return;
      }
      if (additive) {
        onSelectionChange(
          cur.includes(pick.faceId) ? cur.filter((f) => f !== pick.faceId) : [...cur, pick.faceId],
        );
      } else {
        onSelectionChange([pick.faceId]);
      }
    };

    const core = new ViewerCore({ canvas, onPick: handlePick });
    coreRef.current = core;

    return () => {
      core.dispose();
      coreRef.current = null;
    };
  }, []);

  // meshUrl 变化: fetch → parse → core.load(load 内部自带旧网格清理)
  useEffect(() => {
    const core = coreRef.current;
    if (!core) return;
    setError(null);
    setLoaded(false);

    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(meshUrl, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const parts = parseCaliperGlb(buf);
        core.load(parts);
        setLoaded(true);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(`模型加载失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();

    return () => controller.abort();
  }, [meshUrl]);

  // features 自拉(只读检查抽屉数据源): meshUrl/featuresUrl 变化 → 先清空, 再拉.
  // 优雅降级铁律: fetch/解析任何失败(网络错误/非 ok/结构不符/URL 推导不出)→ inspectData=null, 绝不抛出/崩 viewer 树.
  useEffect(() => {
    setInspectData(null);
    const url = featuresUrl ?? deriveFeaturesUrl(meshUrl);
    if (!url) return;

    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) {
          setInspectData(null);
          return;
        }
        const json: unknown = await res.json();
        // 防 stale-set: await 期间若 meshUrl/featuresUrl 已变(effect 已 cleanup abort), 本次 controller
        // 已过期, 不能再 setInspectData —— 否则切模型 A→B 时 A 的迟到响应可能盖在 B 的结果上面(竞态)。
        if (controller.signal.aborted) return;
        setInspectData(isValidInspectData(json) ? json : null);
      } catch {
        if (controller.signal.aborted) return;
        setInspectData(null);
      }
    })();

    return () => controller.abort();
  }, [meshUrl, featuresUrl]);

  useEffect(() => {
    if (!loaded) return;
    coreRef.current?.setSelection(selection ?? []);
  }, [selection, loaded]);

  useEffect(() => {
    if (!loaded) return;
    const core = coreRef.current;
    if (!core) return;
    if (overlay != null && !overlayStructValid) {
      // 结构不符: 视同错误, 不传给 core/Legend, 模型保持基色可交互
      overlayOkRef.current = false;
      core.setOverlay(null, field);
      setOverlayError('overlay 数据无效或与当前模型不匹配');
      return;
    }
    try {
      core.setOverlay(safeOverlay, field); // 顶点数不符时 scene 层会 throw
      overlayOkRef.current = safeOverlay != null;
      setOverlayError(null);
    } catch (err) {
      overlayOkRef.current = false;
      core.setOverlay(null, field);
      setOverlayError(err instanceof Error ? err.message : String(err));
    }
  }, [overlay, safeOverlay, overlayStructValid, field, loaded]);

  useEffect(() => {
    if (!loaded) return;
    const core = coreRef.current;
    if (!core) return;
    try {
      // overlay 未被接受(结构/顶点数不符)时不做变形, 避免用错位的位移向量污染顶点
      core.setDeformation(overlayOkRef.current ? safeOverlay : null, deformationScale ?? 0);
    } catch (err) {
      core.setDeformation(null, 0);
      setOverlayError(err instanceof Error ? err.message : String(err));
    }
  }, [safeOverlay, deformationScale, loaded]);

  // ResizeObserver 驱动 resize
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      coreRef.current?.resize(width, height);
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  return (
    <div ref={containerRef} style={{ position: 'relative', width: '100%', height: '100%', ...style }}>
      <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block' }} />
      {error && (
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(255,255,255,0.9)',
            color: '#c00',
            fontFamily: 'sans-serif',
            fontSize: 14,
            textAlign: 'center',
            padding: 16,
          }}
        >
          {error}
        </div>
      )}
      {overlayError && (
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            background: 'rgba(200,0,0,0.85)',
            color: '#fff',
            fontFamily: 'sans-serif',
            fontSize: 13,
            textAlign: 'center',
            padding: '6px 12px',
          }}
        >
          {overlayError}
        </div>
      )}
      {loaded && safeOverlay && !overlayError && (
        <Legend field={safeOverlay.fields[field]} fieldName={FIELD_NAMES[field]} />
      )}
      {loaded && (
        <Inspector
          data={inspectData}
          selectedFaceIds={selection ?? []}
          onPickFeature={(faceIds) => onSelectionChange?.(faceIds)}
        />
      )}
    </div>
  );
}
