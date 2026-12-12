/**
 * Physically based incandescence: the colour and relative brightness of a black body at temperature T,
 * from Planck's law integrated against the CIE 1931 colour-matching functions (analytic multi-lobe fit,
 * Wyman, Sloan & Shirley 2013) and converted to linear sRGB (D65).
 */

const lobe = (x: number, mu: number, s1: number, s2: number) => {
  const t = (x - mu) / (x < mu ? s1 : s2);
  return Math.exp(-0.5 * t * t);
};
/** CIE 1931 2° observer x̄ ȳ z̄ at wavelength `nm` */
export function cie(nm: number): [number, number, number] {
  return [
    1.056 * lobe(nm, 599.8, 37.9, 31.0) + 0.362 * lobe(nm, 442.0, 16.0, 26.7) - 0.065 * lobe(nm, 501.1, 20.4, 26.2),
    0.821 * lobe(nm, 568.8, 46.9, 40.5) + 0.286 * lobe(nm, 530.9, 16.3, 31.1),
    1.217 * lobe(nm, 437.0, 11.8, 36.0) + 0.681 * lobe(nm, 459.0, 26.0, 13.8),
  ];
}

/** spectral radiance of a black body (arbitrary units), wavelength in nm, temperature in K */
export function planck(nm: number, T: number): number {
  const c2 = 1.4388e7; // second radiation constant, nm·K
  return 1 / (Math.pow(nm * 1e-3, 5) * Math.expm1(c2 / (nm * T)));
}

/** XYZ of a black body at T (same arbitrary units as `planck`) */
export function blackbodyXYZ(T: number): [number, number, number] {
  let X = 0, Y = 0, Z = 0;
  for (let nm = 380; nm <= 780; nm += 5) {
    const b = planck(nm, T), [x, y, z] = cie(nm);
    X += b * x; Y += b * y; Z += b * z;
  }
  return [X, Y, Z];
}

/** linear sRGB (D65) of a black body at T, scaled to luminance 1; out-of-gamut parts clipped to 0 */
export function blackbodyChroma(T: number): [number, number, number] {
  const [X, Y, Z] = blackbodyXYZ(T);
  const r = 3.2406 * X - 1.5372 * Y - 0.4986 * Z;
  const g = -0.9689 * X + 1.8758 * Y + 0.0415 * Z;
  const b = 0.0557 * X - 0.204 * Y + 1.057 * Z;
  const k = 1 / Math.max(Y, 1e-30);
  return [Math.max(r * k, 0), Math.max(g * k, 0), Math.max(b * k, 0)];
}

/** coldest temperature of the ramp (heat 0): below the Draper point (~798 K) nothing visible glows */
export const BB_COLD = 700;
/**
 * Perceptual compression of the luminance ratio. Real incandescence spans several orders of magnitude between
 * a flame's tips and its core (Y ∝ e^(−25 900 K / T) around 555 nm); the exponent keeps that ordering and the
 * colour shift but fits the range into what bloom and the tone mapper can show.
 */
export const BB_GAMMA = 0.4;

/**
 * 256-entry ramp, heat 0…1 → T = BB_COLD…kelvin: colour from blackbodyChroma, brightness (Y / Y(kelvin))^BB_GAMMA,
 * so heat 1 has luminance 1. RGBA floats.
 */
export function blackbodyRamp(kelvin: number, n = 256): Float32Array {
  const hot = Math.max(kelvin, BB_COLD + 100);
  const Yhot = blackbodyXYZ(hot)[1];
  const out = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const T = BB_COLD + ((hot - BB_COLD) * i) / (n - 1);
    const c = blackbodyChroma(T);
    const L = Math.pow(blackbodyXYZ(T)[1] / Yhot, BB_GAMMA);
    out[i * 4] = c[0] * L; out[i * 4 + 1] = c[1] * L; out[i * 4 + 2] = c[2] * L; out[i * 4 + 3] = 1;
  }
  return out;
}
