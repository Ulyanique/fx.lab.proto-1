import { describe, expect, it } from 'vitest';
import { defaultParams, normalizeGraph } from '../engine/defs';
import { Evaluator } from '../engine/evaluator';
import { GpuEmitter } from '../engine/gpuemit';
import { ParticleRng, hash32, seedKey } from '../engine/noise';
import { ParticleSystem } from '../engine/sim';
import type { Graph } from '../engine/types';

describe('per-particle RNG (shared with the GPU solver)', () => {
  it('hash32 matches the GLSL lowbias32 on known values', () => {
    // reference values computed with uint32 arithmetic (same steps as hash() in gpusim.ts)
    const ref = (x: number) => {
      let v = BigInt(x);
      const M = 0xffffffffn;
      v ^= v >> 16n; v = (v * 0x7feb352dn) & M;
      v ^= v >> 15n; v = (v * 0x846ca68bn) & M;
      v ^= v >> 16n;
      return Number(v);
    };
    for (const x of [0, 1, 2, 0x9e3779b9, 0xffffffff, 123456789, 2 ** 31]) expect(hash32(x)).toBe(ref(x));
  });

  it('streams depend only on (seed, serial), look uniform, and differ between particles', () => {
    const a = new ParticleRng(), b = new ParticleRng();
    a.start(seedKey(1), 42); b.start(seedKey(1), 42);
    const xs = Array.from({ length: 8 }, a.next);
    expect(Array.from({ length: 8 }, b.next)).toEqual(xs);
    b.start(seedKey(1), 43);
    expect(b.next()).not.toBe(xs[0]);
    b.start(seedKey(2), 42);
    expect(b.next()).not.toBe(xs[0]);
    let sum = 0;
    for (let i = 0; i < 20000; i++) { a.start(seedKey(7), i); const v = a.next(); expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThan(1); sum += v; }
    expect(sum / 20000).toBeCloseTo(0.5, 1);
  });

  const emitterGraph = (p: Record<string, unknown>): Graph => normalizeGraph({
    version: 1, name: 't', links: [],
    nodes: [{ id: 'e', type: 'emitter', x: 0, y: 0, params: { ...defaultParams('emitter'), psizeVar: 1, lifeVar: 0.5, life: 30, max: 5000, ...p } }],
  } as unknown as Graph);

  const spawned = (g: Graph, dt: number, steps: number) => {
    const ev = new Evaluator();
    ev.setGraph(g);
    ev.frame(0);
    const sys = new ParticleSystem(5000, 3);
    for (let k = 0; k < steps; k++) sys.step(dt, [{ id: 'e', type: 'emitter' }], ev);
    return { n: sys.n, size: [...sys.size0.subarray(0, sys.n)], life: [...sys.life.subarray(0, sys.n)] };
  };

  it('particle #k gets the same attributes however emission is split into steps', () => {
    const burst = emitterGraph({ rate: 0, burst: 50 });
    expect(spawned(burst, 1 / 60, 3)).toEqual(spawned(burst, 1 / 20, 1));
    const cont = emitterGraph({ rate: 600 });
    const a = spawned(cont, 1 / 60, 10), b = spawned(cont, 1 / 30, 5);
    const m = Math.min(a.n, b.n); // the rate accumulator may round one particle differently
    expect(m).toBeGreaterThanOrEqual(99);
    expect(a.size.slice(0, m)).toEqual(b.size.slice(0, m)); // same serials in the same order (no deaths yet)
    expect(a.life.slice(0, m)).toEqual(b.life.slice(0, m));
  });

  it('GpuEmitter hands out consecutive serials and marks the rate part of each range', () => {
    const e = new GpuEmitter(1000);
    const p = { rate: 100, burst: 7, delay: 0, duration: 0, life: 1 };
    const r1 = e.step(0.1, p);
    expect(r1).toMatchObject({ start: 0, count: 17, serial: 0, rate: 10 });
    const r2 = e.step(0.1, p);
    expect(r2).toMatchObject({ start: 17, count: 10, serial: 17, rate: 10 });
    e.reset();
    expect(e.step(0.1, p).serial).toBe(0);
  });
});
