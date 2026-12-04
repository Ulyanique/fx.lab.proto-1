import { describe, expect, it } from 'vitest';
import { normalizeGraph } from '../engine/defs';
import { Evaluator } from '../engine/evaluator';
import { PRESETS, clone } from '../engine/presets';
import { GPU_MAX_PARTICLES, MAX_PARTICLES, SimCore, compileGraph, graphSig, type View } from '../engine/simcore';
import type { Graph } from '../engine/types';

const view: View = { cam: [6, 3, 8], fwd: [-0.55, -0.12, -0.82] };

function campfire(gpu: boolean, count = 300000): Graph {
  const g = normalizeGraph(clone(PRESETS.Campfire));
  for (const n of g.nodes) if (n.type === 'emitter') Object.assign(n.params, { sim: gpu ? 'GPU' : 'CPU', gpuCount: count, max: 4000 });
  return g;
}
const compile = (g: Graph, gpuOk: boolean) => {
  const ev = new Evaluator();
  ev.setGraph(g);
  ev.frame(0);
  return compileGraph(ev, gpuOk).layers;
};

describe('GPU particle layers', () => {
  it('marks GPU emitters and uses the GPU count as capacity', () => {
    const L = compile(campfire(true), true);
    expect(L.length).toBeGreaterThan(0);
    for (const l of L) {
      expect(l.gpu).toBe(true);
      expect(l.cap).toBe(300000);
      expect(l.sig.endsWith('|gpu')).toBe(true);
    }
  });

  it('falls back to CPU (and the CPU limit) when the renderer cannot simulate on the GPU', () => {
    const L = compile(campfire(true), false);
    for (const l of L) {
      expect(l.gpu).toBe(false);
      expect(l.cap).toBe(4000);
      expect(l.cap).toBeLessThanOrEqual(MAX_PARTICLES);
    }
  });

  it('clamps the GPU count', () => {
    const L = compile(campfire(true, 1e9), true);
    expect(L[0].cap).toBe(GPU_MAX_PARTICLES);
  });

  it('CPU core skips GPU layers only when the renderer handles them', () => {
    const core = new SimCore();
    core.setGraph(campfire(true));
    for (let i = 0; i < 30; i++) core.advance(1 / 60);
    const cpu = core.pack(view);
    expect(cpu.length).toBeGreaterThan(0);
    expect(cpu.some((p) => p.n > 0)).toBe(true);

    core.setGpu(true);
    core.advance(1 / 60);
    expect(core.pack(view)).toEqual([]);
    expect(core.t).toBeCloseTo(31 / 60, 9); // the clock keeps running for GPU layers
  });

  it('switching simulation mode changes the structural signature', () => {
    expect(graphSig(campfire(true))).not.toBe(graphSig(campfire(false)));
  });

  it('old graphs without the new params load as CPU', () => {
    const g = normalizeGraph(clone(PRESETS.Campfire));
    for (const n of g.nodes) if (n.type === 'emitter') { delete n.params.sim; delete n.params.gpuCount; }
    for (const l of compile(g, true)) expect(l.gpu).toBe(false);
  });
});

describe('light limit', () => {
  it('flags Light nodes beyond MAX_LIGHTS in Output link order', async () => {
    const { MAX_LIGHTS, inactiveLights } = await import('../engine/simcore');
    const { defaultParams } = await import('../engine/defs');
    const g = normalizeGraph(clone(PRESETS.Campfire));
    const out = g.nodes.find((n) => n.type === 'output')!;
    g.links = g.links.filter((l) => !(l.to === out.id && g.nodes.find((n) => n.id === l.from)?.type === 'light'));
    g.nodes = g.nodes.filter((n) => n.type !== 'light');
    const ids = Array.from({ length: MAX_LIGHTS + 2 }, (_, i) => 'L' + i);
    for (const id of ids) {
      g.nodes.push({ id, type: 'light', x: 0, y: 0, params: defaultParams('light') });
      g.links.push({ id: 'k' + id, from: id, to: out.id, port: 'in' });
    }
    expect([...inactiveLights(g)]).toEqual(ids.slice(MAX_LIGHTS));
    const ev = new Evaluator();
    ev.setGraph(g);
    expect(compileGraph(ev).lights).toEqual(ids.slice(0, MAX_LIGHTS));
  });
});
