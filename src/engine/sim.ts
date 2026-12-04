import { CURL, curl, mulberry32, perlin } from './noise';
import type { Evaluator } from './evaluator';

export interface ChainItem { id: string; type: string }

const TAU = Math.PI * 2;

/** CPU particle solver. Chain = [emitter, ...modifiers] in graph order. */
export class ParticleSystem {
  n = 0;
  pos: Float32Array;
  vel: Float32Array;
  /** size, rotation, age01, seed — uploaded to the GPU as-is */
  data: Float32Array;
  temp: Float32Array;
  age: Float32Array;
  life: Float32Array;
  size0: Float32Array;
  spin: Float32Array;
  time = 0;
  private acc = 0;
  private burstDone = false;
  private rng: () => number;

  constructor(public cap: number, private seed: number) {
    this.pos = new Float32Array(cap * 3);
    this.vel = new Float32Array(cap * 3);
    this.data = new Float32Array(cap * 4);
    this.temp = new Float32Array(cap);
    this.age = new Float32Array(cap);
    this.life = new Float32Array(cap);
    this.size0 = new Float32Array(cap);
    this.spin = new Float32Array(cap);
    this.rng = mulberry32(seed);
  }

  reset() {
    this.n = 0;
    this.time = 0;
    this.acc = 0;
    this.burstDone = false;
    this.rng = mulberry32(this.seed);
  }

  private remove(i: number) {
    const j = --this.n;
    if (i === j) return;
    const { pos, vel, data } = this;
    for (let k = 0; k < 3; k++) { pos[i * 3 + k] = pos[j * 3 + k]; vel[i * 3 + k] = vel[j * 3 + k]; }
    for (let k = 0; k < 4; k++) data[i * 4 + k] = data[j * 4 + k];
    this.temp[i] = this.temp[j]; this.age[i] = this.age[j]; this.life[i] = this.life[j];
    this.size0[i] = this.size0[j]; this.spin[i] = this.spin[j];
  }

