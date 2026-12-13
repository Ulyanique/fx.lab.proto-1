import { OFF_DATA, OFF_TEMP, STRIDE } from './simcore';

export const LUMA = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Light given off by a layer this frame. */
export interface Emission { x: number; y: number; z: number; r: number; g: number; b: number; power: number }

/**
 * Emission of packed CPU particles (STRIDE layout) with colour ramp `R` (RGBA floats): brightness-weighted centre,
 * mean radiated colour, and power Σ fade·size²·(1 + hdr·heat)·luminance (before the Emit Light / intensity scale).
 */
export function emissionOf(a: Float32Array, n: number, R: Float32Array, o: { fadeIn: number; fadeOut: number; hdr: number; byHeat: boolean }): Emission | null {
  const nR = R.length / 4, fi = Math.max(o.fadeIn, 1e-3), fo = o.fadeOut;
  let sx = 0, sy = 0, sz = 0, sr = 0, sg = 0, sb = 0, sw = 0;
  for (let i = 0, p = 0; i < n; i++, p += STRIDE) {
    const s = a[p + OFF_DATA], age = a[p + OFF_DATA + 2], temp = a[p + OFF_TEMP];
    const fade = Math.min(1, age / fi) * (age > 1 - fo ? Math.max(0, (1 - age) / Math.max(fo, 1e-3)) : 1);
    const heat = Math.max(0, temp * (1 - 0.5 * age));
    const c = Math.min(nR - 1, Math.max(0, Math.round((o.byHeat ? heat : age) * (nR - 1)))) * 4;
    const w = fade * s * s * (1 + o.hdr * heat);
    if (!(w > 0)) continue;
    const lum = LUMA(R[c], R[c + 1], R[c + 2]);
    sx += a[p] * w * lum; sy += a[p + 1] * w * lum; sz += a[p + 2] * w * lum;
    sr += R[c] * w; sg += R[c + 1] * w; sb += R[c + 2] * w;
    sw += w;
  }
  if (!(sw > 0)) return null;
  const lw = LUMA(sr, sg, sb);
  if (!(lw > 0)) return null;
  return { x: sx / lw, y: sy / lw, z: sz / lw, r: sr / sw, g: sg / sw, b: sb / sw, power: lw };
}
