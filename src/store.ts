import { create } from 'zustand';
import { DEFS, defaultParams, normalizeGraph } from './engine/defs';
import { PRESETS, clone } from './engine/presets';
import type { GNode, Graph, ParamValue } from './engine/types';

const LS_GRAPH = 'fxlab.graph.v1';
const LS_LIB = 'fxlab.library.v1';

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
  const ids = new Set(g.nodes.map((n) => n.id));
  return sel.filter((id) => ids.has(id));
};

const SINGLETON_TYPES = new Set(['output']);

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
  past: string[];
  future: string[];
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
  moveNodes: (ids: string[], dx: number, dy: number) => void;
  setParam: (id: string, key: string, v: ParamValue) => void;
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

  snapshot: () => set((s) => ({ past: [...s.past.slice(-60), JSON.stringify(s.graph)], future: [] })),
  undo: () => {
    const s = get();
    if (!s.past.length) return;
    const prev: Graph = JSON.parse(s.past[s.past.length - 1]);
    set({ graph: prev, selected: pruneSelection(prev, s.selected), past: s.past.slice(0, -1), future: [...s.future, JSON.stringify(s.graph)] });
  },
  redo: () => {
    const s = get();
    if (!s.future.length) return;
    const nx: Graph = JSON.parse(s.future[s.future.length - 1]);
    set({ graph: nx, selected: pruneSelection(nx, s.selected), future: s.future.slice(0, -1), past: [...s.past.slice(-60), JSON.stringify(s.graph)] });
  },
  loadGraph: (g) => set((s) => ({
    graph: normalizeGraph(g), selected: [], past: [...s.past.slice(-60), JSON.stringify(s.graph)], future: [],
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
    set((s) => ({
      graph: {
        ...s.graph,
        nodes: s.graph.nodes.filter((n) => !rm.has(n.id)),
        links: s.graph.links.filter((l) => !rm.has(l.from) && !rm.has(l.to)),
      },
      selected: [],
    }));
  },
  duplicate: (ids) => {
    const g = get().graph;
    if (!g.nodes.some((n) => ids.includes(n.id) && !SINGLETON_TYPES.has(n.type))) return;
    get().snapshot();
    set((s) => {
      const map = new Map<string, string>();
      const copies: GNode[] = [];
      for (const n of s.graph.nodes) {
        if (!ids.includes(n.id) || SINGLETON_TYPES.has(n.type)) continue;
        const id = uid();
        map.set(n.id, id);
        copies.push({ ...clone(n), id, x: n.x + 30, y: n.y + 30 });
      }
      const links = s.graph.links
        .filter((l) => map.has(l.from) && map.has(l.to))
        .map((l) => ({ ...l, id: uid(), from: map.get(l.from)!, to: map.get(l.to)! }));
      return {
        graph: { ...s.graph, nodes: [...s.graph.nodes, ...copies], links: [...s.graph.links, ...links] },
        selected: copies.map((c) => c.id),
      };
    });
  },
  moveNodes: (ids, dx, dy) =>
    set((s) => ({
      graph: { ...s.graph, nodes: s.graph.nodes.map((n) => (ids.includes(n.id) ? { ...n, x: n.x + dx, y: n.y + dy } : n)) },
    })),
  setParam: (id, key, v) =>
    set((s) => ({
      graph: { ...s.graph, nodes: s.graph.nodes.map((n) => (n.id === id ? { ...n, params: { ...n.params, [key]: v } } : n)) },
    })),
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