  step(dt: number, chain: ChainItem[], ev: Evaluator) {
    const E = chain[0].id;
    const N = (k: string) => ev.num(E, k);
    const r = this.rng;
    const shape = ev.str(E, 'shape');
    const radial = ev.str(E, 'dirMode') === 'Radial';
    const size = N('size'), surface = N('surface');
    const px = N('px'), py = N('py'), pz = N('pz');
    const life = Math.max(0.05, N('life')), lifeVar = N('lifeVar');
    const speed = N('speed'), speedVar = N('speedVar');
    const spread = N('spread') * Math.PI / 180;
    const psize = N('psize'), psizeVar = N('psizeVar');
    const temp = N('temp'), tempVar = N('tempVar');
    const spin = N('spin'), randRot = N('randRot');
    const cosSpread = Math.cos(Math.min(spread, Math.PI));

    const spawn = (jitter: number) => {
      if (this.n >= this.cap) return;
      const i = this.n++;
      let x = 0, y = 0, z = 0, nx = 0, ny = 0, nz = 0;
      const unit = () => {
        const u = r() * 2 - 1, a = r() * TAU, s = Math.sqrt(1 - u * u);
        nx = s * Math.cos(a); ny = u; nz = s * Math.sin(a);
      };
      const rad = () => size * (surface + (1 - surface) * Math.cbrt(r()));
      switch (shape) {
        case 'Point': unit(); break;
        case 'Sphere': unit(); { const q = rad(); x = nx * q; y = ny * q; z = nz * q; } break;
        case 'Hemisphere': unit(); ny = Math.abs(ny); { const q = rad(); x = nx * q; y = ny * q; z = nz * q; } break;
        case 'Disc': { const a = r() * TAU; nx = Math.cos(a); nz = Math.sin(a); const q = size * (surface + (1 - surface) * Math.sqrt(r())); x = nx * q; z = nz * q; break; }
        case 'Ring': { const a = r() * TAU; nx = Math.cos(a); nz = Math.sin(a); x = nx * size; z = nz * size; break; }
        case 'Box': x = (r() * 2 - 1) * size; y = (r() * 2 - 1) * size; z = (r() * 2 - 1) * size; { const l = Math.hypot(x, y, z) || 1; nx = x / l; ny = y / l; nz = z / l; } break;
      }
      let dx: number, dy: number, dz: number;
      if (radial) {
        const j = spread / Math.PI * 1.2;
        const ox = nx, oy = ny, oz = nz;
        unit();
        dx = ox + nx * j; dy = oy + ny * j; dz = oz + nz * j;
        const l = Math.hypot(dx, dy, dz) || 1; dx /= l; dy /= l; dz /= l;
        if (shape === 'Disc' || shape === 'Ring') { /* keep horizontal feel */ }
      } else {
        const c = 1 - r() * (1 - cosSpread), s = Math.sqrt(Math.max(0, 1 - c * c)), a = r() * TAU;
        dx = s * Math.cos(a); dy = c; dz = s * Math.sin(a);
      }
      const sp = speed * (1 + speedVar * (r() * 2 - 1));
      const vx = dx * sp, vy = dy * sp, vz = dz * sp;
      const jt = jitter * r();
      this.pos[i * 3] = px + x + vx * jt; this.pos[i * 3 + 1] = py + y + vy * jt; this.pos[i * 3 + 2] = pz + z + vz * jt;
      this.vel[i * 3] = vx; this.vel[i * 3 + 1] = vy; this.vel[i * 3 + 2] = vz;
      this.life[i] = life * (1 + lifeVar * (r() * 2 - 1));
      this.age[i] = jt;
      const s0 = psize * (1 + psizeVar * (r() * 2 - 1));
      this.size0[i] = Math.max(1e-4, s0);
      this.temp[i] = Math.max(0, temp * (1 + tempVar * (r() * 2 - 1)));
      this.spin[i] = spin * (r() * 2 - 1);
      this.data[i * 4] = this.size0[i];
      this.data[i * 4 + 1] = r() * TAU * randRot;
      this.data[i * 4 + 2] = 0;
      this.data[i * 4 + 3] = r();
    };

    // ---- emission ----
    const delay = N('delay'), duration = N('duration');
    const t = this.time;
    const active = t >= delay && (duration <= 0 || t < delay + duration);
    if (active) {
      this.acc += N('rate') * dt;
      while (this.acc >= 1) { this.acc -= 1; spawn(dt); }
    }
    if (!this.burstDone && t >= delay) {
      this.burstDone = true;
      const b = Math.round(N('burst'));
      for (let k = 0; k < b; k++) spawn(0);
    }
    this.time += dt;

    // ---- forces ----
    const { pos, vel, data, age, life: lf } = this;
    const n = this.n;
    const cool = Math.exp(-N('cooling') * dt);
    for (let m = 1; m < chain.length; m++) {
      const id = chain[m].id;
      const M = (k: string) => ev.num(id, k);
      switch (chain[m].type) {
        case 'force': {
          const fx = M('fx') * dt, fy = M('fy') * dt, fz = M('fz') * dt;
          for (let i = 0; i < n; i++) { vel[i * 3] += fx; vel[i * 3 + 1] += fy; vel[i * 3 + 2] += fz; }
          break;
        }
        case 'drag': {
          const k = Math.exp(-M('amount') * dt);
          for (let i = 0; i < n * 3; i++) vel[i] *= k;
          break;
        }
        case 'turbulence': {
          const s = M('strength') * dt, sc = M('scale'), tt = this.time * M('speed'), det = M('detail'), ab = M('ageBias');
          for (let i = 0; i < n; i++) {
            const a01 = age[i] / lf[i];
            const k = s * (1 - ab + ab * Math.min(1, a01 * 2));
            const x = pos[i * 3] * sc, y = pos[i * 3 + 1] * sc - tt * 0.6, z = pos[i * 3 + 2] * sc + tt * 0.35;
            curl(x + tt * 0.2, y, z);
            let cx = CURL.x, cy = CURL.y, cz = CURL.z;
            if (det > 0.01) {
              curl(x * 2.37 + 7.1, y * 2.37 + 3.3, z * 2.37 - tt * 0.5);
              cx += CURL.x * det * 0.5; cy += CURL.y * det * 0.5; cz += CURL.z * det * 0.5;
            }
            vel[i * 3] += cx * k; vel[i * 3 + 1] += cy * k; vel[i * 3 + 2] += cz * k;
          }
          break;
        }
        case 'buoyancy': {
          const lift = M('lift') * dt, base = M('base') * dt;
          for (let i = 0; i < n; i++) vel[i * 3 + 1] += base + lift * this.temp[i];
          break;
        }
        case 'vortex': {
          const cx = M('cx'), cz = M('cz'), st = M('strength') * dt, pu = M('pull') * dt, rd = Math.max(0.05, M('radius'));
          for (let i = 0; i < n; i++) {
            const dx = pos[i * 3] - cx, dz = pos[i * 3 + 2] - cz;
            const d = Math.hypot(dx, dz) + 1e-4;
            const q = d / rd, f = 1 / (1 + q * q);
            vel[i * 3] += (-dz / d * st - dx / d * pu) * f;
            vel[i * 3 + 2] += (dx / d * st - dz / d * pu) * f;
          }
          break;
        }
        case 'pointforce': {
          const cx = M('px'), cy = M('py'), cz = M('pz'), st = M('strength') * dt, rd = M('radius');
          for (let i = 0; i < n; i++) {
            const dx = cx - pos[i * 3], dy = cy - pos[i * 3 + 1], dz = cz - pos[i * 3 + 2];
            const d = Math.hypot(dx, dy, dz) + 1e-4;
            let f: number;
            if (rd > 0) { f = Math.max(0, 1 - d / rd); f *= f; } else f = 1 / (1 + d * d);
            const k = (st * f) / d;
            vel[i * 3] += dx * k; vel[i * 3 + 1] += dy * k; vel[i * 3 + 2] += dz * k;
          }
          break;
        }
        case 'wind': {
          const g = 1 + M('gust') * perlin(this.time * M('gustFreq'), 0.5, 1.7);
          const wx = M('wx') * g, wy = M('wy') * g, wz = M('wz') * g;
          const k = 1 - Math.exp(-M('influence') * dt);
          for (let i = 0; i < n; i++) {
            vel[i * 3] += (wx - vel[i * 3]) * k; vel[i * 3 + 1] += (wy - vel[i * 3 + 1]) * k; vel[i * 3 + 2] += (wz - vel[i * 3 + 2]) * k;
          }
          break;
        }
      }
    }

    // ---- integrate ----
    for (let i = 0; i < this.n; ) {
      pos[i * 3] += vel[i * 3] * dt; pos[i * 3 + 1] += vel[i * 3 + 1] * dt; pos[i * 3 + 2] += vel[i * 3 + 2] * dt;
      age[i] += dt;
      if (age[i] >= lf[i]) { this.remove(i); continue; }
      data[i * 4 + 1] += this.spin[i] * dt;
      data[i * 4 + 2] = age[i] / lf[i];
      this.temp[i] *= cool;
      data[i * 4] = this.size0[i];
      i++;
    }

    // ---- post modifiers (collision, size) ----
    for (let m = 1; m < chain.length; m++) {
      const id = chain[m].id;
      const M = (k: string) => ev.num(id, k);
      if (chain[m].type === 'ground') {
        const h = M('height'), bounce = M('bounce'), fr = 1 - M('friction') * Math.min(1, dt * 8);
        const kill = !!ev.param(id, 'kill');
        for (let i = 0; i < this.n; i++) {
          if (pos[i * 3 + 1] < h) {
            if (kill) { age[i] = lf[i] + 1; continue; }
            pos[i * 3 + 1] = h;
            if (vel[i * 3 + 1] < 0) vel[i * 3 + 1] *= -bounce;
            vel[i * 3] *= fr; vel[i * 3 + 2] *= fr;
          }
        }
      } else if (chain[m].type === 'size') {
        const a = M('start'), b = M('end'), c = M('curve');
        for (let i = 0; i < this.n; i++) {
          const u = Math.pow(data[i * 4 + 2], c);
          data[i * 4] = this.size0[i] * (a + (b - a) * u);
        }
      }
    }
  }
}
