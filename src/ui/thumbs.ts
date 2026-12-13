import { useSyncExternalStore } from 'react';
import type { Graph } from '../engine/types';

/**
 * Effect thumbnails for the presets menu: rendered lazily on a hidden, loop-less Stage (one at a time,
 * yielding between renders), cached in localStorage by a hash of the graph — so an edited library entry
 * gets a fresh picture and unchanged ones are never re-rendered.
 */

export const THUMB_W = 192, THUMB_H = 108;
/** effect time shown in the thumbnail (seconds; shorter when the effect loops faster) */
export const THUMB_T = 2;
const LS_KEY = 'fxlab.thumbs.v2';
const MAX_CACHED = 48;

/** FNV-1a over the graph JSON (without the name, so a rename doesn't re-render). */
export function graphHash(g: Graph): string {
  const s = JSON.stringify({ ...g, name: '' });
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36) + s.length.toString(36);
}

/** burst-only effects (explosions, impacts) are shot early, near their peak */
export const THUMB_T_BURST = 0.8;

/** When to take the picture: THUMB_T (or earlier for one-shot effects), capped at 60% of the loop. */
export function thumbTime(g: Graph): number {
  const out = g.nodes.find((n) => n.type === 'output');
  const loop = Number(out?.params.loop) || 0;
  const continuous = g.nodes.some((n) => n.type === 'emitter' && Number(n.params.rate) > 0 && !(Number(n.params.duration) > 0));
  const t = continuous ? THUMB_T : THUMB_T_BURST;
  return loop > 0 ? Math.min(t, loop * 0.6) : t;
}

type Cache = { order: string[]; img: Record<string, string> };
let cache: Cache = load();
let version = 0;
const subs = new Set<() => void>();

function load(): Cache {
  try {
    const c = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (c && Array.isArray(c.order) && c.img && typeof c.img === 'object') return c;
  } catch { /* corrupted → start over */ }
  return { order: [], img: {} };
}

function persist() {
  while (cache.order.length > MAX_CACHED) delete cache.img[cache.order.shift()!];
  for (;;) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(cache)); return; }
    catch {
      // quota: drop the oldest half and retry (thumbnails are only a cache)
      if (!cache.order.length) return;
      for (const k of cache.order.splice(0, Math.ceil(cache.order.length / 2))) delete cache.img[k];
    }
  }
}

function put(hash: string, url: string) {
  cache.order = cache.order.filter((k) => k !== hash);
  cache.order.push(hash);
  cache.img[hash] = url;
  persist();
  version++;
  subs.forEach((f) => f());
}

// ---------- render queue ----------
const queue: { hash: string; g: Graph }[] = [];
const failed = new Set<string>();
let running = false;

/** Ask for thumbnails of these graphs (already cached / queued / failed ones are skipped). */
export function requestThumbs(graphs: Graph[]) {
  for (const g of graphs) {
    const hash = graphHash(g);
    if (cache.img[hash] || failed.has(hash) || queue.some((q) => q.hash === hash)) continue;
    queue.push({ hash, g });
  }
  if (!running && queue.length) void drain();
}

async function drain() {
  running = true;
  const host = document.createElement('div');
  host.style.cssText = `position:fixed;left:-10000px;top:0;width:${THUMB_W}px;height:${THUMB_H}px;pointer-events:none;`;
  document.body.appendChild(host);
  let stage: import('../engine/stage').Stage | null = null;
  try {
    const { Stage } = await import('../engine/stage');
    stage = new Stage(host, { still: true, interactive: false, maxPixelRatio: 1, powerPreference: 'low-power' });
    while (queue.length) {
      await new Promise((r) => setTimeout(r, 30)); // let the UI breathe between renders
      const { hash, g } = queue.shift()!;
      if (cache.img[hash]) continue;
      try {
        // render at 2× and let the <img> downscale: crisper sparks, fewer aliasing artifacts
        put(hash, stage.renderStill(g, thumbTime(g), THUMB_W * 2, THUMB_H * 2, 'image/webp', 0.8));
      } catch (e) {
        failed.add(hash);
        console.warn('[fxlab] thumbnail failed', g.name, e);
      }
    }
  } catch (e) {
    queue.splice(0).forEach((q) => failed.add(q.hash));
    console.warn('[fxlab] thumbnails unavailable', e);
  } finally {
    stage?.dispose();
    host.remove();
    running = false;
  }
}

/** Thumbnail data URL for `g` (undefined until rendered); re-renders the component when it arrives. */
export function useThumb(g: Graph | undefined): string | undefined {
  useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => version);
  return g ? cache.img[graphHash(g)] : undefined;
}

/** test hook */
export function _resetThumbs() { cache = { order: [], img: {} }; queue.length = 0; failed.clear(); version++; }
