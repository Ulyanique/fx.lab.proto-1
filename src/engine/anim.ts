/**
 * Keyframe animation of float params. A node's `anim[param]` is a time-sorted key list; the curve is held
 * flat before the first and after the last key. `i` is the interpolation from this key to the next one.
 */
export type Interp = 'smooth' | 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' | 'step';
export const INTERPS: Interp[] = ['smooth', 'linear', 'ease-in', 'ease-out', 'ease-in-out', 'step'];

/** Cubic easing of the segment parameter s ∈ [0, 1] (no overshoot). */
export function ease(i: Interp, s: number): number {
  switch (i) {
    case 'ease-in': return s * s * s;
    case 'ease-out': { const u = 1 - s; return 1 - u * u * u; }
    case 'ease-in-out': return s < 0.5 ? 4 * s * s * s : 1 - Math.pow(2 - 2 * s, 3) / 2;
    default: return s;
  }
}

/**
 * `ti` / `to`: manual incoming / outgoing slope (value per second) for smooth segments — Bézier-style handles.
 * Absent = automatic monotone tangent. Equal values = aligned handles; different = broken.
 */
export interface Key { t: number; v: number; i?: Interp; ti?: number; to?: number }

/** Largest slope magnitude kept (value per second). */
export const MAX_SLOPE = 1e6;

/** Keys closer than this (seconds) are the same key. */
export const KEY_EPS = 1e-3;
export const MAX_KEYS = 500;
export const MAX_KEY_TIME = 600;

/** Last key index with t <= time (−1 before the first key). */
function seg(keys: Key[], t: number): number {
  let lo = 0, hi = keys.length - 1;
  if (t < keys[0].t) return -1;
  if (t >= keys[hi].t) return hi;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid].t <= t) lo = mid; else hi = mid;
  }
  return lo;
}

/** Monotone (no-overshoot) tangent at key k: harmonic mean of neighbouring slopes, flat at extremes and ends. */
function tangent(keys: Key[], k: number): number {
  if (k <= 0 || k >= keys.length - 1) return 0;
  const a = keys[k - 1], b = keys[k], c = keys[k + 1];
  const d0 = (b.v - a.v) / Math.max(1e-9, b.t - a.t);
  const d1 = (c.v - b.v) / Math.max(1e-9, c.t - b.t);
  if (d0 * d1 <= 0) return 0;
  return (2 * d0 * d1) / (d0 + d1);
}

/** Value of the curve at time t. */
export function sampleCurve(keys: Key[], t: number): number {
  const n = keys.length;
  if (n === 0) return 0;
  const k = seg(keys, t);
  if (k < 0) return keys[0].v;
  if (k >= n - 1) return keys[n - 1].v;
  const a = keys[k], b = keys[k + 1];
  const h = b.t - a.t;
  if (h <= 0) return b.v;
  const s = (t - a.t) / h;
  switch (a.i ?? 'smooth') {
    case 'step': return a.v;
    case 'linear': return a.v + (b.v - a.v) * s;
    case 'ease-in': case 'ease-out': case 'ease-in-out': return a.v + (b.v - a.v) * ease(a.i!, s);
    default: {
      const m0 = (a.to ?? tangent(keys, k)) * h, m1 = (b.ti ?? tangent(keys, k + 1)) * h;
      const s2 = s * s, s3 = s2 * s;
      return (2 * s3 - 3 * s2 + 1) * a.v + (s3 - 2 * s2 + s) * m0 + (-2 * s3 + 3 * s2) * b.v + (s3 - s2) * m1;
    }
  }
}

/** Effective in/out slopes at key k (manual handles or the automatic tangent). */
export function keySlopes(keys: Key[], k: number): { ti: number; to: number; manual: boolean } {
  const auto = tangent(keys, k), key = keys[k];
  return { ti: key.ti ?? auto, to: key.to ?? auto, manual: key.ti !== undefined || key.to !== undefined };
}

/** Does key k show an in / out handle? (only where the adjacent segment is smooth) */
export function handlesOf(keys: Key[], k: number): { in: boolean; out: boolean } {
  const smooth = (j: number) => (keys[j]?.i ?? 'smooth') === 'smooth';
  return { in: k > 0 && smooth(k - 1), out: k < keys.length - 1 && smooth(k) };
}

/** Index of the key at time t (within KEY_EPS), or −1. */
export function keyAt(keys: Key[] | undefined, t: number, eps = KEY_EPS): number {
  if (!keys) return -1;
  for (let i = 0; i < keys.length; i++) if (Math.abs(keys[i].t - t) <= eps) return i;
  return -1;
}

/** New key list with a key at t set to v (replacing one within eps, keeping its interpolation). */
export function upsertKey(keys: Key[] | undefined, t: number, v: number, i?: Interp, eps = KEY_EPS): Key[] {
  const list = keys ? keys.slice() : [];
  const at = keyAt(list, t, eps);
  if (at >= 0) {
    list[at] = { ...list[at], v, ...(i ? { i } : {}) };
    return list;
  }
  const k: Key = i ? { t, v, i } : { t, v };
  let pos = list.findIndex((q) => q.t > t);
  if (pos < 0) pos = list.length;
  list.splice(pos, 0, k);
  return list;
}

