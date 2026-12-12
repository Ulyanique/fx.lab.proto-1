import { describe, expect, it } from 'vitest';
import { emissionOf } from '../engine/emission';
import { OFF_DATA, OFF_POS, OFF_TEMP, STRIDE } from '../engine/simcore';

/** packed particles: [x, y, z, size, age, temp] */
function pack(ps: number[][]): Float32Array {
  const a = new Float32Array(ps.length * STRIDE);
  ps.forEach(([x, y, z, s, age, t], i) => {
    const o = i * STRIDE;
    a[o + OFF_POS] = x; a[o + OFF_POS + 1] = y; a[o + OFF_POS + 2] = z;
    a[o + OFF_DATA] = s; a[o + OFF_DATA + 2] = age; a[o + OFF_TEMP] = t;
  });
  return a;
}
// ramp: dark red at 0 → white at 1
const ramp = new Float32Array(256 * 4);
for (let i = 0; i < 256; i++) { const u = i / 255; ramp.set([0.1 + 0.9 * u, u * u, u ** 4, 1], i * 4); }
const opts = { fadeIn: 0.05, fadeOut: 0.3, hdr: 1, byHeat: true };

describe('Emit Light', () => {
  it('centre is pulled toward the hot, bright particles', () => {
    const e = emissionOf(pack([[0, 0, 0, 0.3, 0.5, 1], [2, 0, 0, 0.3, 0.5, 0.15]]), 2, ramp, opts)!;
    // the hot one sits at x = 0, the cool one at x = 2: the light stays close to the hot one
    expect(e.x).toBeGreaterThanOrEqual(0);
    expect(e.x).toBeLessThan(0.4);
  });

  it('hot = brighter and whiter; power scales with radiating area', () => {
    const hot = emissionOf(pack([[0, 1, 0, 0.3, 0.5, 1]]), 1, ramp, opts)!;
    const cool = emissionOf(pack([[0, 1, 0, 0.3, 0.5, 0.3]]), 1, ramp, opts)!;
    expect(hot.power).toBeGreaterThan(cool.power * 3);
    expect(hot.b / hot.r).toBeGreaterThan(cool.b / cool.r);
    const big = emissionOf(pack([[0, 1, 0, 0.6, 0.5, 1]]), 1, ramp, opts)!;
    expect(big.power / hot.power).toBeCloseTo(4, 5);
  });

  it('nothing while fading in at age 0 or after fading out', () => {
    expect(emissionOf(pack([[0, 0, 0, 0.3, 0, 1]]), 1, ramp, opts)).toBeNull();
    expect(emissionOf(pack([[0, 0, 0, 0.3, 1, 1]]), 1, ramp, opts)).toBeNull();
    expect(emissionOf(new Float32Array(0), 0, ramp, opts)).toBeNull();
  });
});
