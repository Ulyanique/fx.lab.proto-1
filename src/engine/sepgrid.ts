import type { Evaluator } from './evaluator';
import type { ChainItem } from './sim';

/**
 * Separation (soft particle–particle collisions) on a uniform grid — shared by the CPU solver and,
 * as a GLSL mirror, by the GPU solver (gpusim.ts):
 *
 * 1. Splat: every live particle adds (velocity·w, w) to the 8 cell centres around it with trilinear
 *    weights w (cells outside the domain are skipped). The grid then holds density (particles per
 *    cell) and momentum.
 * 2. Each particle samples the grid trilinearly at its position ± one cell on each axis and is pushed
 *    down the gradient of the excess density q = max(ρ / ρ₀ − 1, 0). Splatting and sampling with the
 *    same tent kernel makes a lone particle's own contribution symmetric, so it never pushes itself.
 * 3. Viscosity pulls each particle's velocity toward the grid's mean velocity (momentum / density).
 *
 * Particles only interact with particles of the same emitter, and only inside the domain box.
 */
export interface Separation {
  /** domain min corner */
  ox: number; oy: number; oz: number;
  /** cell size */
  h: number;
  res: number;
  strength: number;
  /** target density ρ₀ (particles per cell) */
  rho0: number;
  visc: number;
}

export const SEP_RES = ['16', '24', '32', '48', '64'];

/** Grid texel of cell (x, y, z) in the GPU's 2D layout: z-slices side by side → (x + z·res, y). */
export const sepTexSize = (res: number): [number, number] => [res * res, res];

/** The first Separation node of a chain (later ones are ignored, on CPU and GPU alike). */
export function separationOf(ev: Evaluator, chain: ChainItem[]): Separation | null {
  const it = chain.find((c) => c.type === 'separate');
  if (!it) return null;
  const M = (k: string) => ev.num(it.id, k);
  const res = Math.max(4, Math.min(64, Math.round(Number(ev.str(it.id, 'res')) || 32)));
  const size = Math.max(0.01, M('size'));
  const h = size / res;
  return {
    ox: M('px') - size / 2, oy: M('py') - size / 2, oz: M('pz') - size / 2, h, res,
    strength: M('strength'), rho0: Math.max(0.05, M('density')), visc: Math.max(0, M('visc')),
  };
}

/** Fill `grid` (res³ × 4: momentum xyz, density) from particles 0…n-1, each weighing `w`. */
export function splatGrid(grid: Float32Array, s: Separation, pos: Float32Array, vel: Float32Array, n: number, w = 1) {
  grid.fill(0);
  const R = s.res, inv = 1 / s.h;
  for (let i = 0; i < n; i++) {
    const ux = (pos[i * 3] - s.ox) * inv - 0.5, uy = (pos[i * 3 + 1] - s.oy) * inv - 0.5, uz = (pos[i * 3 + 2] - s.oz) * inv - 0.5;
    if (!(ux > -1 && uy > -1 && uz > -1 && ux < R && uy < R && uz < R)) continue; // NaN-safe
    const x0 = Math.floor(ux), y0 = Math.floor(uy), z0 = Math.floor(uz);
    const fx = ux - x0, fy = uy - y0, fz = uz - z0;
    const vx = vel[i * 3], vy = vel[i * 3 + 1], vz = vel[i * 3 + 2];
    for (let dz = 0; dz < 2; dz++) {
      const z = z0 + dz;
      if (z < 0 || z >= R) continue;
      const wz = (dz ? fz : 1 - fz) * w;
      for (let dy = 0; dy < 2; dy++) {
        const y = y0 + dy;
        if (y < 0 || y >= R) continue;
        const wy = (dy ? fy : 1 - fy) * wz;
        for (let dx = 0; dx < 2; dx++) {
          const x = x0 + dx;
          if (x < 0 || x >= R) continue;
          const wt = (dx ? fx : 1 - fx) * wy;
          const o = ((z * R + y) * R + x) * 4;
          grid[o] += vx * wt; grid[o + 1] += vy * wt; grid[o + 2] += vz * wt; grid[o + 3] += wt;
        }
      }
    }
  }
}

const S4 = new Float32Array(4);
/** Trilinear sample (momentum xyz, density) at a world position; cells outside the domain read 0. Result in `out`. */
export function sampleGrid(grid: Float32Array, s: Separation, x: number, y: number, z: number, out: Float32Array = S4): Float32Array {
  out[0] = out[1] = out[2] = out[3] = 0;
  const R = s.res, inv = 1 / s.h;
  const ux = (x - s.ox) * inv - 0.5, uy = (y - s.oy) * inv - 0.5, uz = (z - s.oz) * inv - 0.5;
  if (!(ux > -1 && uy > -1 && uz > -1 && ux < R && uy < R && uz < R)) return out;
  const x0 = Math.floor(ux), y0 = Math.floor(uy), z0 = Math.floor(uz);
  const fx = ux - x0, fy = uy - y0, fz = uz - z0;
  for (let dz = 0; dz < 2; dz++) {
    const zz = z0 + dz;
    if (zz < 0 || zz >= R) continue;
    const wz = dz ? fz : 1 - fz;
    for (let dy = 0; dy < 2; dy++) {
      const yy = y0 + dy;
      if (yy < 0 || yy >= R) continue;
      const wy = (dy ? fy : 1 - fy) * wz;
      for (let dx = 0; dx < 2; dx++) {
        const xx = x0 + dx;
        if (xx < 0 || xx >= R) continue;
        const wt = (dx ? fx : 1 - fx) * wy;
        const o = ((zz * R + yy) * R + xx) * 4;
        out[0] += grid[o] * wt; out[1] += grid[o + 1] * wt; out[2] += grid[o + 2] * wt; out[3] += grid[o + 3] * wt;
      }
    }
  }
  return out;
}

const T4 = new Float32Array(4);
/** Apply the separation push + viscosity to particle i's velocity for a step of dt. */
export function separate(grid: Float32Array, s: Separation, pos: Float32Array, vel: Float32Array, i: number, dt: number) {
  const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2], h = s.h, r0 = 1 / s.rho0;
  const q = (px: number, py: number, pz: number) => Math.max(sampleGrid(grid, s, px, py, pz, T4)[3] * r0 - 1, 0);
  if (s.strength !== 0) {
    // h·∇q by central differences one cell apart; push = −strength · h∇q (units of acceleration)
    const k = -s.strength * dt * 0.5;
    const gx = q(x + h, y, z) - q(x - h, y, z), gy = q(x, y + h, z) - q(x, y - h, z), gz = q(x, y, z + h) - q(x, y, z - h);
    vel[i * 3] += gx * k; vel[i * 3 + 1] += gy * k; vel[i * 3 + 2] += gz * k;
  }
  if (s.visc > 0) {
    const g = sampleGrid(grid, s, x, y, z, T4);
    if (g[3] > 1e-4) {
      const b = 1 - Math.exp(-s.visc * dt), inv = 1 / g[3];
      vel[i * 3] += (g[0] * inv - vel[i * 3]) * b;
      vel[i * 3 + 1] += (g[1] * inv - vel[i * 3 + 1]) * b;
      vel[i * 3 + 2] += (g[2] * inv - vel[i * 3 + 2]) * b;
    }
  }
}
