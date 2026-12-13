import { describe, expect, it } from 'vitest';
import { keyAt, removeKey, sampleCurve, sanitizeKeys, upsertKey, type Key } from '../engine/anim';
import { normalizeGraph } from '../engine/defs';
import { Evaluator } from '../engine/evaluator';
import { PRESETS, clone } from '../engine/presets';
import { SimCore, type View } from '../engine/simcore';
import { useStore } from '../store';

const K = (t: number, v: number, i?: Key['i']): Key => (i ? { t, v, i } : { t, v });

describe('animation curves', () => {
  it('holds outside the key range and hits keys exactly', () => {
    const keys = [K(1, 10), K(2, 30), K(4, 20)];
    expect(sampleCurve(keys, 0)).toBe(10);
    expect(sampleCurve(keys, 9)).toBe(20);
    for (const k of keys) expect(sampleCurve(keys, k.t)).toBeCloseTo(k.v, 9);
    expect(sampleCurve([], 1)).toBe(0);
    expect(sampleCurve([K(3, 7)], 0)).toBe(7);
  });

  it('linear and step segments', () => {
    expect(sampleCurve([K(0, 0, 'linear'), K(2, 10)], 0.5)).toBeCloseTo(2.5, 9);
    expect(sampleCurve([K(0, 4, 'step'), K(2, 10)], 1.99)).toBe(4);
  });

  it('smooth never overshoots the keys (monotone)', () => {
    const keys = [K(0, 0), K(1, 10), K(1.2, 10.5), K(3, 0), K(3.1, 8)];
    for (let k = 0; k < keys.length - 1; k++) {
      const a = keys[k], b = keys[k + 1];
      const lo = Math.min(a.v, b.v), hi = Math.max(a.v, b.v);
      for (let s = 0; s <= 50; s++) {
        const v = sampleCurve(keys, a.t + ((b.t - a.t) * s) / 50);
        expect(v).toBeGreaterThanOrEqual(lo - 1e-9);
        expect(v).toBeLessThanOrEqual(hi + 1e-9);
      }
    }
  });

  it('upsert / remove / keyAt keep keys sorted and unique', () => {
    let keys = upsertKey(undefined, 2, 5);
    keys = upsertKey(keys, 1, 3);
    keys = upsertKey(keys, 3, 9, 'step');
    keys = upsertKey(keys, 2.0005, 6); // same key (eps)
    expect(keys).toEqual([K(1, 3), K(2, 6), K(3, 9, 'step')]);
    expect(keyAt(keys, 3)).toBe(2);
    expect(removeKey(keys, 2)).toEqual([K(1, 3), K(3, 9, 'step')]);
    expect(removeKey([K(1, 1)], 1)).toBeNull();
  });

  it('sanitizes imported keys', () => {
    const raw = [{ t: 2, v: 500 }, { t: 'x', v: 1 }, { t: 1, v: -5, i: 'bogus' }, { t: 1.0004, v: 3, i: 'linear' }, { t: -1, v: 0 }, null];
    expect(sanitizeKeys(raw, 0, 100)).toEqual([K(1.0004, 3, 'linear'), K(2, 100)]);
    expect(sanitizeKeys('nope')).toBeNull();
    expect(sanitizeKeys([])).toBeNull();
  });
});

