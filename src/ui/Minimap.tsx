import { memo, useRef } from 'react';
import { DEFS } from '../engine/defs';
import type { Graph } from '../engine/types';
import { CAT_COLOR, W, graphBounds, layoutNode } from './layout';

const MW = 200, MH = 130, PAD = 6;

/** Overview of the whole graph with the visible area; click or drag to navigate. */
export const Minimap = memo(function Minimap({ graph, view, vw, vh, onCenter }: {
  graph: Graph;
  view: { x: number; y: number; k: number };
  vw: number;
  vh: number;
  /** center the editor on this graph-space point */
  onCenter: (gx: number, gy: number) => void;
}) {
  const ref = useRef<SVGSVGElement>(null);
  const b = graphBounds(graph);
  if (!b || vw < 2) return null;
  // visible rect in graph space
  const vx0 = -view.x / view.k, vy0 = -view.y / view.k, vx1 = vx0 + vw / view.k, vy1 = vy0 + vh / view.k;
  const x0 = Math.min(b.x0, vx0), y0 = Math.min(b.y0, vy0), x1 = Math.max(b.x1, vx1), y1 = Math.max(b.y1, vy1);
  const s = Math.min((MW - PAD * 2) / (x1 - x0), (MH - PAD * 2) / (y1 - y0));
  const ox = PAD + ((MW - PAD * 2) - (x1 - x0) * s) / 2 - x0 * s;
  const oy = PAD + ((MH - PAD * 2) - (y1 - y0) * s) / 2 - y0 * s;

  const nav = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    onCenter((e.clientX - r.left - ox) / s, (e.clientY - r.top - oy) / s);
  };
  return (
    <svg
      ref={ref} className="fx-minimap" width={MW} height={MH}
      onPointerDown={(e) => {
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        nav(e);
      }}
      onPointerMove={(e) => { if (e.buttons & 1) nav(e); }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {(graph.frames ?? []).map((f) => (
        <rect key={f.id} x={ox + f.x * s} y={oy + f.y * s} width={f.w * s} height={f.h * s} fill={f.color} fillOpacity={0.35} stroke={f.color} />
      ))}
      {graph.nodes.map((n) => (
        <rect key={n.id} x={ox + n.x * s} y={oy + n.y * s} width={Math.max(1.5, W * s)} height={Math.max(1.5, layoutNode(n).h * s)}
          fill={CAT_COLOR[DEFS[n.type].cat]} fillOpacity={0.75} />
      ))}
      <rect x={ox + vx0 * s} y={oy + vy0 * s} width={(vx1 - vx0) * s} height={(vy1 - vy0) * s} className="fx-minimap-view" />
    </svg>
  );
});
