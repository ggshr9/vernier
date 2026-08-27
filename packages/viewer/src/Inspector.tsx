import * as React from 'react';
import { useMemo, useState } from 'react';
import {
  buildFaceFeatureIndex,
  buildOverview,
  faceDetail,
  round,
  type InspectData,
  type FaceFeature,
  type OverviewItem,
} from './inspect.js';

export interface InspectorProps {
  data: InspectData | null; // null → 特征区显"无特征数据"
  selectedFaceIds: number[]; // viewer 当前有效选择(读:详情显最后一个)
  onPickFeature: (faceIds: number[]) => void; // 点概览 chip → 高亮这些面(=setSelection)
}

// 对齐宿主(shadcn/Tailwind)设计系统:直接消费其 CSS 变量,Inspector 渲染在宿主主题
// DOM 内时自动取到主题值并随明/暗切换;独立 caliper demo 无这些变量时走 fallback。
// 只依赖确定存在于 :root 的 --radius / 各语义色,不依赖 @theme inline 生成的 --radius-sm 等。
const V = {
  panelBg: 'var(--popover, #ffffff)',
  panelFg: 'var(--popover-foreground, #18181b)',
  border: 'var(--border, #e4e4e7)',
  muted: 'var(--muted-foreground, #71717a)',
  chipBg: 'var(--secondary, #f4f4f5)',
  chipFg: 'var(--secondary-foreground, #18181b)',
  activeBg: 'var(--primary, #18181b)',
  activeFg: 'var(--primary-foreground, #fafafa)',
  radius: 'var(--radius, 0.625rem)',
  radiusSm: 'calc(var(--radius, 0.625rem) - 4px)',
} as const;

// hover / 过渡 / 滚动条走一次性注入的 scoped <style>(仍无 UI 库依赖)。
const INSPECTOR_CSS = `
.cal-insp{font-family:inherit;font-size:12.5px;line-height:1.5;box-sizing:border-box}
.cal-insp *,.cal-insp *::before,.cal-insp *::after{box-sizing:border-box}
.cal-insp-chip{display:inline-flex;align-items:center;padding:2px 8px;margin:0 4px 4px 0;
  border:1px solid ${V.border};background:${V.chipBg};color:${V.chipFg};font-size:12px;
  border-radius:${V.radiusSm};cursor:pointer;font-family:inherit;transition:background .12s,border-color .12s,color .12s}
.cal-insp-chip:hover{border-color:${V.muted}}
.cal-insp-chip[data-active="true"]{background:${V.activeBg};color:${V.activeFg};border-color:${V.activeBg}}
.cal-insp-toggle{transition:background .12s,box-shadow .12s}
.cal-insp-toggle:hover{background:var(--accent, #f4f4f5)}
.cal-insp-x{background:none;border:none;color:${V.muted};cursor:pointer;font-size:14px;padding:0 2px;border-radius:4px;line-height:1}
.cal-insp-x:hover{color:${V.panelFg}}
.cal-insp-scroll::-webkit-scrollbar{width:8px}
.cal-insp-scroll::-webkit-scrollbar-thumb{background:${V.border};border-radius:4px}
`;

