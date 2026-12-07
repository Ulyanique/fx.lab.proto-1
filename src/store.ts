import { create } from 'zustand';
import { DEFS, FRAME_COLORS, FRAME_MIN_H, FRAME_MIN_W, defaultParams, normalizeGraph } from './engine/defs';
import { W as NODE_W, layoutNode } from './ui/layout';
import { PRESETS, clone } from './engine/presets';
import type { GFrame, GLink, GNode, Graph, ParamValue } from './engine/types';
import type { Key } from './engine/anim';
import { meshId, usedMeshes, type MeshAsset } from './engine/meshsdf';

const LS_GRAPH = 'fxlab.graph.v1';
const LS_LIB = 'fxlab.library.v1';
const LS_CLIP = 'fxlab.clipboard.v1';

function loadInitial(): Graph {
  try {
    const s = localStorage.getItem(LS_GRAPH);
    if (s) {
      const g = normalizeGraph(JSON.parse(s));
      if (g.nodes.length) return g;
    }
  } catch { /* ignore */ }
  return clone(PRESETS.Campfire);
}

function loadLib(): Record<string, Graph> {
  try {
    const s = localStorage.getItem(LS_LIB);
    if (s) {
      const raw = JSON.parse(s);
      if (raw && typeof raw === 'object') {
        const out: Record<string, Graph> = {};
        for (const [k, g] of Object.entries(raw)) out[k] = normalizeGraph(g);
        return out;
      }
    }
  } catch { /* ignore */ }
  return {};
}

/** localStorage can throw (quota exceeded, private mode) — never let that crash the app. */
function persist(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    console.warn('[fxlab] could not write to localStorage', e);
    return false;
  }
}

/** Keep only selected ids that still exist in the graph. */
const pruneSelection = (g: Graph, sel: string[]) => {
  const ids = new Set([...g.nodes.map((n) => n.id), ...(g.frames ?? []).map((f) => f.id)]);
  return sel.filter((id) => ids.has(id));
};

const SINGLETON_TYPES = new Set(['output']);

/**
 * Undo history stores graph *references*. Every store update is immutable, so consecutive snapshots
 * share all unchanged nodes/params (structural sharing) — no JSON round-trips, tiny memory per step.
 */
export const HISTORY_LIMIT = 200;
const pushHistory = (stack: Graph[], g: Graph) => {
  // drop no-op entries (e.g. a click that snapshotted but changed nothing)
  let end = stack.length;
  while (end > 0 && stack[end - 1] === g) end--;
  const next = stack.slice(Math.max(0, end - (HISTORY_LIMIT - 1)), end);
  next.push(g);
  return next;
};
/** Pop the newest entry that actually differs from `cur`. */
const popHistory = (stack: Graph[], cur: Graph): [Graph | undefined, Graph[]] => {
  let end = stack.length;
  while (end > 0 && stack[end - 1] === cur) end--;
  return end > 0 ? [stack[end - 1], stack.slice(0, end - 1)] : [undefined, []];
};
/** True if undo/redo would change something. */
export const hasHistory = (stack: Graph[], cur: Graph) => stack.some((g) => g !== cur);

/** A detached piece of a graph: nodes plus the links between them. */
export interface Fragment { nodes: GNode[]; links: GLink[]; meshes?: Record<string, MeshAsset> }

/** Selected nodes (minus singletons like Output) and only the links internal to them. */
export function extractFragment(g: Graph, ids: string[]): Fragment {
  const want = new Set(ids);
  const nodes = g.nodes.filter((n) => want.has(n.id) && !SINGLETON_TYPES.has(n.type));
  const keep = new Set(nodes.map((n) => n.id));
  const frag: Fragment = { nodes: clone(nodes), links: clone(g.links.filter((l) => keep.has(l.from) && keep.has(l.to))) };
  // imported meshes travel with the Colliders that use them (pasting into another effect / tab)
  const meshes: Record<string, MeshAsset> = {};
  for (const k of usedMeshes({ nodes })) if (g.meshes?.[k]) meshes[k] = g.meshes[k];
  if (Object.keys(meshes).length) frag.meshes = meshes;
  return frag;
}

/** Sanitize an untrusted fragment (e.g. from localStorage) through the same rules as graph import. */
function sanitizeFragment(f: unknown): Fragment {
  const g = normalizeGraph(f);
  const nodes = g.nodes.filter((n) => !SINGLETON_TYPES.has(n.type));
  const ids = new Set(nodes.map((n) => n.id));
  return { nodes, links: g.links.filter((l) => ids.has(l.from) && ids.has(l.to)), meshes: g.meshes };
}

