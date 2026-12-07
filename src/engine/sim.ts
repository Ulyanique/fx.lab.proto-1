import { CURL, ParticleRng, curl, perlin, seedKey } from './noise';
import type { Evaluator } from './evaluator';
import { sdfAt, sdfNormal, type Sdf } from './meshsdf';

export interface ChainItem { id: string; type: string }

const TAU = Math.PI * 2;

/** Collider node, resolved for one step. Sphere radius is `hx`; box half-extents are hx/hy/hz; mesh size is `hx`. */
export interface Collider {
  box: boolean; inside: boolean; kill: boolean;
  /** shape = Mesh: `sdf` is the baked SDF of the normalized mesh (null if the mesh is missing) */
  mesh?: boolean; sdf?: Sdf | null;
  cx: number; cy: number; cz: number; hx: number; hy: number; hz: number;
  bounce: number;
  /** tangential velocity factor after a hit: 1 − friction·min(1, 8·dt) (same as Ground) */
  fr: number;
  /** box/mesh orientation as a unit quaternion (Euler XYZ like three.js); identity for spheres */
  ox: number; oy: number; oz: number; ow: number;
}

/** Unit quaternion from Euler angles in degrees, XYZ order (same as THREE.Euler/Quaternion). */
export function quatXYZ(rx: number, ry: number, rz: number): [number, number, number, number] {
  const d = Math.PI / 360;
  const c1 = Math.cos(rx * d), c2 = Math.cos(ry * d), c3 = Math.cos(rz * d);
  const s1 = Math.sin(rx * d), s2 = Math.sin(ry * d), s3 = Math.sin(rz * d);
  return [
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 + s1 * s2 * c3,
    c1 * c2 * c3 - s1 * s2 * s3,
  ];
}

const QV = new Float64Array(3);
/** QV = rotate (x, y, z) by quaternion (qx, qy, qz, qw): v + 2w(u×v) + 2u×(u×v). */
function qrot(qx: number, qy: number, qz: number, qw: number, x: number, y: number, z: number) {
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  QV[0] = x + qw * tx + (qy * tz - qz * ty);
  QV[1] = y + qw * ty + (qz * tx - qx * tz);
  QV[2] = z + qw * tz + (qx * ty - qy * tx);
}

export function colliderOf(ev: Evaluator, id: string, dt: number): Collider {
  const M = (k: string) => ev.num(id, k);
  const shape = ev.str(id, 'shape'), box = shape === 'Box', mesh = shape === 'Mesh';
  const [ox, oy, oz, ow] = box || mesh ? quatXYZ(M('rx'), M('ry'), M('rz')) : [0, 0, 0, 1];
  return {
    ox, oy, oz, ow,
    box, inside: ev.str(id, 'mode') === 'Inside', kill: !!ev.param(id, 'kill'),
    mesh, sdf: mesh ? ev.sdf(id) : null,
    cx: M('px'), cy: M('py'), cz: M('pz'),
    hx: box ? M('sx') / 2 : mesh ? M('size') : M('radius'), hy: box ? M('sy') / 2 : 0, hz: box ? M('sz') / 2 : 0,
    bounce: M('bounce'), fr: 1 - M('friction') * Math.min(1, dt * 8),
  };
}

/**
 * Resolve particle `i` against a collider, in place (pos/vel are xyz-interleaved). Returns true on contact.
 * Mirrored by `collide()` in the GPU solver (gpusim.ts) — keep the two in sync.
 */
