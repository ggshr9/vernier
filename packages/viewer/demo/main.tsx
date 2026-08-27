import { createRoot } from 'react-dom/client';
import { useState, useEffect } from 'react';
import { Viewer } from '../src/index.js';
import type { OverlayJson } from '../src/overlay-types.js';

// 一套 shadcn/Tailwind 风格的宿主设计 token——注入到 viewer 容器,预览 Inspector
// 嵌入宿主应用后的样式(明/暗均可预览)。
const HOST_TOKENS = `
.host-theme{
  --radius:0.625rem;
  --popover:oklch(1 0 0); --popover-foreground:oklch(0.141 0.005 285.823);
  --border:oklch(0.92 0.004 286.32);
  --muted-foreground:oklch(0.552 0.016 285.938);
  --secondary:oklch(0.967 0.001 286.375); --secondary-foreground:oklch(0.21 0.006 285.885);
  --primary:oklch(0.21 0.006 285.885); --primary-foreground:oklch(0.985 0 0);
  --accent:oklch(0.967 0.001 286.375);
  --font-sans:ui-sans-serif,system-ui,sans-serif;
  font-family:var(--font-sans);
}
.host-theme.dark{
  --popover:oklch(0.21 0.006 285.885); --popover-foreground:oklch(0.985 0 0);
  --border:oklch(1 0 0 / 10%);
  --muted-foreground:oklch(0.705 0.015 286.067);
  --secondary:oklch(0.274 0.006 286.033); --secondary-foreground:oklch(0.985 0 0);
  --primary:oklch(0.92 0.004 286.32); --primary-foreground:oklch(0.21 0.006 285.885);
  --accent:oklch(0.274 0.006 286.033);
}
`;

function App() {
  const [meshUrl, setMeshUrl] = useState('');
  const [overlayUrl, setOverlayUrl] = useState('');
  const [overlay, setOverlay] = useState<OverlayJson | null>(null);
  const [field, setField] = useState<'vonMises' | 'displacement'>('vonMises');
  const [selection, setSelection] = useState<number[]>([]);
  const [deform, setDeform] = useState(0);
  const [dark, setDark] = useState(false);

  useEffect(() => {
    if (!overlayUrl) { setOverlay(null); return; }
    fetch(overlayUrl).then((r) => r.json()).then(setOverlay).catch(() => setOverlay(null));
  }, [overlayUrl]);

  return (
    <div style={{ display: 'flex', height: '100vh', fontFamily: 'system-ui' }}>
      <style>{HOST_TOKENS}</style>
      <div style={{ width: 320, padding: 12, borderRight: '1px solid #ddd' }}>
        <h3>Caliper Viewer Demo</h3>
        <label>meshUrl<input style={{ width: '100%' }} value={meshUrl} onChange={(e) => setMeshUrl(e.target.value)} /></label>
        <label>overlayUrl<input style={{ width: '100%' }} value={overlayUrl} onChange={(e) => setOverlayUrl(e.target.value)} /></label>
        <div>
          字段:
          <select value={field} onChange={(e) => setField(e.target.value as any)}>
            <option value="vonMises">von Mises</option>
            <option value="displacement">位移</option>
          </select>
        </div>
        <div>变形 ×<input type="range" min="0" max="200" value={deform} onChange={(e) => setDeform(Number(e.target.value))} />{deform}</div>
        <div>选中面:{selection.join(', ') || '无'}</div>
        <div style={{ marginTop: 8 }}>
          <label><input type="checkbox" checked={dark} onChange={(e) => setDark(e.target.checked)} /> 暗色主题(预览 Inspector 明/暗)</label>
        </div>
        <p style={{ color: '#666', fontSize: 12 }}>
          用 curl/agent 调 caliper server 的 import_model / run_study 拿 meshUrl 与 overlayUrl 粘贴到上方。
          点选=单选,Shift+点选=多选/取消。
        </p>
        <p style={{ color: '#666', fontSize: 12 }}>
          「🔍 检查」Inspector 随 meshUrl 自动出现(Viewer 内部从 meshUrl 推导 features URL 拉取特征);
          样式消费宿主设计 token,此容器已注入主题变量——所见即嵌入宿主应用后的效果。
        </p>
      </div>
      <div className={`host-theme${dark ? ' dark' : ''}`} style={{ flex: 1 }}>
        {meshUrl ? (
          <Viewer meshUrl={meshUrl} overlay={overlay} overlayField={field}
            selection={selection} onSelectionChange={setSelection}
            deformationScale={deform} style={{ width: '100%', height: '100%' }} />
        ) : <div style={{ padding: 40, color: '#999' }}>输入 meshUrl 开始</div>}
      </div>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
