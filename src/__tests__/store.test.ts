import { beforeEach, describe, expect, it } from 'vitest';
import { PRESETS, clone } from '../engine/presets';
import { useStore } from '../store';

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
});
