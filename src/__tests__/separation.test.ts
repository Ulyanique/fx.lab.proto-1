import { describe, expect, it } from 'vitest';
import { defaultParams, normalizeGraph } from '../engine/defs';
import { sampleGrid, separate, splatGrid, type Separation } from '../engine/sepgrid';
import { SimCore, STRIDE, OFF_POS } from '../engine/simcore';
import type { Graph } from '../engine/types';

// domain [-2, 2]³, 16 cells of 0.25
const S = (o: Partial<Separation> = {}): Separation => ({ ox: -2, oy: -2, oz: -2, h: 0.25, res: 16, strength: 10, rho0: 1, visc: 0, ...o });
const grid = (s: Separation) => new Float32Array(s.res ** 3 * 4);
const sum = (g: Float32Array, k: number) => { let a = 0; for (let i = k; i < g.length; i += 4) a += g[i]; return a; };

describe('separation grid', () => {
  it('splat conserves particle count and momentum inside the domain; outside particles are ignored', () => {
    const s = S(), g = grid(s);
    const pos = new Float32Array([0.1, 0.33, -0.7, 1.2, -1.1, 0.05, -0.4, 0.9, 1.6, 9, 9, 9]);
    const vel = new Float32Array([1, 0, 0, 0, 2, 0, 0, 0, -3, 5, 5, 5]);
    splatGrid(g, s, pos, vel, 4);
    expect(sum(g, 3)).toBeCloseTo(3, 5);
    expect(sum(g, 0)).toBeCloseTo(1, 5);
    expect(sum(g, 1)).toBeCloseTo(2, 5);
    expect(sum(g, 2)).toBeCloseTo(-3, 5);
    splatGrid(g, s, pos, vel, 4, 0.25); // GPU Density × weighting
    expect(sum(g, 3)).toBeCloseTo(0.75, 5);
  });

  it('a lone particle never pushes itself (same tent kernel for splat and sample)', () => {
    const s = S({ rho0: 0.05, strength: 100 }), g = grid(s);
    for (const p of [[0.1, 0.2, 0.3], [0.37, -0.81, 1.13], [-1.3, 0.6, 0.02]]) {
      const pos = new Float32Array(p), vel = new Float32Array(3);
      splatGrid(g, s, pos, vel, 1);
      separate(g, s, pos, vel, 0, 1 / 30);
      for (const v of vel) expect(Math.abs(v)).toBeLessThan(1e-4);
    }
  });

  it('two close particles are pushed apart, equal and opposite', () => {
    const s = S({ rho0: 0.3 }), g = grid(s);
    const pos = new Float32Array([-0.06, 0.1, 0.1, 0.06, 0.1, 0.1]), vel = new Float32Array(6);
    splatGrid(g, s, pos, vel, 2);
    separate(g, s, pos, vel, 0, 1 / 30);
    separate(g, s, pos, vel, 1, 1 / 30);
    expect(vel[0]).toBeLessThan(-0.01);
    expect(vel[3]).toBeGreaterThan(0.01);
    expect(vel[0] + vel[3]).toBeCloseTo(0, 4);
  });

  it('below the target density there is no push', () => {
    const s = S({ rho0: 5 }), g = grid(s);
    const pos = new Float32Array([-0.06, 0.1, 0.1, 0.06, 0.1, 0.1]), vel = new Float32Array(6);
    splatGrid(g, s, pos, vel, 2);
    separate(g, s, pos, vel, 0, 1 / 30);
    expect(Array.from(vel)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('viscosity pulls velocities toward the local mean', () => {
    const s = S({ strength: 0, visc: 1000 }), g = grid(s);
    const pos = new Float32Array([0.1, 0.1, 0.1, 0.12, 0.1, 0.1]), vel = new Float32Array([2, 0, 0, 0, 0, 0]);
    splatGrid(g, s, pos, vel, 2);
    const mean = sampleGrid(g, s, 0.1, 0.1, 0.1);
    expect(mean[0] / mean[3]).toBeCloseTo(1, 1);
    separate(g, s, pos, vel, 0, 1 / 30);
    separate(g, s, pos, vel, 1, 1 / 30);
    expect(vel[0]).toBeCloseTo(1, 1);
    expect(vel[3]).toBeCloseTo(1, 1);
  });
});

describe('Separation in the solver', () => {
  const chainGraph = (extra: { id: string; type: string; params: Record<string, unknown> }[], emitter: Record<string, unknown> = {}) => {
    const nodes = [
      { id: 'e', type: 'emitter', x: 0, y: 0, params: { ...defaultParams('emitter'), rate: 0, burst: 400, shape: 'Sphere', size: 0.15, surface: 0, py: 1, speed: 0, speedVar: 0, life: 10, lifeVar: 0, psize: 0.05, psizeVar: 0, max: 1000, ...emitter } },
      ...extra.map((n) => ({ ...n, x: 0, y: 0, params: { ...defaultParams(n.type), ...n.params } })),
      { id: 'r', type: 'render', x: 0, y: 0, params: defaultParams('render') },
      { id: 'o', type: 'output', x: 0, y: 0, params: defaultParams('output') },
    ];
    const ids = nodes.filter((n) => n.type !== 'output').map((n) => n.id);
    const links = ids.map((id, i) => ({ id: 'l' + i, from: id, to: ids[i + 1] ?? 'o', port: 'in' }));
    return normalizeGraph({ nodes, links });
  };
  const posAt = (g: Graph, secs: number) => {
    const core = new SimCore();
    core.setGraph(g);
    for (let t = 0; t < secs - 1e-9; t += 1 / 30) core.advance(1 / 30);
    const L = core.pack({ cam: [0, 2, 8], fwd: [0, 0, -1] })[0];
    return Array.from({ length: L.n }, (_, i) => [0, 1, 2].map((k) => L.buf[i * STRIDE + OFF_POS + k]));
  };
  const sep = (p: Record<string, unknown> = {}) => ({ id: 's', type: 'separate', params: { py: 1, size: 3, res: '32', strength: 12, density: 1, ...p } });
  const rms = (ps: number[][]) => Math.sqrt(ps.reduce((a, [x, y, z]) => a + x * x + (y - 1) ** 2 + z * z, 0) / ps.length);

  it('a dense clump spreads out; without Separation it stays put; deterministic', () => {
    const still = posAt(chainGraph([]), 1);
    const spread = posAt(chainGraph([sep(), { id: 'd', type: 'drag', params: { amount: 2 } }]), 1);
    expect(spread.length).toBe(400);
    expect(rms(spread)).toBeGreaterThan(rms(still) * 2);
    const again = posAt(chainGraph([sep(), { id: 'd', type: 'drag', params: { amount: 2 } }]), 1);
    expect(again).toEqual(spread);
  });

  it('in a narrow container the particles stack into a column instead of collapsing into one layer', () => {
    const fall = [{ id: 'f', type: 'force', params: { fy: -9.8 } }];
    const box = { id: 'c', type: 'collider', params: { shape: 'Box', mode: 'Inside', px: 0, py: 1, pz: 0, sx: 0.5, sy: 2, sz: 0.5, bounce: 0, friction: 0.5 } };
    const floor = (ps: number[][]) => Math.min(...ps.map((p) => p[1]));
    const top = (ps: number[][]) => Math.max(...ps.map((p) => p[1]));
    const flat = posAt(chainGraph([...fall, box]), 3);
    expect(top(flat) - floor(flat)).toBeLessThan(1e-3);
    const col = posAt(chainGraph([...fall, sep({ density: 2, strength: 60 }), { id: 'd', type: 'drag', params: { amount: 3 } }, box]), 3);
    expect(col.length).toBe(400);
    expect(top(col) - floor(col)).toBeGreaterThan(0.3);
  });

  it('only the first Separation node acts', () => {
    const a = posAt(chainGraph([sep(), { id: 'd', type: 'drag', params: { amount: 2 } }]), 0.5);
    const b = posAt(chainGraph([sep(), { id: 'd', type: 'drag', params: { amount: 2 } }, { id: 's2', type: 'separate', params: { strength: 100, py: 1 } }]), 0.5);
    expect(b).toEqual(a);
  });
});
