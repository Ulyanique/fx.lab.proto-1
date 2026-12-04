// ---------- 3D improved Perlin noise (CPU) ----------
/** Permutation table, shared with the GPU solver (uploaded as a 512×1 texture). */
export const perm = new Uint8Array(512);
(function init() {
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  let s = 1337;
  for (let i = 255; i > 0; i--) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const j = s % (i + 1);
    const t = p[i]; p[i] = p[j]; p[j] = t;
  }
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
})();

const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
function grad(h: number, x: number, y: number, z: number) {
  h &= 15;
  const u = h < 8 ? x : y;
  const v = h < 4 ? y : h === 12 || h === 14 ? x : z;
  return ((h & 1) === 0 ? u : -u) + ((h & 2) === 0 ? v : -v);
}

export function perlin(x: number, y: number, z: number): number {
  const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
  const X = fx & 255, Y = fy & 255, Z = fz & 255;
  x -= fx; y -= fy; z -= fz;
  const u = fade(x), v = fade(y), w = fade(z);
  const A = perm[X] + Y, AA = perm[A] + Z, AB = perm[A + 1] + Z;
  const Bq = perm[X + 1] + Y, BA = perm[Bq] + Z, BB = perm[Bq + 1] + Z;
  const l = (a: number, b: number, t: number) => a + t * (b - a);
  return l(
    l(l(grad(perm[AA], x, y, z), grad(perm[BA], x - 1, y, z), u), l(grad(perm[AB], x, y - 1, z), grad(perm[BB], x - 1, y - 1, z), u), v),
    l(l(grad(perm[AA + 1], x, y, z - 1), grad(perm[BA + 1], x - 1, y, z - 1), u), l(grad(perm[AB + 1], x, y - 1, z - 1), grad(perm[BB + 1], x - 1, y - 1, z - 1), u), v),
    w,
  );
}

/** curl of a 3-component noise potential, result in CURL */
export const CURL = { x: 0, y: 0, z: 0 };
const E = 0.08;
export function curl(x: number, y: number, z: number) {
  const p1 = (a: number, b: number, c: number) => perlin(a, b, c);
  const p2 = (a: number, b: number, c: number) => perlin(a + 31.416, b + 47.853, c + 12.793);
  const p3 = (a: number, b: number, c: number) => perlin(a - 17.2, b + 8.43, c + 53.1);
  const b1 = p1(x, y, z), b2 = p2(x, y, z), b3 = p3(x, y, z);
  const i = 1 / E;
  CURL.x = (p3(x, y + E, z) - b3 - (p2(x, y, z + E) - b2)) * i;
  CURL.y = (p1(x, y, z + E) - b1 - (p3(x + E, y, z) - b3)) * i;
  CURL.z = (p2(x + E, y, z) - b2 - (p1(x, y + E, z) - b1)) * i;
}

/** 32-bit integer hash (lowbias32). Mirrored in the GPU solver's GLSL — keep them identical. */
export function hash32(x: number): number {
  x ^= x >>> 16; x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15; x = Math.imul(x, 0x846ca68b);
  x ^= x >>> 16;
  return x >>> 0;
}

/** Emitter seed → the key that particle RNG streams are derived from (the GPU gets it as a uniform). */
export const seedKey = (seed: number) => hash32(Math.imul(seed >>> 0, 0x9e3779b1) >>> 0);

/**
 * Per-particle random stream: particle #serial of an emitter draws the same numbers on the CPU and the GPU,
 * however the emission is split into steps. State is a uint32; `next()` returns [0, 1) with 24-bit resolution.
 */
export class ParticleRng {
  s = 0;
  start(key: number, serial: number) { this.s = hash32((Math.imul(serial >>> 0, 747796405) ^ key) >>> 0); }
  next = () => { this.s = hash32((this.s + 0x9e3779b9) >>> 0); return (this.s >>> 8) / 16777216; };
}

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- tileable 2D noise texture (RGBA) ----------
function gradGrid(period: number, rnd: () => number) {
  const g = new Float32Array(period * period * 2);
  for (let i = 0; i < period * period; i++) {
    const a = rnd() * Math.PI * 2;
    g[i * 2] = Math.cos(a);
    g[i * 2 + 1] = Math.sin(a);
  }
  return g;
}

