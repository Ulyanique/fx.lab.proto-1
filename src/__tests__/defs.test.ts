import { describe, expect, it } from 'vitest';
import { DEFS, assertGraphLike, defaultParams, normalizeGraph } from '../engine/defs';
import { PRESETS } from '../engine/presets';

describe('normalizeGraph', () => {
  it('keeps every built-in preset intact', () => {
    for (const [name, g] of Object.entries(PRESETS)) {
      const n = normalizeGraph(g);
      expect(n.nodes.length, name).toBe(g.nodes.length);
      expect(n.links.length, name).toBe(g.links.length);
      for (const node of g.nodes) {
        const out = n.nodes.find((x) => x.id === node.id)!;
        expect(out.params, `${name}/${node.id}`).toEqual(node.params);
      }
    }
  });

  it('adds an Output node when missing', () => {
    const g = normalizeGraph({ nodes: [{ id: 'e', type: 'emitter' }], links: [] });
    expect(g.nodes.filter((n) => n.type === 'output')).toHaveLength(1);
  });

  it('keeps only the first Output node', () => {
    const g = normalizeGraph({ nodes: [{ id: 'a', type: 'output' }, { id: 'b', type: 'output' }] });
    expect(g.nodes.map((n) => n.id)).toEqual(['a']);
  });

  it('drops unknown node types and duplicate ids', () => {
    const g = normalizeGraph({
      nodes: [{ id: 'x', type: 'nope' }, { id: 'e', type: 'emitter' }, { id: 'e', type: 'drag' }, { id: 'o', type: 'output' }],
    });
    expect(g.nodes.map((n) => [n.id, n.type])).toEqual([['e', 'emitter'], ['o', 'output']]);
  });

  it('coerces wrong-typed and out-of-range params', () => {
    const g = normalizeGraph({
      nodes: [
        { id: 'e', type: 'emitter', params: { rate: 'abc', speed: 1e9, shape: 'Pyramid', seed: '7' } },
        { id: 'r', type: 'render', params: { ramp: 'not-an-array', type: 'Fire' } },
        { id: 'g', type: 'ground', params: { kill: 'yes' } },
        { id: 'l', type: 'light', params: { color: 'red' } },
      ],
    });
    const p = (id: string) => g.nodes.find((n) => n.id === id)!.params;
    expect(p('e').rate).toBe(defaultParams('emitter').rate);
    expect(p('e').speed).toBe(DEFS.emitter.params.find((x) => x.key === 'speed')!.max);
    expect(p('e').shape).toBe('Sphere');
    expect(p('e').seed).toBe(7);
    expect(p('r').ramp).toEqual(defaultParams('render').ramp);
    expect(p('r').type).toBe('Fire');
    expect(p('g').kill).toBe(false);
    expect(p('l').color).toBe(defaultParams('light').color);
  });

  it('drops invalid links and overfilled single inputs', () => {
    const g = normalizeGraph({
      nodes: [
        { id: 'e1', type: 'emitter' }, { id: 'e2', type: 'emitter' }, { id: 'r', type: 'render' },
        { id: 'v', type: 'value' }, { id: 'o', type: 'output' },
      ],
      links: [
        { id: 'a', from: 'e1', to: 'r', port: 'in' },
        { id: 'b', from: 'e2', to: 'r', port: 'in' }, // single input already used
        { id: 'c', from: 'r', to: 'o', port: 'in' },
        { id: 'd', from: 'e1', to: 'o', port: 'in' }, // particles -> layer: type mismatch
        { id: 'e', from: 'v', to: 'r', port: 'intensity' },
        { id: 'f', from: 'v', to: 'r', port: 'type' }, // select param has no socket
        { id: 'g', from: 'e1', to: 'r', port: 'opacity' }, // particles into float socket
        { id: 'h', from: 'ghost', to: 'r', port: 'in' },
      ],
    });
    expect(g.links.map((l) => l.id)).toEqual(['a', 'c', 'e']);
  });

  it('allows multiple layers into the Output', () => {
    const g = normalizeGraph({
      nodes: [{ id: 'r1', type: 'render' }, { id: 'r2', type: 'render' }, { id: 'o', type: 'output' }],
      links: [{ from: 'r1', to: 'o' }, { from: 'r2', to: 'o' }, { from: 'r2', to: 'o' }],
    });
    expect(g.links).toHaveLength(2);
    expect(new Set(g.links.map((l) => l.id)).size).toBe(2);
  });
});

describe('normalizeGraph frames', () => {
  it('sanitizes frames and drops the key when there are none', () => {
    expect(normalizeGraph({ nodes: [] }).frames).toBeUndefined();
    const g = normalizeGraph({
      nodes: [{ id: 'a', type: 'value' }],
      frames: [
        { id: 'f1', x: '10', y: 5, w: 5, h: 'x', title: 42, text: 'hi', color: 'red' },
        { id: 'f1', x: 0, y: 0, w: 300, h: 200, title: 'Dup id', color: '#AABBCC' },
        { id: 'a', title: 'Clashes with node id' },
        null,
      ],
    });
    expect(g.frames).toHaveLength(3);
    const [f1, f2, f3] = g.frames!;
    expect(f1).toMatchObject({ id: 'f1', x: 10, y: 5, w: 120, h: 200, title: 'Frame', text: 'hi' });
    expect(f1.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(f2.id).not.toBe('f1');
    expect(f2.color).toBe('#aabbcc');
    expect(f3.id).not.toBe('a');
  });
});

describe('assertGraphLike', () => {
  it('rejects non-graphs', () => {
    expect(() => assertGraphLike(null)).toThrow();
    expect(() => assertGraphLike({})).toThrow();
    expect(() => assertGraphLike([1, 2])).toThrow();
    expect(() => assertGraphLike({ nodes: [] })).not.toThrow();
  });
});