const BOX_SCRATCH = new Float64Array(9);
export function collide(pos: Float32Array, vel: Float32Array, i: number, c: Collider): boolean {
  const o = i * 3;
  const qx = pos[o] - c.cx, qy = pos[o + 1] - c.cy, qz = pos[o + 2] - c.cz;
  if (c.mesh) return c.sdf ? collideMesh(pos, vel, o, qx, qy, qz, c, c.sdf) : false; // missing mesh: no-op
  if (!c.box) {
    const r = c.hx, l = Math.hypot(qx, qy, qz);
    if (c.inside ? l <= r : l >= r) return false;
    let nx = 0, ny = 1, nz = 0;
    if (l > 1e-6) { nx = qx / l; ny = qy / l; nz = qz / l; }
    pos[o] = c.cx + nx * r; pos[o + 1] = c.cy + ny * r; pos[o + 2] = c.cz + nz * r;
    if (c.inside) { nx = -nx; ny = -ny; nz = -nz; } // normal points to the allowed side
    const vn = vel[o] * nx + vel[o + 1] * ny + vel[o + 2] * nz;
    const tx = vel[o] - nx * vn, ty = vel[o + 1] - ny * vn, tz = vel[o + 2] - nz * vn;
    const vn2 = vn < 0 ? -vn * c.bounce : vn;
    vel[o] = nx * vn2 + tx * c.fr; vel[o + 1] = ny * vn2 + ty * c.fr; vel[o + 2] = nz * vn2 + tz * c.fr;
    return true;
  }
  // box: work in its local frame (rotate by the inverse orientation), then rotate the result back
  const S = BOX_SCRATCH, h = 3, lv = 6; // S[0..2] local position, S[3..5] half-extents, S[6..8] local velocity
  qrot(-c.ox, -c.oy, -c.oz, c.ow, qx, qy, qz); S[0] = QV[0]; S[1] = QV[1]; S[2] = QV[2];
  S[3] = c.hx; S[4] = c.hy; S[5] = c.hz;
  let hit = 0; // bitmask of axes that hit a wall
  if (!c.inside) {
    if (Math.abs(S[0]) >= c.hx || Math.abs(S[1]) >= c.hy || Math.abs(S[2]) >= c.hz) return false;
    qrot(-c.ox, -c.oy, -c.oz, c.ow, vel[o], vel[o + 1], vel[o + 2]); S[6] = QV[0]; S[7] = QV[1]; S[8] = QV[2];
    // push out through the nearest face
    let a = 0, best = S[h] - Math.abs(S[0]);
    for (let k = 1; k < 3; k++) { const e = S[h + k] - Math.abs(S[k]); if (e < best) { best = e; a = k; } }
    const sg = S[a] < 0 ? -1 : 1;
    S[a] = sg * S[h + a];
    if (S[lv + a] * sg < 0) S[lv + a] *= -c.bounce;
    hit = 7 & ~(1 << a); // friction on the two tangential axes
    for (let k = 0; k < 3; k++) if (hit & (1 << k)) S[lv + k] *= c.fr;
  } else {
    for (let k = 0; k < 3; k++) if (Math.abs(S[k]) > S[h + k]) hit |= 1 << k;
    if (!hit) return false;
    qrot(-c.ox, -c.oy, -c.oz, c.ow, vel[o], vel[o + 1], vel[o + 2]); S[6] = QV[0]; S[7] = QV[1]; S[8] = QV[2];
    for (let k = 0; k < 3; k++) {
      if (hit & (1 << k)) {
        const sg = S[k] < 0 ? -1 : 1;
        S[k] = sg * S[h + k];
        if (S[lv + k] * sg > 0) S[lv + k] *= -c.bounce;
      } else S[lv + k] *= c.fr;
    }
  }
  qrot(c.ox, c.oy, c.oz, c.ow, S[0], S[1], S[2]);
  pos[o] = c.cx + QV[0]; pos[o + 1] = c.cy + QV[1]; pos[o + 2] = c.cz + QV[2];
  qrot(c.ox, c.oy, c.oz, c.ow, S[6], S[7], S[8]);
  vel[o] = QV[0]; vel[o + 1] = QV[1]; vel[o + 2] = QV[2];
  return true;
}

const MN = new Float64Array(3);
/**
 * Mesh collider: the particle in normalized mesh space is q = R⁻¹(p − c) / size; d = size · sdf(q).
 * Penetrating (d < 0 outside-mode, d > 0 inside-mode) → project onto the surface along the SDF gradient
 * and reflect the normal velocity like the sphere. Mirrored by `collideMesh` in gpusim.ts.
 */
