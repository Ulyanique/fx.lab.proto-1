import { GIFEncoder, applyPalette, quantize } from 'gifenc';

/** Fastest frame rate a GIF plays reliably: browsers bump delays under 2/100 s to 1/10 s. */
export const GIF_MAX_FPS = 50;

/**
 * Per-frame delays in 1/100 s (the GIF unit) whose running sum stays on the exact timeline, so 15 or 30 fps don't
 * drift: frame i lasts round((i+1)·100/fps) − round(i·100/fps), e.g. 15 fps → 7, 6, 7, 7, 6, 7, …
 */
export function gifDelay(i: number, fps: number): number {
  const f = Math.min(GIF_MAX_FPS, Math.max(1, fps));
  return Math.round(((i + 1) * 100) / f) - Math.round((i * 100) / f);
}

const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
/**
 * Ordered (4×4 Bayer) dither, in place: adds a fixed per-pixel offset of up to ±amp/2 to RGB. Spreads the 256-colour
 * palette's steps into a fine pattern instead of visible bands in soft glows; deterministic, so static areas compress.
 */
export function ditherBayer(rgba: Uint8Array | Uint8ClampedArray, width: number, amp: number) {
  if (!(amp > 0)) return;
  const n = rgba.length >> 2;
  for (let p = 0, x = 0, y = 0; p < n; p++) {
    const d = ((BAYER4[(y & 3) * 4 + (x & 3)] + 0.5) / 16 - 0.5) * amp;
    const o = p * 4;
    for (let k = 0; k < 3; k++) {
      const v = rgba[o + k] + d;
      rgba[o + k] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    if (++x === width) { x = 0; y++; }
  }
}

export interface GifOptions {
  /** ordered-dither strength in 0…255 levels (0 = off) */
  dither?: number;
}

/** Streams RGBA frames into an endlessly looping GIF89a, one 256-colour palette per frame (from the undithered frame). */
export class GifWriter {
  private enc = GIFEncoder();
  private n = 0;
  constructor(readonly width: number, readonly height: number, readonly fps: number, private opts: GifOptions = {}) {}

  /** Add one frame (width × height × 4 bytes). The buffer may be modified (dither). */
  add(rgba: Uint8Array | Uint8ClampedArray) {
    if (rgba.length !== this.width * this.height * 4) throw new Error('GIF frame size mismatch');
    const palette = quantize(rgba, 256, { format: 'rgb565' });
    ditherBayer(rgba, this.width, this.opts.dither ?? 0);
    const index = applyPalette(rgba, palette, 'rgb565');
    // gifenc takes milliseconds and stores round(ms / 10)
    this.enc.writeFrame(index, this.width, this.height, { palette, delay: gifDelay(this.n, this.fps) * 10, repeat: 0 });
    this.n++;
  }

  get frames() { return this.n; }

  finish(): Uint8Array {
    this.enc.finish();
    return this.enc.bytes();
  }
}