/** Re-id a fragment, translate it and append it to the graph. */
function insertFragment(g: Graph, f: Fragment, dx: number, dy: number): { graph: Graph; selected: string[] } {
  const map = new Map<string, string>();
  const nodes = f.nodes.map((n) => {
    const id = uid();
    map.set(n.id, id);
    return { ...clone(n), id, x: n.x + dx, y: n.y + dy };
  });
  const links = f.links
    .filter((l) => map.has(l.from) && map.has(l.to))
    .map((l) => ({ ...l, id: uid(), from: map.get(l.from)!, to: map.get(l.to)! }));
  const graph: Graph = { ...g, nodes: [...g.nodes, ...nodes], links: [...g.links, ...links] };
  // mesh ids are content-unique, so an id already present holds the same mesh
  const add = Object.entries(f.meshes ?? {}).filter(([k]) => !g.meshes?.[k]);
  if (add.length) graph.meshes = { ...g.meshes, ...Object.fromEntries(add) };
  return { graph, selected: nodes.map((n) => n.id) };
}

/** In-memory clipboard (mirrored to localStorage so it survives reloads and works across tabs). */
let clipboard: Fragment | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => { if (e.key === LS_CLIP) clipboard = null; });
}

const uid = () => 'n' + Math.random().toString(36).slice(2, 8);

function upstreamReaches(g: Graph, start: string, target: string): boolean {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const c = stack.pop()!;
    if (c === target) return true;
    if (seen.has(c)) continue;
    seen.add(c);
    for (const l of g.links) if (l.to === c) stack.push(l.from);
  }
  return false;
}

interface Store {
  graph: Graph;
  selected: string[];
  /** older graphs, newest last */
  past: Graph[];
  /** undone graphs, newest-undone last */
  future: Graph[];
  playing: boolean;
  library: Record<string, Graph>;
  fitTick: number;
  restartTick: number;
  snapshot: () => void;
  undo: () => void;
  redo: () => void;
  loadGraph: (g: Graph) => void;
  rename: (name: string) => void;
  addNode: (type: string, x: number, y: number) => string;
  removeNodes: (ids: string[]) => void;
  duplicate: (ids: string[]) => void;
  /** Add a frame; with `around` node ids it's sized to enclose them. Returns the frame id. */
  addFrame: (opts: { x?: number; y?: number; around?: string[]; title?: string }) => string;
  updateFrame: (id: string, patch: Partial<Omit<GFrame, 'id'>>) => void;
  /** Move frames together with the given nodes (typically the nodes inside them). */
  moveFrames: (frameIds: string[], nodeIds: string[], dx: number, dy: number) => void;
  /** Copy selected nodes to the persistent clipboard; returns how many were copied. */
  copy: (ids: string[]) => number;
  /** Paste the clipboard; if `at` is given the fragment's top-left lands there. Returns pasted ids. */
  paste: (at?: { x: number; y: number }) => string[];
  moveNodes: (ids: string[], dx: number, dy: number) => void;
  setParam: (id: string, key: string, v: ParamValue) => void;
  /** Add an imported mesh to the graph and point a Collider at it (one undo step). */
  useMesh: (nodeId: string, asset: MeshAsset) => void;
  /** Replace a param's keyframes (null/empty removes the animation). No snapshot — call snapshot() first. */
  setAnim: (id: string, key: string, keys: Key[] | null) => void;
  /** Ask the viewport to jump to time t (re-simulates from 0). */
  seek: (t: number) => void;
  seekReq: { t: number; n: number } | null;
  /** curve shown in the timeline */
  animFocus: { id: string; key: string } | null;
  setAnimFocus: (f: { id: string; key: string } | null) => void;
  toggleCollapse: (id: string) => void;
  select: (ids: string[]) => void;
  connect: (from: string, to: string, port: string) => boolean;
  removeLink: (id: string) => void;
  setPlaying: (v: boolean) => void;
  restart: () => void;
  saveToLibrary: () => void;
  deleteFromLibrary: (name: string) => void;
  fit: () => void;
}

