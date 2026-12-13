import { describe, expect, it } from 'vitest';
import { normalizeGraph } from '../engine/defs';
import { Evaluator } from '../engine/evaluator';
import { PRESETS, clone } from '../engine/presets';
import { ParticleSystem } from '../engine/sim';
import { MAX_ADVANCE, OFF_POS, STRIDE, SimCore, chainOf, compileGraph, type View } from '../engine/simcore';

const view: View = { cam: [6.2, 2.9, 8.6], fwd: [-0.55, -0.12, -0.82] };
const DT = 1 / 60;

/** The pre-worker main-thread loop, kept as a reference implementation. */
function reference(name: string, frames: number) {
  const ev = new Evaluator();
  ev.setGraph(normalizeGraph(clone(PRESETS[name])));
  ev.frame(0);
  const systems = compileGraph(ev).layers.map((l) => ({ id: l.id, chain: chainOf(ev, l.id)!, sys: new ParticleSystem(l.cap, l.seed) }));
  let t = 0;
  for (let f = 0; f < frames; f++) {
    t += DT;
    ev.frame(t);
    for (const s of systems) s.sys.step(DT, s.chain, ev);
  }
  return systems;
}

describe('SimCore', () => {
  for (const name of Object.keys(PRESETS)) {
    it(`matches the reference solver: ${name}`, () => {
      const ref = reference(name, 90);
      const core = new SimCore();
      core.setGraph(normalizeGraph(clone(PRESETS[name])));
      for (let f = 0; f < 90; f++) core.advance(DT);
      expect(core.t).toBeCloseTo(90 * DT, 9);
      const packed = core.pack(view);
      expect(packed.map((p) => p.id)).toEqual(ref.map((r) => r.id));
      for (let k = 0; k < packed.length; k++) {
        const p = packed[k], s = ref[k].sys;
        expect(p.n, `${name}/${p.id}`).toBe(s.n);
        // same particle set (packing may reorder for depth sorting)
        const a: number[] = [], b: number[] = [];
        for (let i = 0; i < p.n; i++) { a.push(p.buf[i * STRIDE + OFF_POS]); b.push(s.pos[i * 3]); }
        a.sort(); b.sort();
        expect(a).toEqual(b);
      }
    });
  }

  it('sorts non-additive layers back-to-front', () => {
    const core = new SimCore();
    core.setGraph(normalizeGraph(clone(PRESETS.Campfire)));
    for (let f = 0; f < 120; f++) core.advance(DT);
    const smoke = core.pack(view).find((p) => core.ev.num(p.id, 'additive') < 0.99 && p.n > 10)!;
    expect(smoke).toBeTruthy();
    const depth = (i: number) => {
      const o = i * STRIDE + OFF_POS;
      return (smoke.buf[o] - view.cam[0]) * view.fwd[0] + (smoke.buf[o + 1] - view.cam[1]) * view.fwd[1] + (smoke.buf[o + 2] - view.cam[2]) * view.fwd[2];
    };
    for (let i = 1; i < smoke.n; i++) expect(depth(i)).toBeLessThanOrEqual(depth(i - 1) + 1e-3);
  });

  it('is deterministic across restarts and paused frames do not advance', () => {
    const core = new SimCore();
    core.setGraph(normalizeGraph(clone(PRESETS.Explosion)));
    for (let f = 0; f < 30; f++) core.advance(DT);
    const first = core.pack(view).map((p) => Array.from(p.buf.subarray(0, p.n * STRIDE)));
    const t = core.t;
    core.advance(0);
    expect(core.t).toBe(t);
    core.restart();
    expect(core.t).toBe(0);
    for (let f = 0; f < 30; f++) core.advance(DT);
    const second = core.pack(view).map((p) => Array.from(p.buf.subarray(0, p.n * STRIDE)));
    expect(second).toEqual(first);
  });

  it('clamps huge deltas and sub-steps them', () => {
    const core = new SimCore();
    core.setGraph(normalizeGraph(clone(PRESETS.Campfire)));
    core.advance(5);
    expect(core.t).toBeCloseTo(MAX_ADVANCE, 9);
  });

  it('reuses recycled buffers and rejects foreign ones', () => {
    const core = new SimCore();
    core.setGraph(normalizeGraph(clone(PRESETS.Campfire)));
    core.advance(DT);
    const [a] = core.pack(view);
    core.recycle(a.id, a.sig, a.buf);
    core.recycle(a.id, 'stale-sig', new Float32Array(a.buf.length));
    core.recycle(a.id, a.sig, new Float32Array(3)); // wrong size
    const [b] = core.pack(view);
    expect(b.buf).toBe(a.buf);
    const [c] = core.pack(view);
    expect(c.buf).not.toBe(a.buf); // pool was empty → fresh buffer
  });

  it('drops layers whose render node is disconnected', () => {
    const g = normalizeGraph(clone(PRESETS.Campfire));
    const core = new SimCore();
    core.setGraph(g);
    const before = core.pack(view).length;
    const out = g.nodes.find((n) => n.type === 'output')!.id;
    const firstRender = g.links.find((l) => l.to === out && g.nodes.find((n) => n.id === l.from)?.type === 'render')!;
    core.setGraph({ ...g, links: g.links.filter((l) => l !== firstRender) });
    expect(core.pack(view).length).toBe(before - 1);
  });
});
