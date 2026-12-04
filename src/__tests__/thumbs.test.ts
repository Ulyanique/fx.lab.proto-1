import { describe, expect, it } from 'vitest';
import { PRESETS, clone } from '../engine/presets';
import { graphHash, thumbTime, THUMB_T, THUMB_T_BURST } from '../ui/thumbs';

describe('thumbnails', () => {
  it('hash ignores the name but tracks every edit', () => {
    const a = clone(PRESETS.Campfire), b = clone(PRESETS.Campfire);
    b.name = 'renamed';
    expect(graphHash(b)).toBe(graphHash(a));
    b.nodes[0].params.rate = Number(b.nodes[0].params.rate) + 1;
    expect(graphHash(b)).not.toBe(graphHash(a));
    expect(new Set(Object.values(PRESETS).map(graphHash)).size).toBe(Object.keys(PRESETS).length);
  });

  it('shoots continuous effects later than one-shot bursts, within the loop', () => {
    expect(thumbTime(PRESETS.Campfire)).toBe(THUMB_T);
    expect(thumbTime(PRESETS.Explosion)).toBe(THUMB_T_BURST);
    const g = clone(PRESETS.Campfire);
    g.nodes.find((n) => n.type === 'output')!.params.loop = 1;
    expect(thumbTime(g)).toBeCloseTo(0.6);
  });
});