export const useStore = create<Store>((set, get) => ({
  graph: loadInitial(),
  selected: [],
  past: [],
  future: [],
  playing: true,
  library: loadLib(),
  fitTick: 1,
  restartTick: 0,

  snapshot: () => set((s) => ({ past: pushHistory(s.past, s.graph), future: [] })),
  undo: () => {
    const s = get();
    const [prev, rest] = popHistory(s.past, s.graph);
    if (!prev) { if (s.past.length) set({ past: [] }); return; }
    set({ graph: prev, selected: pruneSelection(prev, s.selected), past: rest, future: pushHistory(s.future, s.graph) });
  },
  redo: () => {
    const s = get();
    const [nx, rest] = popHistory(s.future, s.graph);
    if (!nx) { if (s.future.length) set({ future: [] }); return; }
    set({ graph: nx, selected: pruneSelection(nx, s.selected), future: rest, past: pushHistory(s.past, s.graph) });
  },
  loadGraph: (g) => set((s) => ({
    graph: normalizeGraph(g), selected: [], past: pushHistory(s.past, s.graph), future: [],
    fitTick: s.fitTick + 1, restartTick: s.restartTick + 1,
  })),
  rename: (name) => set((s) => ({ graph: { ...s.graph, name } })),
  addNode: (type, x, y) => {
    if (!DEFS[type]) return '';
    if (SINGLETON_TYPES.has(type) && get().graph.nodes.some((n) => n.type === type)) return '';
    const id = uid();
    get().snapshot();
    set((s) => ({
      graph: { ...s.graph, nodes: [...s.graph.nodes, { id, type, x, y, params: defaultParams(type) }] },
      selected: [id],
    }));
    return id;
  },
  removeNodes: (ids) => {
    const g = get().graph;
    const rm = new Set(ids.filter((id) => !SINGLETON_TYPES.has(g.nodes.find((n) => n.id === id)?.type ?? '')));
    if (!rm.size) return;
    get().snapshot();
    const frames = g.frames?.filter((f) => !rm.has(f.id));
    set((s) => ({
      graph: {
        ...s.graph,
        nodes: s.graph.nodes.filter((n) => !rm.has(n.id)),
        links: s.graph.links.filter((l) => !rm.has(l.from) && !rm.has(l.to)),
        ...(frames ? { frames } : {}),
      },
      selected: [],
    }));
  },
  duplicate: (ids) => {
    const frag = extractFragment(get().graph, ids);
    if (!frag.nodes.length) return;
    get().snapshot();
    set((s) => insertFragment(s.graph, frag, 30, 30));
  },
  addFrame: ({ x = 0, y = 0, around, title = 'Frame' }) => {
    const g = get().graph;
    const id = 'f' + uid().slice(1);
    let rect = { x, y, w: 360, h: 220 };
    const inside = around?.length ? g.nodes.filter((n) => around.includes(n.id)) : [];
    if (inside.length) {
      const pad = 24, head = 30;
      const x0 = Math.min(...inside.map((n) => n.x)), y0 = Math.min(...inside.map((n) => n.y));
      const x1 = Math.max(...inside.map((n) => n.x + NODE_W)), y1 = Math.max(...inside.map((n) => n.y + layoutNode(n).h));
      rect = { x: x0 - pad, y: y0 - pad - head, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 + head };
    }
    const used = new Set((g.frames ?? []).map((f) => f.color));
    const color = FRAME_COLORS.find((c) => !used.has(c)) ?? FRAME_COLORS[(g.frames?.length ?? 0) % FRAME_COLORS.length];
    const frame: GFrame = {
      id, title, text: '', color,
      x: rect.x, y: rect.y, w: Math.max(FRAME_MIN_W, rect.w), h: Math.max(FRAME_MIN_H, rect.h),
    };
    get().snapshot();
    set((s) => ({ graph: { ...s.graph, frames: [...(s.graph.frames ?? []), frame] }, selected: [id] }));
    return id;
  },
  updateFrame: (id, patch) =>
    set((s) => ({
      graph: {
        ...s.graph,
        frames: (s.graph.frames ?? []).map((f) => {
          if (f.id !== id) return f;
          const n = { ...f, ...patch };
          n.w = Math.max(FRAME_MIN_W, n.w); n.h = Math.max(FRAME_MIN_H, n.h);
          return n;
        }),
      },
    })),
  moveFrames: (frameIds, nodeIds, dx, dy) =>
    set((s) => ({
      graph: {
        ...s.graph,
        nodes: nodeIds.length ? s.graph.nodes.map((n) => (nodeIds.includes(n.id) ? { ...n, x: n.x + dx, y: n.y + dy } : n)) : s.graph.nodes,
        frames: (s.graph.frames ?? []).map((f) => (frameIds.includes(f.id) ? { ...f, x: f.x + dx, y: f.y + dy } : f)),
      },
    })),
  copy: (ids) => {
    const frag = extractFragment(get().graph, ids);
    if (!frag.nodes.length) return 0;
    clipboard = frag;
    persist(LS_CLIP, frag);
    return frag.nodes.length;
  },
  paste: (at) => {
    let frag = clipboard;
    if (!frag) {
      try {
        const raw = localStorage.getItem(LS_CLIP);
        if (raw) frag = clipboard = sanitizeFragment(JSON.parse(raw));
      } catch { /* ignore */ }
    }
    if (!frag || !frag.nodes.length) return [];
    let dx = 30, dy = 30;
    if (at) {
      const x0 = Math.min(...frag.nodes.map((n) => n.x)), y0 = Math.min(...frag.nodes.map((n) => n.y));
      dx = at.x - x0; dy = at.y - y0;
    }
    get().snapshot();
    const r = insertFragment(get().graph, frag, dx, dy);
    set(r);
    return r.selected;
  },
  moveNodes: (ids, dx, dy) =>
    set((s) => ({
      graph: { ...s.graph, nodes: s.graph.nodes.map((n) => (ids.includes(n.id) ? { ...n, x: n.x + dx, y: n.y + dy } : n)) },
    })),
  setParam: (id, key, v) =>
    set((s) => ({
      graph: { ...s.graph, nodes: s.graph.nodes.map((n) => (n.id === id ? { ...n, params: { ...n.params, [key]: v } } : n)) },
    })),
  useMesh: (nodeId, asset) => {
    const id = meshId(asset);
    get().snapshot();
    set((s) => ({
      graph: {
        ...s.graph,
        meshes: s.graph.meshes?.[id] ? s.graph.meshes : { ...s.graph.meshes, [id]: asset },
        nodes: s.graph.nodes.map((n) => (n.id === nodeId ? { ...n, params: { ...n.params, shape: 'Mesh', mesh: id } } : n)),
      },
    }));
  },
  setAnim: (id, key, keys) =>
    set((s) => ({
      graph: {
        ...s.graph,
        nodes: s.graph.nodes.map((n) => {
          if (n.id !== id) return n;
          const anim = { ...(n.anim ?? {}) };
          if (keys && keys.length) anim[key] = keys; else delete anim[key];
          const nn: GNode = { ...n, anim };
          if (!Object.keys(anim).length) delete nn.anim;
          return nn;
        }),
      },
    })),
  seekReq: null,
  animFocus: null,
  setAnimFocus: (f) => set({ animFocus: f }),
  seek: (t) => set((s) => ({ seekReq: { t: Math.max(0, t), n: (s.seekReq?.n ?? 0) + 1 } })),
  toggleCollapse: (id) =>
    set((s) => ({ graph: { ...s.graph, nodes: s.graph.nodes.map((n) => (n.id === id ? { ...n, collapsed: !n.collapsed } : n)) } })),
  select: (ids) => set({ selected: ids }),
  connect: (from, to, port) => {
    const g = get().graph;
    if (from === to) return false;
    if (upstreamReaches(g, from, to)) return false;
    const toNode = g.nodes.find((n) => n.id === to);
    if (!toNode) return false;
    const multi = DEFS[toNode.type]?.in?.multi && port === 'in';
    if (g.links.some((l) => l.from === from && l.to === to && l.port === port)) return false;
    get().snapshot();
    set((s) => ({
      graph: {
        ...s.graph,
        links: [
          ...s.graph.links.filter((l) => multi || !(l.to === to && l.port === port)),
          { id: uid(), from, to, port },
        ],
      },
    }));
    return true;
  },
  removeLink: (id) => {
    get().snapshot();
    set((s) => ({ graph: { ...s.graph, links: s.graph.links.filter((l) => l.id !== id) } }));
  },
  setPlaying: (v) => set({ playing: v }),
  restart: () => set((s) => ({ restartTick: s.restartTick + 1 })),
  saveToLibrary: () => {
    const s = get();
    const lib = { ...s.library, [s.graph.name.trim() || 'Untitled']: clone(s.graph) };
    if (!persist(LS_LIB, lib)) { alert('Could not save: browser storage is full or unavailable'); return; }
    set({ library: lib });
  },
  deleteFromLibrary: (name) => {
    const lib = { ...get().library };
    delete lib[name];
    persist(LS_LIB, lib);
    set({ library: lib });
  },
  fit: () => set((s) => ({ fitTick: s.fitTick + 1 })),
}));

let timer: ReturnType<typeof setTimeout> | undefined;
useStore.subscribe((s, p) => {
  if (s.graph === p.graph) return;
  clearTimeout(timer);
  timer = setTimeout(() => {
    persist(LS_GRAPH, s.graph);
  }, 400);
});