function pnoise2(x: number, y: number, period: number, g: Float32Array) {
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  const ix0 = ((x0 % period) + period) % period, iy0 = ((y0 % period) + period) % period;
  const ix1 = (ix0 + 1) % period, iy1 = (iy0 + 1) % period;
  const d = (ix: number, iy: number, dx: number, dy: number) => {
    const k = (iy * period + ix) * 2;
    return g[k] * dx + g[k + 1] * dy;
  };
  const u = fade(fx), v = fade(fy);
  const a = d(ix0, iy0, fx, fy), b = d(ix1, iy0, fx - 1, fy);
  const c = d(ix0, iy1, fx, fy - 1), e = d(ix1, iy1, fx - 1, fy - 1);
  return (a + u * (b - a)) * (1 - v) + (c + u * (e - c)) * v;
}

function fbmField(size: number, basePeriod: number, octaves: number, gain: number, seed: number, mode: 'n' | 'abs') {
  const rnd = mulberry32(seed);
  const out = new Float32Array(size * size);
  for (let o = 0; o < octaves; o++) {
    const period = basePeriod * (1 << o);
    const g = gradGrid(period, rnd);
    const amp = Math.pow(gain, o);
    const sc = period / size;
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        let n = pnoise2(x * sc, y * sc, period, g);
        if (mode === 'abs') n = Math.abs(n) * 2 - 0.5;
        out[y * size + x] += n * amp;
      }
  }
  return out;
}

function worleyField(size: number, cells: number, seed: number) {
  const rnd = mulberry32(seed);
  const pts = new Float32Array(cells * cells * 2);
  for (let i = 0; i < cells * cells; i++) {
    pts[i * 2] = rnd();
    pts[i * 2 + 1] = rnd();
  }
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const px = (x / size) * cells, py = (y / size) * cells;
      const cx = Math.floor(px), cy = Math.floor(py);
      let best = 9;
      for (let j = -1; j <= 1; j++)
        for (let i = -1; i <= 1; i++) {
          const nx = cx + i, ny = cy + j;
          const wx = ((nx % cells) + cells) % cells, wy = ((ny % cells) + cells) % cells;
          const k = (wy * cells + wx) * 2;
          const dx = nx + pts[k] - px, dy = ny + pts[k + 1] - py;
          const dd = dx * dx + dy * dy;
          if (dd < best) best = dd;
        }
      out[y * size + x] = 1 - Math.min(1, Math.sqrt(best) * 1.1);
    }
  return out;
}

function blur(a: Float32Array, size: number, r: number) {
  const tmp = new Float32Array(a.length);
  const k = 1 / (2 * r + 1);
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        let s = 0;
        for (let i = -r; i <= r; i++) s += a[y * size + ((x + i + size) % size)];
        tmp[y * size + x] = s * k;
      }
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        let s = 0;
        for (let i = -r; i <= r; i++) s += tmp[((y + i + size) % size) * size + x];
        a[y * size + x] = s * k;
      }
  }
  return a;
}

function normalize(a: Float32Array) {
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < a.length; i++) { if (a[i] < mn) mn = a[i]; if (a[i] > mx) mx = a[i]; }
  const k = 1 / (mx - mn || 1);
  for (let i = 0; i < a.length; i++) a[i] = (a[i] - mn) * k;
  return a;
}

export interface NoiseTile { size: number; data: Uint8Array; fields: Float32Array[] }

let cached: NoiseTile | null = null;
/** R: fbm  G: fbm (decorrelated, for warp)  B: puffy billows  A: wispy turbulence */
export function getNoiseTile(): NoiseTile {
  if (cached) return cached;
  const size = 512;
  const r = normalize(fbmField(size, 4, 6, 0.5, 11, 'n'));
  const g = normalize(fbmField(size, 4, 5, 0.5, 23, 'n'));
  const w1 = blur(worleyField(size, 6, 5), size, 7), w2 = blur(worleyField(size, 12, 9), size, 4);
  const pf = normalize(fbmField(size, 3, 5, 0.55, 37, 'n'));
  const b = new Float32Array(size * size);
  for (let i = 0; i < b.length; i++) b[i] = w1[i] * 0.45 + w2[i] * 0.2 + pf[i] * 0.55;
  normalize(b);
  const a = normalize(blur(fbmField(size, 5, 6, 0.55, 51, 'abs'), size, 2));
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    data[i * 4] = Math.round(r[i] * 255);
    data[i * 4 + 1] = Math.round(g[i] * 255);
    data[i * 4 + 2] = Math.round(b[i] * 255);
    data[i * 4 + 3] = Math.round(a[i] * 255);
  }
  cached = { size, data, fields: [r, g, b, a] };
  return cached;
}
