import { describe, expect, it } from 'vitest';
import { GpuEmitter, inRange, texSide } from '../engine/gpuemit';

describe('GpuEmitter', () => {
  const P = { rate: 60, burst: 0, delay: 0, duration: 0, life: 1 };

  it('emits rate × time particles and wraps the ring', () => {
    const e = new GpuEmitter(100);
    let total = 0;
    for (let i = 0; i < 120; i++) total += e.step(1 / 60, P).count;
    expect(total).toBe(120); // 2 s × 60/s
    expect(e.head).toBe(20);  // 120 mod 100
  });

  it('fires the burst once at delay and respects duration', () => {
    const e = new GpuEmitter(10000);
    const counts: number[] = [];
    for (let i = 0; i < 60 * 3; i++) counts.push(e.step(1 / 60, { rate: 100, burst: 500, delay: 1, duration: 1, life: 5 }).count);
    expect(counts.slice(0, 60).every((c) => c === 0)).toBe(true);
    expect(counts[60]).toBeGreaterThanOrEqual(500);
    const after = counts.slice(60).reduce((a, b) => a + b, 0);
    expect(after).toBeGreaterThanOrEqual(500 + 99);
    expect(after).toBeLessThanOrEqual(500 + 101);
    expect(counts.slice(122).every((c) => c === 0)).toBe(true);
  });

  it('never spawns more than the capacity in one step', () => {
    const e = new GpuEmitter(64);
    expect(e.step(1 / 60, { ...P, burst: 1e6 }).count).toBe(64);
  });

  it('estimates the live count', () => {
    const e = new GpuEmitter(10000);
    for (let i = 0; i < 180; i++) e.step(1 / 60, P);
    expect(e.alive()).toBeGreaterThanOrEqual(59);
    expect(e.alive()).toBeLessThanOrEqual(61);
    e.reset();
    expect(e.alive()).toBe(0);
    expect(e.head).toBe(0);
  });

  it('wrap-aware range test and texture size', () => {
    expect(inRange(98, { start: 98, count: 4 }, 100)).toBe(true);
    expect(inRange(1, { start: 98, count: 4 }, 100)).toBe(true);
    expect(inRange(2, { start: 98, count: 4 }, 100)).toBe(false);
    expect(texSide(1)).toBe(1);
    expect(texSide(1_000_000)).toBe(1000);
    expect(texSide(1_000_001)).toBe(1001);
  });
});
