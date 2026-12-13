import { beforeEach, describe, expect, it, vi } from 'vitest';

// minimal in-memory localStorage (installed before the store module loads)
vi.hoisted(() => {
  const m = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
  };
});
import { PRESETS, clone } from '../engine/presets';
import { HISTORY_LIMIT, extractFragment, hasHistory, useStore } from '../store';
import type { Graph } from '../engine/types';
import { W, layoutNode, nodesInFrames } from '../ui/layout';

const S = () => useStore.getState();
const outputs = () => S().graph.nodes.filter((n) => n.type === 'output');

describe('store', () => {
  beforeEach(() => {
    S().loadGraph(clone(PRESETS.Campfire));
  });

  it('never allows a second Output node', () => {
    expect(S().addNode('output', 0, 0)).toBe('');
    S().duplicate(outputs().map((n) => n.id));
    expect(outputs()).toHaveLength(1);
  });

  it('never deletes the Output node', () => {
    S().removeNodes(S().graph.nodes.map((n) => n.id));
    expect(S().graph.nodes.map((n) => n.type)).toEqual(['output']);
    expect(S().graph.links).toHaveLength(0);
  });

  it('rejects cycles and duplicate links', () => {
    const a = S().addNode('value', 0, 0);
    const m = S().addNode('math', 0, 0);
    expect(S().connect(a, m, 'a')).toBe(true);
    expect(S().connect(a, m, 'a')).toBe(false);
    const b = S().addNode('math', 0, 0);
    expect(S().connect(m, b, 'a')).toBe(true);
    expect(S().connect(b, m, 'b')).toBe(false); // would create a cycle
  });

  it('undo / redo restore the graph and prune the selection', () => {
    const before = S().graph.nodes.length;
    const id = S().addNode('drag', 0, 0);
    expect(S().selected).toEqual([id]);
    S().undo();
    expect(S().graph.nodes.length).toBe(before);
    expect(S().selected).toEqual([]);
    S().redo();
    expect(S().graph.nodes.some((n) => n.id === id)).toBe(true);
  });

  it('copy / paste keeps internal links, drops Output, re-ids and places at the cursor', () => {
    const all = S().graph.nodes.map((n) => n.id);
    const nodeCount = S().graph.nodes.length, linkCount = S().graph.links.length;
    const internal = extractFragment(S().graph, all).links.length;
    expect(S().copy(all)).toBe(nodeCount - 1); // Output is not copied
    const pasted = S().paste({ x: 1000, y: 2000 });
    expect(pasted).toHaveLength(nodeCount - 1);
    expect(S().selected).toEqual(pasted);
    expect(outputs()).toHaveLength(1);
    expect(S().graph.nodes).toHaveLength(nodeCount * 2 - 1);
    expect(S().graph.links).toHaveLength(linkCount + internal);
    const ids = S().graph.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    const p = S().graph.nodes.filter((n) => pasted.includes(n.id));
    expect(Math.min(...p.map((n) => n.x))).toBe(1000);
    expect(Math.min(...p.map((n) => n.y))).toBe(2000);
    S().undo();
    expect(S().graph.nodes).toHaveLength(nodeCount);
  });

  it('clipboard is persisted to localStorage', () => {
    S().copy(S().graph.nodes.map((n) => n.id));
    const saved = JSON.parse(localStorage.getItem('fxlab.clipboard.v1')!);
    expect(saved.nodes.length).toBe(S().graph.nodes.length - 1);
  });

  it('copying only the Output node is a no-op', () => {
    expect(S().copy(outputs().map((n) => n.id))).toBe(0);
  });

  it('caches layouts by node identity', () => {
    const n = S().graph.nodes[0];
    expect(layoutNode(n)).toBe(layoutNode(n));
    S().moveNodes([n.id], 5, 5);
    const moved = S().graph.nodes.find((x) => x.id === n.id)!;
    expect(moved).not.toBe(n);
    expect(layoutNode(moved).h).toBe(layoutNode(n).h);
  });

  it('no action mutates a graph in place (required for reference-based undo)', () => {
    const deepFreeze = <T,>(o: T): T => {
      if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); }
      return o;
    };
    deepFreeze(S().graph);
    const e = S().graph.nodes.find((n) => n.type === 'emitter')!;
    const r = S().graph.nodes.find((n) => n.type === 'render')!;
    expect(() => {
      S().setParam(e.id, 'rate', 5);
      S().setAnim(e.id, 'rate', [{ t: 0, v: 1 }, { t: 1, v: 2 }]);
      deepFreeze(S().graph);
      S().setAnim(e.id, 'speed', [{ t: 0, v: 1 }]);
      S().setAnim(e.id, 'rate', null);
      S().setParam(r.id, 'ramp', [{ p: 0, c: '#000000' }, { p: 1, c: '#ffffff' }]);
      S().moveNodes([e.id], 10, 10);
      S().toggleCollapse(e.id);
      S().rename('frozen');
      const v = S().addNode('value', 0, 0);
      S().connect(v, r.id, 'opacity');
      S().duplicate([e.id, r.id]);
      S().copy([e.id]); S().paste();
      S().removeLink(S().graph.links[0].id);
      S().removeNodes([v]);
      S().undo(); S().undo(); S().redo();
    }).not.toThrow();
  });

  it('history shares unchanged nodes and skips no-op snapshots', () => {
    const g0 = S().graph;
    S().snapshot(); S().snapshot(); // e.g. clicks that changed nothing
    expect(S().past.filter((g) => g === g0)).toHaveLength(1);
    const e = g0.nodes.find((n) => n.type === 'emitter')!;
    S().snapshot();
    S().setParam(e.id, 'rate', 7);
    const g1 = S().graph;
    expect(g1).not.toBe(g0);
    const untouched = g0.nodes.find((n) => n.id !== e.id)!;
    expect(g1.nodes.find((n) => n.id === untouched.id)).toBe(untouched); // structural sharing
    S().undo();
    expect(S().graph).toBe(g0);
    expect(hasHistory(S().future, S().graph)).toBe(true);
    S().redo();
    expect(S().graph).toBe(g1);
  });

  it('undo after a no-op snapshot still reverts the last real change', () => {
    const e = S().graph.nodes.find((n) => n.type === 'emitter')!;
    S().snapshot();
    S().setParam(e.id, 'rate', 11);
    S().snapshot(); // click on a header without dragging
    S().undo();
    expect(S().graph.nodes.find((n) => n.id === e.id)!.params.rate).not.toBe(11);
  });

  it('caps history length', () => {
    const e = S().graph.nodes.find((n) => n.type === 'emitter')!;
    for (let i = 0; i < HISTORY_LIMIT + 50; i++) { S().snapshot(); S().setParam(e.id, 'rate', i); }
    expect(S().past.length).toBeLessThanOrEqual(HISTORY_LIMIT);
    let undos = 0;
    let prev: Graph | null = null;
    while (prev !== S().graph) { prev = S().graph; S().undo(); undos++; }
    expect(undos - 1).toBe(S().future.length);
  });

  it('frames: wrap selected nodes, move with their contents, survive undo, delete cleanly', () => {
    const ids = S().graph.nodes.filter((n) => n.type === 'emitter').slice(0, 2).map((n) => n.id);
    const fid = S().addFrame({ around: ids, title: 'Fire' });
    const f = S().graph.frames!.find((x) => x.id === fid)!;
    for (const id of ids) {
      const n = S().graph.nodes.find((x) => x.id === id)!;
      expect(n.x).toBeGreaterThanOrEqual(f.x);
      expect(n.x + W).toBeLessThanOrEqual(f.x + f.w);
      expect(n.y + layoutNode(n).h).toBeLessThanOrEqual(f.y + f.h);
    }
    const inside = nodesInFrames(S().graph, [fid]);
    expect(inside).toEqual(expect.arrayContaining(ids));
    const before = new Map(S().graph.nodes.map((n) => [n.id, n.x]));
    S().snapshot();
    S().moveFrames([fid], inside, 100, 0);
    for (const n of S().graph.nodes) expect(n.x).toBe(before.get(n.id)! + (inside.includes(n.id) ? 100 : 0));
    S().undo();
    expect(S().graph.frames!.find((x) => x.id === fid)!.x).toBe(f.x);
    S().removeNodes([fid]);
    expect(S().graph.frames ?? []).toHaveLength(0);
    expect(S().graph.nodes.length).toBe(before.size); // nodes inside stay
  });

  it('frames: updateFrame enforces a minimum size', () => {
    const fid = S().addFrame({ x: 0, y: 0 });
    S().updateFrame(fid, { w: 1, h: 1, text: 'note' });
    const f = S().graph.frames!.find((x) => x.id === fid)!;
    expect(f.w).toBeGreaterThanOrEqual(120);
    expect(f.h).toBeGreaterThanOrEqual(60);
    expect(f.text).toBe('note');
  });
});