describe('animated params in graphs', () => {
  const base = () => normalizeGraph(clone(PRESETS.Campfire));

  it('normalizeGraph keeps valid anim, drops structural/unknown params, presets stay without anim', () => {
    const g: any = base();
    const em = g.nodes.find((n: any) => n.type === 'emitter');
    em.anim = { rate: [{ t: 0, v: 10 }, { t: 1, v: 5000 }], max: [{ t: 0, v: 1 }], nope: [{ t: 0, v: 1 }] };
    const n = normalizeGraph(g).nodes.find((x) => x.id === em.id)!;
    expect(Object.keys(n.anim!)).toEqual(['rate']);
    expect(n.anim!.rate[1].v).toBe(1000); // clamped to the param max
    expect(base().nodes.every((x) => !('anim' in x))).toBe(true);
  });

  it('Evaluator samples the curve; a wired socket wins', () => {
    const g = base();
    const em = g.nodes.find((n) => n.type === 'emitter')!;
    em.anim = { speed: [K(0, 1, 'linear'), K(2, 5)] };
    const ev = new Evaluator();
    ev.setGraph(g);
    ev.frame(1);
    expect(ev.num(em.id, 'speed')).toBeCloseTo(3, 9);
    g.nodes.push({ id: 'val', type: 'value', x: 0, y: 0, params: { v: 42 } });
    g.links.push({ id: 'lv', from: 'val', to: em.id, port: 'speed' });
    ev.setGraph(g);
    ev.frame(1);
    expect(ev.num(em.id, 'speed')).toBe(42);
  });

  it('store setAnim is immutable and removes empty anim', () => {
    useStore.getState().loadGraph(base());
    const before = useStore.getState().graph;
    const id = before.nodes.find((n) => n.type === 'emitter')!.id;
    useStore.getState().setAnim(id, 'rate', [K(0, 1), K(1, 2)]);
    const g1 = useStore.getState().graph;
    expect(before.nodes.find((n) => n.id === id)!.anim).toBeUndefined();
    expect(g1.nodes.find((n) => n.id === id)!.anim!.rate).toHaveLength(2);
    useStore.getState().setAnim(id, 'rate', null);
    expect(useStore.getState().graph.nodes.find((n) => n.id === id)!.anim).toBeUndefined();
  });

  it('animation drives the simulation (rate keyed to 0 → no new particles)', () => {
    const g = base();
    for (const n of g.nodes) if (n.type === 'emitter') { n.params.burst = 0; n.anim = { rate: [K(0, 0, 'step'), K(0.5, 0)] }; }
    const core = new SimCore();
    core.setGraph(g);
    for (let i = 0; i < 30; i++) core.advance(1 / 60);
    const view: View = { cam: [0, 2, 8], fwd: [0, 0, -1] };
    expect(core.pack(view).every((p) => p.n === 0)).toBe(true);
  });

  it('SimCore.seek lands on the target time with particles alive', () => {
    const core = new SimCore();
    core.setGraph(base());
    core.seek(2.5);
    expect(core.t).toBeCloseTo(2.5, 9);
    expect(core.pack({ cam: [0, 2, 8], fwd: [0, 0, -1] }).some((p) => p.n > 0)).toBe(true);
    core.seek(0);
    expect(core.t).toBe(0);
  });
});

