import { DEFS } from './defs';
import { Evaluator } from './evaluator';
import { ParticleSystem, type ChainItem } from './sim';
import type { Graph } from './types';

/**
 * Per-instance layout of the packed buffer the GPU consumes (one interleaved buffer per layer):
 * pos.xyz | vel.xyz | data (size, rot, age01, seed) | temp
 */
export const STRIDE = 11;
export const OFF_POS = 0;
export const OFF_VEL = 3;
export const OFF_DATA = 6;
export const OFF_TEMP = 10;

/** Largest per-call step; bigger frame deltas are sub-stepped for stability. */
export const MAX_SUBSTEP = 1 / 30;
/** Sim never advances more than this per call (tab was hidden, worker stalled, …). */
export const MAX_ADVANCE = 1 / 10;
export const MAX_PARTICLES = 40000;
/** Point lights the renderer supports (PARTICLE_FRAG has matching uLP/uLC[3]); extra Light nodes are ignored and flagged in the editor. */
export const MAX_LIGHTS = 3;
/** Limit for GPU-simulated layers (1024² state texels). */
export const GPU_MAX_PARTICLES = 1 << 20;

/** `gpu`: simulated on the GPU by the renderer (the CPU core skips it). */
export interface LayerSpec { id: string; chain: ChainItem[]; cap: number; seed: number; sig: string; gpu: boolean }

/** Follows render.in upstream through modifiers to an emitter. Returns [emitter, ...modifiers] or null. */
export function chainOf(ev: Evaluator, renderId: string): ChainItem[] | null {
  const items: ChainItem[] = [];
  let cur = ev.upstream(renderId, 'in');
  for (let guard = 0; cur && guard < 64; guard++) {
    const n = ev.node(cur);
    const d = n && DEFS[n.type];
    if (!n || !d) return null;
    items.push({ id: n.id, type: n.type });
    if (d.cat === 'Emitter') return items.reverse();
    if (d.cat !== 'Modifier') return null;
    cur = ev.upstream(cur, 'in');
  }
  return null;
}

/**
 * Which particle layers and lights the Output node renders. Shared by the renderer and the sim — both must
 * pass the same `gpuOk` so layer ids/sigs agree. Emitters set to GPU fall back to CPU when `gpuOk` is false.
 */
export function compileGraph(ev: Evaluator, gpuOk = false): { outId?: string; layers: LayerSpec[]; lights: string[] } {
  const g = ev.graph;
  const out = g.nodes.find((n) => n.type === 'output');
  const srcs = out ? g.links.filter((l) => l.to === out.id && l.port === 'in').map((l) => l.from) : [];
  const layers: LayerSpec[] = [];
  const lights: string[] = [];
  for (const sid of srcs) {
    const n = ev.node(sid);
    if (!n) continue;
    if (n.type === 'light') { lights.push(sid); continue; }
    if (n.type !== 'render') continue;
    const chain = chainOf(ev, sid);
    if (!chain) continue;
    const E = chain[0].id;
    const gpu = gpuOk && ev.str(E, 'sim') === 'GPU';
    const cap = gpu
      ? Math.max(1, Math.min(GPU_MAX_PARTICLES, Math.round(ev.num(E, 'gpuCount'))))
      : Math.max(1, Math.min(MAX_PARTICLES, Math.round(ev.num(E, 'max'))));
    const seed = Math.round(ev.num(E, 'seed'));
    const sig = chain.map((c) => c.id + ':' + c.type).join('>') + '|' + cap + '|' + seed + (gpu ? '|gpu' : '');
    layers.push({ id: sid, chain, cap, seed, sig, gpu });
  }
  return { outId: out?.id, layers, lights: lights.slice(0, MAX_LIGHTS) };
}

/** Light nodes wired into the Output beyond MAX_LIGHTS (same order compileGraph uses). */
export function inactiveLights(g: Graph): Set<string> {
  const out = g.nodes.find((n) => n.type === 'output');
  if (!out) return new Set();
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const lights = g.links.filter((l) => l.to === out.id && l.port === 'in' && byId.get(l.from)?.type === 'light').map((l) => l.from);
  return new Set(lights.slice(MAX_LIGHTS));
}

/** Cheap structural signature: changes only when the set of nodes/links or emitter capacity/seed changes. */
export function graphSig(g: Graph): string {
  return (
    g.nodes.map((n) => n.id + ':' + n.type + (n.type === 'emitter' ? ':' + n.params.max + ':' + n.params.seed + ':' + n.params.sim + ':' + n.params.gpuCount : '')).join(',') +
    '|' + g.links.map((l) => l.from + '>' + l.to + ':' + l.port).join(',')
  );
}

class SimLayer {
  sys: ParticleSystem;
  keys: Float64Array;
  /** spare packed buffers ready to be filled */
  pool: Float32Array[] = [];
  constructor(public spec: LayerSpec) {
    this.sys = new ParticleSystem(spec.cap, spec.seed);
    this.keys = new Float64Array(spec.cap);
  }
  take(): Float32Array {
    return this.pool.pop() ?? new Float32Array(this.spec.cap * STRIDE);
  }
}

