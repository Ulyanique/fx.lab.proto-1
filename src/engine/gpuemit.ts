/**
 * CPU-side emission bookkeeping for GPU particle layers. Particles live in a ring buffer of `cap` slots;
 * each step tells the shader which contiguous (wrapping) slot range to (re)spawn. Same timing rules as the
 * CPU solver: continuous `rate` while active (delay … delay+duration), one `burst` at `delay`.
 */
export interface SpawnRange {
  start: number;
  count: number;
  /** emission serial of the first particle in the range (the per-particle RNG stream id, shared with the CPU solver) */
  serial: number;
  /** the first `rate` particles of the range come from continuous emission (time-jittered); the rest are the burst */
  rate: number;
}

export class GpuEmitter {
  head = 0;
  time = 0;
  /** particles emitted so far (uint32, wraps) */
  serial = 0;
  private acc = 0;
  private burstDone = false;
  /** recent spawn batches for an approximate live-particle count */
  private batches: { t: number; n: number; life: number }[] = [];

  constructor(public cap: number) {}

  reset() {
    this.head = 0;
    this.time = 0;
    this.serial = 0;
    this.acc = 0;
    this.burstDone = false;
    this.batches = [];
  }

  /** Advance emitter time by dt and return the slot range to spawn into for this step. */
  step(dt: number, p: { rate: number; burst: number; delay: number; duration: number; life: number }): SpawnRange {
    const t = this.time;
    let n = 0, rate = 0;
    const active = t >= p.delay && (p.duration <= 0 || t < p.delay + p.duration);
    if (active) {
      this.acc += Math.max(0, p.rate) * dt;
      const k = Math.floor(this.acc);
      this.acc -= k;
      n += k;
      rate = k;
    }
    if (!this.burstDone && t >= p.delay) {
      this.burstDone = true;
      n += Math.max(0, Math.round(p.burst));
    }
    this.time += dt;
    n = Math.min(n, this.cap);
    rate = Math.min(rate, n);
    const start = this.head, serial = this.serial;
    this.serial = (this.serial + n) >>> 0;
    this.head = (this.head + n) % this.cap;
    if (n > 0) this.batches.push({ t: this.time, n, life: Math.max(0.05, p.life) });
    // forget batches that are certainly dead (life var ≤ 100% → max life ≤ 2×)
    while (this.batches.length && this.time - this.batches[0].t > this.batches[0].life * 2) this.batches.shift();
    return { start, count: n, serial, rate };
  }

  /** Approximate number of live particles (exact when life variation is 0 and the ring never overflows). */
  alive(): number {
    let a = 0;
    for (const b of this.batches) if (this.time - b.t < b.life) a += b.n;
    return Math.min(this.cap, a);
  }
}

/** Is slot `i` inside the (possibly wrapping) range? Mirrors the shader test. */
export function inRange(i: number, r: Pick<SpawnRange, 'start' | 'count'>, cap: number): boolean {
  return ((i - r.start + cap) % cap) < r.count;
}

/** Square texture side for `cap` particles. */
export const texSide = (cap: number) => Math.max(1, Math.ceil(Math.sqrt(cap)));

let probed: boolean | null = null;
/**
 * Can this browser run GPU particle layers (WebGL2 + float colour attachments)? Cached; uses a throwaway
 * context so UI can ask before the viewport exists. The renderer re-checks its own context.
 */
export function probeGpuSim(): boolean {
  if (probed !== null) return probed;
  probed = false;
  try {
    const gl = typeof document !== 'undefined' ? document.createElement('canvas').getContext('webgl2') : null;
    if (gl) {
      probed = !!gl.getExtension('EXT_color_buffer_float');
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch { /* no WebGL2 */ }
  return probed;
}