describe('easing and multi-key editing', () => {
  it('ease-in / ease-out / ease-in-out hit the keys, stay monotone and bend the right way', async () => {
    const { sampleCurve, ease } = await import('../engine/anim');
    for (const i of ['ease-in', 'ease-out', 'ease-in-out'] as const) {
      expect(ease(i, 0)).toBe(0);
      expect(ease(i, 1)).toBeCloseTo(1);
      let prev = -1;
      for (let s = 0; s <= 1.0001; s += 0.05) { const v = ease(i, s); expect(v).toBeGreaterThanOrEqual(prev); prev = v; }
    }
    expect(ease('ease-in', 0.5)).toBeLessThan(0.5);
    expect(ease('ease-out', 0.5)).toBeGreaterThan(0.5);
    expect(ease('ease-in-out', 0.5)).toBeCloseTo(0.5);
    const keys = [{ t: 0, v: 0, i: 'ease-in' as const }, { t: 2, v: 10 }];
    expect(sampleCurve(keys, 1)).toBeCloseTo(1.25);
    expect(sampleCurve(keys, 2)).toBe(10);
  });

  it('moveKeys shifts a selection without crossing unselected keys', async () => {
    const { moveKeys, shiftRange } = await import('../engine/anim');
    const keys = [{ t: 0, v: 0 }, { t: 1, v: 1 }, { t: 2, v: 2 }, { t: 4, v: 4 }];
    const sel = new Set([1, 2]);
    expect(shiftRange(keys, sel)).toEqual([expect.closeTo(-0.99, 6), expect.closeTo(1.99, 6)]);
    const moved = moveKeys(keys, sel, 10, 0.5, (v) => Math.min(2.2, v));
    expect(moved.map((k) => +k.t.toFixed(3))).toEqual([0, 2.99, 3.99, 4]);
    expect(moved.map((k) => k.v)).toEqual([0, 1.5, 2.2, 4]);
    expect(moved[0]).toBe(keys[0]); // untouched keys are shared
    expect(moveKeys(keys, new Set([0]), -5, 0)[0].t).toBe(0); // never before 0
  });

  it('copy → paste re-times keys at the target and replaces overlapping ones', async () => {
    const { copyKeys, pasteKeys } = await import('../engine/anim');
    const src = [{ t: 1, v: 5 }, { t: 1.5, v: 7, i: 'step' as const }, { t: 3, v: 9 }];
    const clip = copyKeys(src, new Set([0, 1]))!;
    expect(clip.keys).toEqual([{ t: 0, v: 5 }, { t: 0.5, v: 7, i: 'step' }]);
    const dst = [{ t: 0, v: 0 }, { t: 2.5, v: 1 }, { t: 4, v: 2 }];
    const r = pasteKeys(dst, clip, 2, (v) => Math.min(6, v));
    expect(r.keys).toEqual([{ t: 0, v: 0 }, { t: 2, v: 5 }, { t: 2.5, v: 6, i: 'step' }, { t: 4, v: 2 }]);
    expect(r.pasted).toEqual([1, 2]);
    expect(copyKeys(src, new Set())).toBeNull();
    expect(pasteKeys(undefined, clip, 0).keys).toHaveLength(2);
  });

  it('imported files keep the new interpolations', () => {
    expect(sanitizeKeys([{ t: 0, v: 1, i: 'ease-out' }, { t: 1, v: 2, i: 'bogus' }])).toEqual([{ t: 0, v: 1, i: 'ease-out' }, { t: 1, v: 2 }]);
  });
});

describe('tangent handles', () => {
  it('manual slopes shape smooth segments; auto stays monotone', async () => {
    const { keySlopes, handlesOf } = await import('../engine/anim');
    const auto = [{ t: 0, v: 0 }, { t: 1, v: 1 }];
    const steep = [{ t: 0, v: 0, ti: 10, to: 10 }, { t: 1, v: 1 }];
    expect(sampleCurve(auto, 0.1)).toBeCloseTo(0.028, 3);
    expect(sampleCurve(steep, 0.1)).toBeCloseTo(0.838, 3);
    expect(sampleCurve(steep, 1)).toBe(1); // still hits the key
    const over = [{ t: 0, v: 0, to: 20 }, { t: 1, v: 1 }];
    expect(Math.max(...Array.from({ length: 50 }, (_, i) => sampleCurve(over, i / 50)))).toBeGreaterThan(1); // may overshoot
    expect(keySlopes(steep, 0)).toEqual({ ti: 10, to: 10, manual: true });
    expect(keySlopes(auto, 0)).toEqual({ ti: 0, to: 0, manual: false });
    const mixed = [{ t: 0, v: 0, i: 'linear' as const }, { t: 1, v: 1 }, { t: 2, v: 0 }];
    expect(handlesOf(mixed, 1)).toEqual({ in: false, out: true }); // linear segment before it
    expect(handlesOf(mixed, 0)).toEqual({ in: false, out: false });
  });

  it('the evaluator clamps an overshooting curve to the param range', () => {
    const g = normalizeGraph(clone(PRESETS.Campfire));
    const e = g.nodes.find((n) => n.type === 'emitter')!;
    e.anim = { rate: [{ t: 0, v: 0, to: -5000 }, { t: 1, v: 10 }] };
    const ev = new Evaluator();
    ev.setGraph(g);
    ev.frame(0.2);
    expect(sampleCurve(e.anim.rate, 0.2)).toBeLessThan(0);
    expect(ev.num(e.id, 'rate')).toBe(0); // Rate min is 0
  });

  it('import keeps finite tangents (clamped) and drops junk', () => {
    expect(sanitizeKeys([{ t: 0, v: 1, ti: 2, to: 'x' }, { t: 1, v: 2, to: 1e12 }])).toEqual([{ t: 0, v: 1, ti: 2 }, { t: 1, v: 2, to: 1e6 }]);
  });
});
