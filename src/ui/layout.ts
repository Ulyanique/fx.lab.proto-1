import { DEFS, isFloatSocket, visibleParams } from '../engine/defs';
import type { GNode, ParamDef } from '../engine/types';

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
