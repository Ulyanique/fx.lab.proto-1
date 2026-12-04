import { DEFS, isFloatSocket, visibleParams } from '../engine/defs';
import type { GNode, Graph, ParamDef } from '../engine/types';

export const W = 214;
export const HEAD = 24;
export const ROW = 20;
export const RAMP_H = 64;

export interface Row { kind: 'port' | 'param'; y: number; h: number; p?: ParamDef }
export interface Layout { h: number; rows: Row[]; sock: Record<string, { x: number; y: number }> }

/**
 * Layout depends only on the node object. Store updates are immutable, so nodes that didn't change
 * keep their identity — caching by identity keeps Layout objects stable and lets memoized views skip renders.
 */
const cache = new WeakMap<GNode, Layout>();
export function layoutNode(n: GNode): Layout {
  let l = cache.get(n);
  if (!l) { l = computeLayout(n); cache.set(n, l); }
  return l;
}

function computeLayout(n: GNode): Layout {
  const def = DEFS[n.type];
  const rows: Row[] = [];
  const sock: Layout['sock'] = {};
  let y = HEAD;
  const hasPort = !!(def.in || def.out);
  const portH = def.cat === 'Value' ? 34 : ROW;
  if (n.collapsed) {
    sock.in = { x: 0, y: HEAD / 2 };
    sock.out = { x: W, y: HEAD / 2 };
    for (const p of def.params) if (isFloatSocket(p)) sock[p.key] = { x: 0, y: HEAD / 2 };
    return { h: HEAD, rows, sock };
  }
  if (hasPort) {
    rows.push({ kind: 'port', y, h: portH });
    sock.in = { x: 0, y: y + portH / 2 };
    sock.out = { x: W, y: y + portH / 2 };
    y += portH;
  }
  for (const p of visibleParams(def, n.params)) {
    const h = p.type === 'ramp' ? RAMP_H : ROW;
    rows.push({ kind: 'param', y, h, p });
    if (isFloatSocket(p)) sock[p.key] = { x: 0, y: y + h / 2 };
    y += h;
  }
  return { h: y + 5, rows, sock };
}

export const TYPE_COLOR: Record<string, string> = {
  particles: '#d8d8d8',
  layer: '#ff8a3d',
  float: '#6e9bff',
};

export const CAT_COLOR: Record<string, string> = {
  Emitter: '#e0a24a',
  Modifier: '#6f7a86',
  Render: '#e8e8e8',
  Value: '#5f8fd6',
  Output: '#ffffff',
};

/** Nodes whose box lies entirely inside any of the given frames. */
export function nodesInFrames(g: Graph, frameIds: string[]): string[] {
  const frames = (g.frames ?? []).filter((f) => frameIds.includes(f.id));
  if (!frames.length) return [];
  return g.nodes
    .filter((n) => {
      const h = layoutNode(n).h;
      return frames.some((f) => n.x >= f.x && n.y >= f.y && n.x + W <= f.x + f.w && n.y + h <= f.y + f.h);
    })
    .map((n) => n.id);
}

/** Bounding box of all nodes and frames in graph space (null for an empty graph). */
export function graphBounds(g: Graph): { x0: number; y0: number; x1: number; y1: number } | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of g.nodes) {
    x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + W); y1 = Math.max(y1, n.y + layoutNode(n).h);
  }
  for (const f of g.frames ?? []) {
    x0 = Math.min(x0, f.x); y0 = Math.min(y0, f.y); x1 = Math.max(x1, f.x + f.w); y1 = Math.max(y1, f.y + f.h);
  }
  return Number.isFinite(x0) ? { x0, y0, x1, y1 } : null;
}
