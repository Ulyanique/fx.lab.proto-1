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
    if (s) return JSON.parse(s);
  } catch { /* ignore */ }
  return {};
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
    const prev = s.past[s.past.length - 1];
    set({ graph: JSON.parse(prev), past: s.past.slice(0, -1), future: [...s.future, JSON.stringify(s.graph)] });
  },
  redo: () => {
    const s = get();
    if (!s.future.length) return;
    const nx = s.future[s.future.length - 1];
    set({ graph: JSON.parse(nx), future: s.future.slice(0, -1), past: [...s.past, JSON.stringify(s.graph)] });
  },
  loadGraph: (g) => set((s) => ({
    graph: normalizeGraph(g), selected: [], past: [...s.past.slice(-60), JSON.stringify(s.graph)], future: [],
    fitTick: s.fitTick + 1, restartTick: s.restartTick + 1,
  })),
  rename: (name) => set((s) => ({ graph: { ...s.graph, name } })),
  addNode: (type, x, y) => {
    const id = uid();
    get().snapshot();
    set((s) => ({
      graph: { ...s.graph, nodes: [...s.graph.nodes, { id, type, x, y, params: defaultParams(type) }] },
      selected: [id],
    }));
    return id;
  },
  removeNodes: (ids) => {
    if (!ids.length) return;
    get().snapshot();
    const rm = new Set(ids);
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
    if (!ids.length) return;
    get().snapshot();
    set((s) => {
      const map = new Map<string, string>();
      const copies: GNode[] = [];
      for (const n of s.graph.nodes) {
        if (!ids.includes(n.id)) continue;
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
    const lib = { ...s.library, [s.graph.name || 'Untitled']: clone(s.graph) };
    localStorage.setItem(LS_LIB, JSON.stringify(lib));
    set({ library: lib });
  },
  deleteFromLibrary: (name) => {
    const lib = { ...get().library };
    delete lib[name];
    localStorage.setItem(LS_LIB, JSON.stringify(lib));
    set({ library: lib });
  },
  fit: () => set((s) => ({ fitTick: s.fitTick + 1 })),
}));

let timer: number | undefined;
useStore.subscribe((s, p) => {
  if (s.graph === p.graph) return;
  window.clearTimeout(timer);
  timer = window.setTimeout(() => {
    try { localStorage.setItem(LS_GRAPH, JSON.stringify(s.graph)); } catch { /* ignore */ }
  }, 400);
});
