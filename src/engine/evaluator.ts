import { DEFS, defaultParams } from './defs';
import { perlin } from './noise';
import { sampleCurve } from './anim';
import { meshSdf, meshSdfAsync, type Sdf } from './meshsdf';
import type { GNode, Graph, ParamValue } from './types';

/** Evaluates node parameters (incl. values wired into param sockets) at the current time. */
export class Evaluator {
  graph: Graph = { version: 1, name: '', nodes: [], links: [] };
  t = 0;
  private memo = new Map<string, number>();
  private byId = new Map<string, GNode>();
  private inLink = new Map<string, string>();
  private defaults = new Map<string, Record<string, ParamValue>>();

  setGraph(g: Graph) {
    this.graph = g;
    this.byId.clear();
    this.inLink.clear();
    for (const n of g.nodes) this.byId.set(n.id, n);
    for (const l of g.links) this.inLink.set(l.to + '|' + l.port, l.from);
    this.memo.clear();
  }

  frame(t: number) {
    this.t = t;
    this.memo.clear();
  }

  node(id: string) {
    return this.byId.get(id);
  }

  upstream(id: string, port = 'in') {
    return this.inLink.get(id + '|' + port);
  }

  param(id: string, key: string): ParamValue {
    const n = this.byId.get(id);
    if (!n) return 0;
    const v = n.params[key];
    if (v !== undefined) return v;
    let d = this.defaults.get(n.type);
    if (!d) { d = defaultParams(n.type); this.defaults.set(n.type, d); }
    return d[key];
  }

  num(id: string, key: string): number {
    const from = this.inLink.get(id + '|' + key);
    if (from) return this.value(from);
    const n = this.byId.get(id);
    const keys = n?.anim?.[key];
    if (n && keys && keys.length) {
      // manual tangents can overshoot the keys: keep the value inside the param's range
      const [lo, hi] = this.range(n.type, key);
      return Math.max(lo, Math.min(hi, sampleCurve(keys, this.t)));
    }
    const v = this.param(id, key);
    return typeof v === 'number' ? v : Number(v) || 0;
  }

  private ranges = new Map<string, [number, number]>();
  private range(type: string, key: string): [number, number] {
    const k = type + '|' + key;
    let r = this.ranges.get(k);
    if (!r) {
      const p = DEFS[type]?.params.find((q) => q.key === key);
      r = [p?.min ?? -Infinity, p?.max ?? Infinity];
      this.ranges.set(k, r);
    }
    return r;
  }

  /**
   * Non-blocking SDF lookups (the live viewport): a mesh that isn't baked yet reads as missing until its
   * background bake lands. Off by default — simulations that must be exact (worker, offline, stills) bake inline.
   */
  asyncSdf = false;

  /** Baked SDF of a Collider's mesh (cached per thread), or null if its mesh is missing (or still baking, see asyncSdf). */
  sdf(id: string): Sdf | null {
    const key = this.str(id, 'mesh'), res = parseInt(this.str(id, 'res'), 10) || 48;
    return this.asyncSdf ? meshSdfAsync(this.graph, key, res) : meshSdf(this.graph, key, res);
  }

  str(id: string, key: string): string {
    return String(this.param(id, key));
  }

  value(id: string): number {
    const m = this.memo.get(id);
    if (m !== undefined) return m;
    this.memo.set(id, 0); // cycle guard
    const n = this.byId.get(id);
    if (!n || DEFS[n.type]?.out !== 'float') return 0;
    const N = (k: string) => this.num(id, k);
    const t = this.t;
    let r = 0;
    switch (n.type) {
      case 'value': r = N('v'); break;
      case 'time': r = t * N('speed') + N('offset'); break;
      case 'sine': r = Math.sin((t * N('freq') + N('phase')) * Math.PI * 2) * N('amp') + N('offset'); break;
      case 'noise': {
        const oct = Math.max(1, Math.min(4, Math.round(N('octaves'))));
        const f = N('freq'), seed = N('seed') * 17.3;
        let s = 0, a = 1, norm = 0;
        for (let i = 0; i < oct; i++) { s += perlin(t * f * (1 << i) + seed, i * 3.1 + 0.37, seed * 0.1 + 0.5) * a; norm += a; a *= 0.5; }
        r = (s / norm) * 1.6 * N('amp') + N('offset');
        break;
      }
      case 'envelope': {
        const tt = t - N('delay');
        const at = Math.max(N('attack'), 1e-4), ho = N('hold'), de = Math.max(N('decay'), 1e-3);
        let e = 0;
        if (tt >= 0) {
          if (tt < at) e = tt / at;
          else if (tt < at + ho) e = 1;
          else e = Math.pow(Math.max(0, 1 - (tt - at - ho) / de), N('curve'));
        }
        r = e * N('amp');
        break;
      }
      case 'math': {
        const a = N('a'), b = N('b');
        switch (this.str(id, 'op')) {
          case 'Add': r = a + b; break;
          case 'Sub': r = a - b; break;
          case 'Mul': r = a * b; break;
          case 'Div': r = b !== 0 ? a / b : 0; break;
          case 'Min': r = Math.min(a, b); break;
          case 'Max': r = Math.max(a, b); break;
          case 'Pow': r = Math.sign(a) * Math.pow(Math.abs(a), b); break;
        }
        break;
      }
      case 'remap': {
        const i0 = N('inMin'), i1 = N('inMax');
        let u = i1 !== i0 ? (N('x') - i0) / (i1 - i0) : 0;
        if (this.param(id, 'clamp')) u = Math.max(0, Math.min(1, u));
        r = N('outMin') + (N('outMax') - N('outMin')) * u;
        break;
      }
    }
    if (!Number.isFinite(r)) r = 0;
    this.memo.set(id, r);
    return r;
  }
}
