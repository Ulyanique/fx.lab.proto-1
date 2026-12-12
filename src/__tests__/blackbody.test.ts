import { describe, expect, it } from 'vitest';
import { BB_COLD, blackbodyChroma, blackbodyRamp, blackbodyXYZ, cie } from '../engine/blackbody';
import { DEFS, defaultParams } from '../engine/defs';

const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

describe('blackbody incandescence', () => {
  it('CIE fit peaks where it should (ȳ ≈ 1 near 555 nm)', () => {
    let best = 0, at = 0;
    for (let nm = 400; nm <= 700; nm++) { const y = cie(nm)[1]; if (y > best) { best = y; at = nm; } }
    expect(at).toBeGreaterThan(545);
    expect(at).toBeLessThan(570);
    expect(best).toBeCloseTo(1, 1);
  });

  it('chromaticity follows the Planckian locus (x, y) at known points', () => {
    const xy = (T: number) => { const [X, Y, Z] = blackbodyXYZ(T); return [X / (X + Y + Z), Y / (X + Y + Z)]; };
    // CIE 1931 reference: 2000 K (0.5267, 0.4133), 6500 K (0.3135, 0.3237)
    const [x2, y2] = xy(2000), [x6, y6] = xy(6500);
    expect(Math.abs(x2 - 0.5267)).toBeLessThan(0.01);
    expect(Math.abs(y2 - 0.4133)).toBeLessThan(0.01);
    expect(Math.abs(x6 - 0.3135)).toBeLessThan(0.01);
    expect(Math.abs(y6 - 0.3237)).toBeLessThan(0.01);
  });

  it('cool is red, hot is near white; colour is normalised to luminance 1', () => {
    const [r1, g1, b1] = blackbodyChroma(1000);
    expect(r1).toBeGreaterThan(g1 * 2);
    expect(b1).toBeLessThan(0.01);
    const [r6, g6, b6] = blackbodyChroma(6500);
    expect(Math.abs(r6 - g6)).toBeLessThan(0.25);
    expect(Math.abs(b6 - g6)).toBeLessThan(0.3);
    for (const T of [900, 1500, 2500, 4000]) expect(lum(...blackbodyChroma(T))).toBeCloseTo(1, 1);
  });

  it('ramp: black at heat 0, luminance 1 at heat 1, brighter and yellower as it heats', () => {
    const r = blackbodyRamp(1900, 64);
    const at = (i: number) => [r[i * 4], r[i * 4 + 1], r[i * 4 + 2]] as [number, number, number];
    expect(lum(...at(0))).toBeLessThan(0.02);
    expect(lum(...at(63))).toBeCloseTo(1, 1);
    let prevL = -1, prevGR = -1;
    for (let i = 4; i < 64; i += 4) {
      const c = at(i), L = lum(...c), gr = c[1] / c[0];
      expect(L).toBeGreaterThan(prevL);
      expect(gr).toBeGreaterThan(prevGR);
      prevL = L; prevGR = gr;
    }
    expect(BB_COLD).toBeLessThan(800); // starts below the Draper point
  });
});

describe('material params', () => {
  it('render and output defaults include the new material controls', () => {
    const r = defaultParams('render'), o = defaultParams('output');
    expect(r.shadow).toBe(1);
    expect(r.scatter).toBe(0.35);
    expect(r.haze).toBe(0);
    expect(r.kelvin).toBe(1900);
    expect(o.toneMap).toBe('ACES');
    const src = DEFS.render.params.find((p) => p.key === 'rampSrc');
    expect(src?.options).toContain('Blackbody');
  });
});
