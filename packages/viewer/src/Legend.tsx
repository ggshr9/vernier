import * as React from 'react';
import { rampColor } from './colormap.js';
import type { OverlayField } from './overlay-types.js';

export interface LegendProps {
  field: OverlayField;
  fieldName: string;
}

function toCss([r, g, b]: [number, number, number]): string {
  return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
}

const STOPS = [0, 0.25, 0.5, 0.75, 1];

export function Legend({ field, fieldName }: LegendProps): JSX.Element | null {
  // 防御: 坏 overlay 结构下 field 可能在运行时为 undefined(双保险, Viewer 已先校验)
  if (!field || typeof field.min !== 'number' || typeof field.max !== 'number') return null;
  const gradient = STOPS.map((t) => `${toCss(rampColor(t))} ${t * 100}%`).join(', ');
  return (
    <div
      style={{
        position: 'absolute',
        right: 12,
        bottom: 12,
        background: 'rgba(255,255,255,0.9)',
        padding: '8px 10px',
        borderRadius: 4,
        fontSize: 12,
        fontFamily: 'sans-serif',
        color: '#222',
        minWidth: 160,
      }}
    >
      <div style={{ marginBottom: 4 }}>{fieldName}</div>
      <div
        style={{
          height: 10,
          borderRadius: 2,
          background: `linear-gradient(to right, ${gradient})`,
        }}
      />
      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4 }}>
        <span>{field.min.toFixed(3)}</span>
        <span>{field.unit}</span>
        <span>{field.max.toFixed(3)}</span>
      </div>
    </div>
  );
}