function collideMesh(pos: Float32Array, vel: Float32Array, o: number, qx: number, qy: number, qz: number, c: Collider, sdf: Sdf): boolean {
  const s = c.hx;
  if (!(s > 0)) return false;
  qrot(-c.ox, -c.oy, -c.oz, c.ow, qx, qy, qz);
  let lx = QV[0] / s, ly = QV[1] / s, lz = QV[2] / s;
  const d = sdfAt(sdf, lx, ly, lz) * s;
  if (c.inside ? d <= 0 : d >= 0) return false;
  sdfNormal(sdf, lx, ly, lz, MN);
  let nx = MN[0], ny = MN[1], nz = MN[2];
  lx -= (nx * d) / s; ly -= (ny * d) / s; lz -= (nz * d) / s;
  if (c.inside) { nx = -nx; ny = -ny; nz = -nz; } // normal points to the allowed side
  qrot(-c.ox, -c.oy, -c.oz, c.ow, vel[o], vel[o + 1], vel[o + 2]);
  const vx = QV[0], vy = QV[1], vz = QV[2];
  const vn = vx * nx + vy * ny + vz * nz;
  const tx = vx - nx * vn, ty = vy - ny * vn, tz = vz - nz * vn;
  const vn2 = vn < 0 ? -vn * c.bounce : vn;
  const wx = nx * vn2 + tx * c.fr, wy = ny * vn2 + ty * c.fr, wz = nz * vn2 + tz * c.fr;
  qrot(c.ox, c.oy, c.oz, c.ow, lx * s, ly * s, lz * s);
  pos[o] = c.cx + QV[0]; pos[o + 1] = c.cy + QV[1]; pos[o + 2] = c.cz + QV[2];
  qrot(c.ox, c.oy, c.oz, c.ow, wx, wy, wz);
  vel[o] = QV[0]; vel[o + 1] = QV[1]; vel[o + 2] = QV[2];
  return true;
}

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
  /** particles emitted so far: particle #serial draws from its own random stream (same as on the GPU) */
  private serial = 0;
  private key: number;
  private prng = new ParticleRng();

  constructor(public cap: number, seed: number) {
    this.pos = new Float32Array(cap * 3);
    this.vel = new Float32Array(cap * 3);
    this.data = new Float32Array(cap * 4);
    this.temp = new Float32Array(cap);
    this.age = new Float32Array(cap);
    this.life = new Float32Array(cap);
    this.size0 = new Float32Array(cap);
    this.spin = new Float32Array(cap);
    this.key = seedKey(seed);
  }

  reset() {
    this.n = 0;
    this.time = 0;
    this.acc = 0;
    this.burstDone = false;
    this.serial = 0;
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
    const r = this.prng.next;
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

    // Draw order must match the GPU spawn code in gpusim.ts exactly.
    const spawn = (jitter: number) => {
      const serial = this.serial;
      this.serial = (serial + 1) >>> 0;
      if (this.n >= this.cap) return;
      const i = this.n++;
      this.prng.start(this.key, serial);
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
      this.data[i * 4] = this.size0[i];
      this.data[i * 4 + 1] = r() * TAU * randRot;
      this.temp[i] = Math.max(0, temp * (1 + tempVar * (r() * 2 - 1)));
      this.data[i * 4 + 2] = 0;
      this.data[i * 4 + 3] = r();
      // spin direction/rate from the stored seed, in float32 like the shader: fract(seed · 7919.123)
      const q = Math.fround(this.data[i * 4 + 3] * Math.fround(7919.123));
      this.spin[i] = spin * ((q - Math.floor(q)) * 2 - 1);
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
    let killed = false;
    for (let m = 1; m < chain.length; m++) {
      const id = chain[m].id;
      const M = (k: string) => ev.num(id, k);
      if (chain[m].type === 'ground') {
        const h = M('height'), bounce = M('bounce'), fr = 1 - M('friction') * Math.min(1, dt * 8);
        const kill = !!ev.param(id, 'kill');
        for (let i = 0; i < this.n; i++) {
          if (pos[i * 3 + 1] < h) {
            if (kill) { age[i] = lf[i] + 1; killed = true; continue; }
            pos[i * 3 + 1] = h;
            if (vel[i * 3 + 1] < 0) vel[i * 3 + 1] *= -bounce;
            vel[i * 3] *= fr; vel[i * 3 + 2] *= fr;
          }
        }
      } else if (chain[m].type === 'collider') {
        const c = colliderOf(ev, id, dt);
        for (let i = 0; i < this.n; i++) {
          if (age[i] >= lf[i]) continue; // already killed by an earlier collider this step
          if (collide(pos, vel, i, c) && c.kill) { age[i] = lf[i] + 1; killed = true; }
        }
      } else if (chain[m].type === 'size') {
        const a = M('start'), b = M('end'), c = M('curve');
        for (let i = 0; i < this.n; i++) {
          const u = Math.pow(data[i * 4 + 2], c);
          data[i * 4] = this.size0[i] * (a + (b - a) * u);
        }
      }
    }
    // killed on contact → gone this frame (like the GPU solver), not one frame later
    if (killed) for (let i = 0; i < this.n; ) { if (age[i] >= lf[i]) this.remove(i); else i++; }
  }
}
