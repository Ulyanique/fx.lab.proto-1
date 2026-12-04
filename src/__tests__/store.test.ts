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
import { extractFragment, useStore } from '../store';
import { layoutNode } from '../ui/layout';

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
});