/** 只读检查抽屉:概览(检测特征分组)+ 详情(点选面的追溯)。纯内联 CSS,不引 UI 库。 */
export function Inspector(props: InspectorProps): JSX.Element {
  const { data, selectedFaceIds, onPickFeature } = props;
  const [expanded, setExpanded] = useState(false);

  // overview/index 只依赖 data(不依赖 selectedFaceIds/expanded), 每次 render 重算白费——
  // 尤其 selectedFaceIds 变化(每次点选)就会触发 Inspector re-render, 若不缓存则每次点选都重扫全部特征。
  // 挂 useMemo 必须在任何 early return 之前调用(Hooks 规则), 故先算再判断 expanded。
  const overview = useMemo(() => (data ? buildOverview(data.features) : []), [data]);
  const index = useMemo(
    () => (data ? buildFaceFeatureIndex(data.features) : new Map<number, FaceFeature>()),
    [data],
  );
  // 单遍分组: overview 内本已按 台阶→内孔→孔组→倒角→圆角 固定顺序追加, Map 保留首次插入顺序,
  // 分组结果的组次序与原数组遍历顺序天然一致——不必再 Set 收集组名后逐组 filter(O(n²))。
  const grouped = useMemo(() => {
    const m = new Map<OverviewItem['group'], OverviewItem[]>();
    for (const item of overview) {
      const bucket = m.get(item.group);
      if (bucket) {
        bucket.push(item);
      } else {
        m.set(item.group, [item]);
      }
    }
    return m;
  }, [overview]);

  const lastFaceId = selectedFaceIds.length > 0 ? selectedFaceIds[selectedFaceIds.length - 1] : null;

  if (!expanded) {
    return (
      <>
        <style>{INSPECTOR_CSS}</style>
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="cal-insp cal-insp-toggle"
          style={{
            position: 'absolute',
            right: 12,
            top: 12,
            padding: '6px 12px',
            borderRadius: V.radius,
            background: V.panelBg,
            color: V.panelFg,
            border: `1px solid ${V.border}`,
            boxShadow: '0 1px 2px rgba(0,0,0,0.06)',
            cursor: 'pointer',
            fontWeight: 500,
          }}
        >
          🔍 检查
        </button>
      </>
    );
  }

  const detail = data != null && lastFaceId != null ? faceDetail(lastFaceId, data.faces, index) : null;

  const sectionLabel: React.CSSProperties = {
    color: V.muted,
    fontSize: 11,
    fontWeight: 500,
    letterSpacing: '0.02em',
    marginBottom: 6,
  };
  const detailRow = (k: string, v: React.ReactNode) => (
    <div style={{ display: 'flex', gap: 8, marginBottom: 3 }}>
      <span style={{ color: V.muted, minWidth: 48, flexShrink: 0 }}>{k}</span>
      <span style={{ wordBreak: 'break-all' }}>{v}</span>
    </div>
  );

  return (
    <>
      <style>{INSPECTOR_CSS}</style>
      <div
        className="cal-insp cal-insp-scroll"
        style={{
          position: 'absolute',
          right: 12,
          top: 12,
          width: 264,
          maxHeight: 'calc(100% - 24px)',
          overflowY: 'auto',
          background: V.panelBg,
          color: V.panelFg,
          border: `1px solid ${V.border}`,
          borderRadius: V.radius,
          boxShadow: '0 10px 30px -10px rgba(0,0,0,0.25)',
          padding: 12,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <span style={{ fontWeight: 600, fontSize: 13 }}>🔍 检查</span>
          <button type="button" onClick={() => setExpanded(false)} className="cal-insp-x" aria-label="收起">
            ✕
          </button>
        </div>

        <div style={{ marginBottom: 12 }}>
          <div style={sectionLabel}>概览</div>
          {data == null ? (
            <div style={{ color: V.muted }}>无特征数据</div>
          ) : (
            Array.from(grouped.entries()).map(([group, items]) => (
              <div key={group} style={{ marginBottom: 8 }}>
                <div style={{ color: V.muted, fontSize: 11, marginBottom: 3 }}>{group}</div>
                <div>
                  {items.map((item, i) => {
                    const active = lastFaceId != null && item.faceIds.includes(lastFaceId);
                    return (
                      <button
                        key={`${group}-${i}`}
                        type="button"
                        className="cal-insp-chip"
                        data-active={active}
                        onClick={() => onPickFeature(item.faceIds)}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        <div style={{ borderTop: `1px solid ${V.border}`, paddingTop: 10 }}>
          <div style={sectionLabel}>详情</div>
          {lastFaceId == null ? (
            <div style={{ color: V.muted }}>点击 3D 面查看</div>
          ) : detail == null ? (
            <div style={{ color: V.muted }}>faceId {lastFaceId}(无面信息)</div>
          ) : (
            <div>
              {detailRow('faceId', detail.faceId)}
              {detailRow('类型', detail.surface)}
              {detail.diameter != null && detailRow('直径', round(detail.diameter))}
              {detailRow('面积', round(detail.area))}
              {detailRow(
                '归属',
                detail.feature ? (
                  detail.feature.label
                ) : (
                  <span style={{ color: V.muted }}>未归入检测特征</span>
                ),
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