export interface PackedLayer { id: string; sig: string; n: number; buf: Float32Array }
export interface View { cam: [number, number, number]; fwd: [number, number, number] }

/**
 * Simulation-only core: graph → particle layers → packed, depth-sorted GPU buffers.
 * No DOM / three.js, so it runs identically in a Web Worker, on the main thread, and in tests.
 */
export class SimCore {
  ev = new Evaluator();
  t = 0;
  private layers = new Map<string, SimLayer>();
  private sig = '';
  private dirty = true;
  /** Renderer can simulate GPU layers → skip them here. */
  private gpuOk = false;

  setGpu(ok: boolean) {
    if (ok !== this.gpuOk) { this.gpuOk = ok; this.dirty = true; }
  }

  setGraph(g: Graph) {
    this.ev.setGraph(g);
    const sig = graphSig(g);
    if (sig !== this.sig) { this.sig = sig; this.dirty = true; }
  }

  restart() {
    this.t = 0;
    this.layers.forEach((l) => l.sys.reset());
  }

  /** Restart and simulate up to time t (scrubbing). Same sub-stepping as normal playback. */
  seek(t: number) {
    this.restart();
    let left = Math.max(0, t);
    while (left > 1e-6) {
      const h = Math.min(left, MAX_ADVANCE);
      this.advance(h);
      left -= h;
    }
  }

  /** Give a packed buffer back so it can be reused (ignored if the layer changed in the meantime). */
  recycle(id: string, sig: string, buf: Float32Array) {
    const L = this.layers.get(id);
    if (L && L.spec.sig === sig && buf.length === L.spec.cap * STRIDE && L.pool.length < 3) L.pool.push(buf);
  }

  private compile() {
    this.ev.frame(this.t);
    const { layers } = compileGraph(this.ev, this.gpuOk);
    const keep = new Set<string>();
    for (const spec of layers) {
      if (spec.gpu) continue;
      const L = this.layers.get(spec.id);
      if (!L || L.spec.sig !== spec.sig) {
        const nl = new SimLayer(spec);
        nl.sys.time = this.t;
        this.layers.set(spec.id, nl);
      } else {
        L.spec = spec; // chain ids are part of sig, but keep the freshest object
      }
      keep.add(spec.id);
    }
    for (const id of this.layers.keys()) if (!keep.has(id)) this.layers.delete(id);
    this.dirty = false;
  }

  /** Advance by `dt` seconds (0 = paused, just re-sort for the current camera). */
  advance(dt: number) {
    if (this.dirty) this.compile();
    let left = Math.min(Math.max(0, dt), MAX_ADVANCE);
    while (left > 1e-6) {
      const h = Math.min(left, MAX_SUBSTEP);
      left -= h;
      this.t += h;
      this.ev.frame(this.t);
      for (const L of this.layers.values()) L.sys.step(h, L.spec.chain, this.ev);
    }
    this.ev.frame(this.t);
  }

  /** Pack every layer into a GPU-ready buffer, back-to-front sorted for non-additive materials. */
  pack(view: View): PackedLayer[] {
    if (this.dirty) this.compile();
    const out: PackedLayer[] = [];
    const [cx, cy, cz] = view.cam, [fx, fy, fz] = view.fwd;
    for (const L of this.layers.values()) {
      const s = L.sys, n = s.n, buf = L.take();
      const sorted = n > 1 && this.ev.num(L.spec.id, 'additive') < 0.99;
      let keys: Float64Array | null = null;
      if (sorted) {
        keys = L.keys.subarray(0, n);
        for (let i = 0; i < n; i++) {
          const d = (s.pos[i * 3] - cx) * fx + (s.pos[i * 3 + 1] - cy) * fy + (s.pos[i * 3 + 2] - cz) * fz;
          const q = Math.max(0, Math.min(999999, (d * 1000) | 0));
          keys[i] = (1e6 - q) * 65536 + i;
        }
        keys.sort();
      }
      const { pos, vel, data, temp } = s;
      for (let k = 0; k < n; k++) {
        const i = keys ? keys[k] % 65536 : k;
        const o = k * STRIDE;
        buf[o] = pos[i * 3]; buf[o + 1] = pos[i * 3 + 1]; buf[o + 2] = pos[i * 3 + 2];
        buf[o + 3] = vel[i * 3]; buf[o + 4] = vel[i * 3 + 1]; buf[o + 5] = vel[i * 3 + 2];
        buf[o + 6] = data[i * 4]; buf[o + 7] = data[i * 4 + 1]; buf[o + 8] = data[i * 4 + 2]; buf[o + 9] = data[i * 4 + 3];
        buf[o + 10] = temp[i];
      }
      out.push({ id: L.spec.id, sig: L.spec.sig, n, buf });
    }
    return out;
  }
}

// ---------- worker protocol ----------
export type ToSim =
  | { type: 'graph'; graph: Graph }
  | { type: 'gpu'; ok: boolean }
  | { type: 'restart'; epoch: number; t?: number }
  | { type: 'step'; epoch: number; dt: number; view: View; recycle: { id: string; sig: string; buf: Float32Array }[] };

export type FromSim = { type: 'frame'; epoch: number; t: number; ms: number; layers: PackedLayer[] };
