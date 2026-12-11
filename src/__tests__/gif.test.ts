import { describe, expect, it } from 'vitest';
import { GifWriter, ditherBayer, gifDelay } from '../engine/gif';

/** Minimal GIF89a reader: logical size, loop extension, and per-frame (delay, size, palette size). */
function readGif(b: Uint8Array) {
  const td = new TextDecoder();
  expect(td.decode(b.subarray(0, 6))).toBe('GIF89a');
  const W = b[6] | (b[7] << 8), H = b[8] | (b[9] << 8);
  let o = 13;
  if (b[10] & 0x80) o += 3 * (2 << (b[10] & 7));
  const frames: { delay: number; w: number; h: number; colors: number }[] = [];
  let loop = false, delay = 0;
  const skipSub = () => { while (b[o]) o += b[o] + 1; o++; };
  for (;;) {
    const t = b[o++];
    if (t === 0x3b) break;
    if (t === 0x21) {
      const label = b[o++];
      if (label === 0xf9) delay = b[o + 2] | (b[o + 3] << 8);
      if (label === 0xff && td.decode(b.subarray(o + 1, o + 12)) === 'NETSCAPE2.0') loop = true;
      skipSub();
    } else if (t === 0x2c) {
      const w = b[o + 4] | (b[o + 5] << 8), h = b[o + 6] | (b[o + 7] << 8), f = b[o + 8];
      o += 9;
      const colors = f & 0x80 ? 2 << (f & 7) : 0;
      o += 3 * colors;
      o++; // LZW min code size
      skipSub();
      frames.push({ delay, w, h, colors });
    } else throw new Error('bad block ' + t);
  }
  return { W, H, loop, frames };
}

describe('GIF export', () => {
  it('delays stay on the exact timeline at any frame rate', () => {
    for (const fps of [10, 12, 15, 20, 24, 25, 30, 50]) {
      let sum = 0;
      for (let i = 0; i < fps * 3; i++) {
        const d = gifDelay(i, fps);
        expect(d).toBeGreaterThanOrEqual(2); // browsers bump < 2/100 s to 1/10 s
        sum += d;
      }
      expect(sum).toBe(300); // 3 s exactly
    }
    expect([0, 1, 2, 3, 4, 5].map((i) => gifDelay(i, 15))).toEqual([7, 6, 7, 7, 6, 7]);
  });

  it('ordered dither: bounded, deterministic, zero-mean over a tile', () => {
    const W = 8, H = 8, a = new Uint8Array(W * H * 4).fill(128);
    ditherBayer(a, W, 16);
    const b = new Uint8Array(W * H * 4).fill(128);
    ditherBayer(b, W, 16);
    expect(a).toEqual(b);
    let sum = 0;
    for (let p = 0; p < W * H; p++) { const v = a[p * 4]; expect(Math.abs(v - 128)).toBeLessThanOrEqual(8); sum += v - 128; expect(a[p * 4 + 3]).toBe(128); }
    expect(Math.abs(sum / (W * H))).toBeLessThan(1);
    const c = new Uint8Array(16).fill(250); // clamps at 255
    ditherBayer(c, 2, 64);
    for (const v of c) expect(v).toBeLessThanOrEqual(255);
  });

  it('writes a looping GIF89a with one palette and delay per frame', () => {
    const W = 24, H = 10, g = new GifWriter(W, H, 15, { dither: 14 });
    for (let f = 0; f < 5; f++) {
      const px = new Uint8ClampedArray(W * H * 4);
      for (let i = 0; i < W * H; i++) { px[i * 4] = (i * 7 + f * 40) & 255; px[i * 4 + 1] = (i * 3) & 255; px[i * 4 + 2] = f * 50; px[i * 4 + 3] = 255; }
      g.add(px);
    }
    expect(g.frames).toBe(5);
    const gif = readGif(g.finish());
    expect([gif.W, gif.H]).toEqual([W, H]);
    expect(gif.loop).toBe(true);
    expect(gif.frames.map((f) => f.delay)).toEqual([7, 6, 7, 7, 6]);
    for (const f of gif.frames) expect([f.w, f.h]).toEqual([W, H]);
    expect(() => g.add(new Uint8Array(10))).toThrow(/size/);
  });
});