/** Key list without the key at t (null when nothing is left). */
export function removeKey(keys: Key[] | undefined, t: number, eps = KEY_EPS): Key[] | null {
  if (!keys) return null;
  const list = keys.filter((k) => Math.abs(k.t - t) > eps);
  return list.length ? list : null;
}

/** Coerce raw (imported) keys: finite, clamped, sorted, de-duplicated. Returns null if nothing usable. */
export function sanitizeKeys(raw: unknown, min?: number, max?: number): Key[] | null {
  if (!Array.isArray(raw)) return null;
  const out: Key[] = [];
  for (const k of raw) {
    if (!k || typeof k !== 'object') continue;
    const t = Number((k as Key).t), v0 = Number((k as Key).v);
    if (!Number.isFinite(t) || !Number.isFinite(v0) || t < 0 || t > MAX_KEY_TIME) continue;
    let v = v0;
    if (min !== undefined) v = Math.max(min, v);
    if (max !== undefined) v = Math.min(max, v);
    const i = (k as Key).i;
    const key: Key = INTERPS.includes(i as Interp) && i !== 'smooth' ? { t, v, i } : { t, v };
    for (const f of ['ti', 'to'] as const) {
      const s = Number((k as Key)[f]);
      if ((k as Key)[f] !== undefined && Number.isFinite(s)) key[f] = Math.max(-MAX_SLOPE, Math.min(MAX_SLOPE, s));
    }
    out.push(key);
  }
  out.sort((a, b) => a.t - b.t);
  const dedup: Key[] = [];
  for (const k of out) {
    if (dedup.length && k.t - dedup[dedup.length - 1].t <= KEY_EPS) dedup[dedup.length - 1] = k;
    else dedup.push(k);
  }
  return dedup.length ? dedup.slice(0, MAX_KEYS) : null;
}

// ---------- multi-key editing ----------

/**
 * Allowed time shift for the selected keys moved together: they keep their order and don't cross (or land
 * within 10 ms of) an unselected key, and stay within [0, MAX_KEY_TIME].
 */
export function shiftRange(keys: Key[], sel: ReadonlySet<number>, gap = 0.01): [number, number] {
  let lo = -Infinity, hi = Infinity;
  for (let i = 0; i < keys.length; i++) {
    if (!sel.has(i)) continue;
    const t = keys[i].t;
    lo = Math.max(lo, -t);
    hi = Math.min(hi, MAX_KEY_TIME - t);
    for (let j = i - 1; j >= 0; j--) if (!sel.has(j)) { lo = Math.max(lo, keys[j].t + gap - t); break; }
    for (let j = i + 1; j < keys.length; j++) if (!sel.has(j)) { hi = Math.min(hi, keys[j].t - gap - t); break; }
  }
  if (lo > hi) return [0, 0];
  return [lo, hi];
}

/** Selected keys shifted by dt (clamped to `shiftRange`) and dv (each value through `clampV`). Order is preserved. */
export function moveKeys(keys: Key[], sel: ReadonlySet<number>, dt: number, dv: number, clampV: (v: number) => number = (v) => v): Key[] {
  const [lo, hi] = shiftRange(keys, sel);
  const d = Math.max(lo, Math.min(hi, dt));
  return keys.map((k, i) => (sel.has(i) ? { ...k, t: k.t + d, v: clampV(k.v + dv) } : k));
}

/** Copied keys: times relative to the first one. */
export interface KeyClip { keys: Key[] }

export function copyKeys(keys: Key[], sel: ReadonlySet<number>): KeyClip | null {
  const picked = keys.filter((_, i) => sel.has(i));
  if (!picked.length) return null;
  const t0 = picked[0].t;
  return { keys: picked.map((k) => ({ ...k, t: k.t - t0 })) };
}

/** Paste a clip with its first key at time `at`; pasted keys replace existing ones at the same times. */
export function pasteKeys(keys: Key[] | undefined, clip: KeyClip, at: number, clampV: (v: number) => number = (v) => v): { keys: Key[]; pasted: number[] } {
  const add = clip.keys
    .map((k) => ({ ...k, t: k.t + at, v: clampV(k.v) }))
    .filter((k) => k.t >= 0 && k.t <= MAX_KEY_TIME);
  const rest = (keys ?? []).filter((k) => !add.some((a) => Math.abs(a.t - k.t) <= KEY_EPS));
  const list = [...rest, ...add].sort((a, b) => a.t - b.t).slice(0, MAX_KEYS);
  const pasted = list.map((k, i) => (add.includes(k) ? i : -1)).filter((i) => i >= 0);
  return { keys: list, pasted };
}
