/**
 * Triangle meshes for the Collider node: compact storage inside the graph, built-in shapes, and a baked
 * signed distance field (SDF) that both solvers sample the same way (CPU: `sdfAt`, GPU: `sdfAt` in gpusim.ts).
 *
 * Meshes are normalized on import: centered on their bounding box, largest dimension = 1, so the collider's
 * `Size` param is the mesh's size in world units. The SDF covers the cube [−SDF_G, SDF_G]³ around it.
 */
import { perlin } from './noise';
import type { Graph } from './types';

/** A mesh stored in `graph.meshes`: base64 of quantized positions (uint16 xyz over [−0.5, 0.5]) and indices. */
export interface MeshAsset {
  name: string;
  /** base64 Uint16Array, 3 per vertex */
  v: string;
  /** base64 index buffer: Uint16Array when w = 2, Uint32Array when w = 4 */
  i: string;
  w: 2 | 4;
}

export interface MeshData { pos: Float32Array; idx: Uint32Array }
export interface Sdf { res: number; data: Float32Array }

/** Imported meshes are simplified to at most this many triangles (keeps graphs small and bakes fast). */
export const MAX_TRIS = 20000;
/** half-size of the SDF grid in normalized mesh units (mesh fits in ±0.5, plus a margin) */
export const SDF_G = 0.6;
export const SDF_RES = ['32', '48', '64'];

export const BUILTIN_MESHES: Record<string, string> = { '@knot': 'Torus Knot', '@torus': 'Torus', '@rock': 'Rock' };
const own = (o: object | undefined, k: string) => !!o && Object.prototype.hasOwnProperty.call(o, k);
export const isBuiltinMesh = (k: string) => own(BUILTIN_MESHES, k);

// ---------------------------------------------------------------------------------------------- base64

function toB64(u8: Uint8Array): string {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000) as unknown as number[]);
  return btoa(s);
}
function fromB64(s: string): Uint8Array {
  const b = atob(s), u8 = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u8[i] = b.charCodeAt(i);
  return u8;
}

// ---------------------------------------------------------------------------------------------- encode / decode

/** Center on the bounding box and scale so the largest dimension is 1 (in place). Returns false if degenerate. */
function normalize(pos: Float32Array): boolean {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) for (let a = 0; a < 3; a++) { mn[a] = Math.min(mn[a], pos[i + a]); mx[a] = Math.max(mx[a], pos[i + a]); }
  const ext = Math.max(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]);
  if (!(ext > 1e-12) || !Number.isFinite(ext)) return false;
  const c = [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2];
  for (let i = 0; i < pos.length; i += 3) for (let a = 0; a < 3; a++) pos[i + a] = (pos[i + a] - c[a]) / ext;
  return true;
}

/**
 * Snap vertices to a `cells`³ grid over [−0.5, 0.5]³ (averaging the vertices in a cell) and drop collapsed
 * or duplicate triangles. With 65535 cells this is a lossless weld of the uint16 quantization.
 */
function cluster(pos: Float32Array, idx: Uint32Array, cells: number): MeshData {
  const q = (x: number) => Math.max(0, Math.min(cells - 1, Math.floor((x + 0.5) * cells)));
  const map = new Map<number, number>();
  const remap = new Uint32Array(pos.length / 3);
  const acc: number[] = [], cnt: number[] = [];
  for (let v = 0; v < remap.length; v++) {
    const key = q(pos[v * 3]) + cells * (q(pos[v * 3 + 1]) + cells * q(pos[v * 3 + 2]));
    let r = map.get(key);
    if (r === undefined) { r = cnt.length; map.set(key, r); acc.push(0, 0, 0); cnt.push(0); }
    remap[v] = r;
    acc[r * 3] += pos[v * 3]; acc[r * 3 + 1] += pos[v * 3 + 1]; acc[r * 3 + 2] += pos[v * 3 + 2]; cnt[r]++;
  }
  const out = new Float32Array(cnt.length * 3);
  for (let r = 0; r < cnt.length; r++) for (let a = 0; a < 3; a++) out[r * 3 + a] = acc[r * 3 + a] / cnt[r];
  const tris: number[] = [], seen = new Set<string>();
  for (let t = 0; t < idx.length; t += 3) {
    const a = remap[idx[t]], b = remap[idx[t + 1]], c = remap[idx[t + 2]];
    if (a === b || b === c || a === c) continue;
    const s = [a, b, c].sort((x, y) => x - y).join(',');
    if (seen.has(s)) continue;
    seen.add(s);
    tris.push(a, b, c);
  }
  return { pos: out, idx: Uint32Array.from(tris) };
}

/**
 * Turn raw triangles (any scale/position; `idx` omitted = non-indexed) into a stored asset: normalized,
 * welded, simplified to ≤ maxTris. Throws on empty / degenerate input.
 */
export function encodeMesh(name: string, rawPos: ArrayLike<number>, rawIdx?: ArrayLike<number>, maxTris = MAX_TRIS): MeshAsset {
  const pos = Float32Array.from(rawPos);
  let idx = rawIdx ? Uint32Array.from(rawIdx) : Uint32Array.from({ length: pos.length / 3 }, (_, i) => i);
  idx = idx.subarray(0, idx.length - (idx.length % 3));
  for (const i of idx) if (i * 3 + 2 >= pos.length) throw new Error('index out of range');
  for (const x of pos) if (!Number.isFinite(x)) throw new Error('non-finite vertex');
  if (!idx.length || !normalize(pos)) throw new Error('the mesh is empty');
  let m = cluster(pos, idx, 65535);
  for (let cells = 256; m.idx.length / 3 > maxTris && cells >= 8; cells = Math.floor(cells * 0.8)) m = cluster(pos, idx, cells);
  if (!m.idx.length) throw new Error('the mesh is empty');
  const qv = new Uint16Array(m.pos.length);
  for (let i = 0; i < m.pos.length; i++) qv[i] = Math.round((Math.max(-0.5, Math.min(0.5, m.pos[i])) + 0.5) * 65535);
  const w = qv.length / 3 <= 65536 ? 2 : 4;
  const qi = w === 2 ? Uint16Array.from(m.idx) : m.idx;
  return { name: String(name).slice(0, 120) || 'Mesh', v: toB64(new Uint8Array(qv.buffer)), i: toB64(new Uint8Array(qi.buffer, qi.byteOffset, qi.byteLength)), w };
}

export function decodeMesh(a: MeshAsset): MeshData {
  const vb = fromB64(a.v), ib = fromB64(a.i);
  const qv = new Uint16Array(vb.buffer, 0, Math.floor(vb.length / 6) * 3);
  const pos = new Float32Array(qv.length);
  for (let i = 0; i < qv.length; i++) pos[i] = qv[i] / 65535 - 0.5;
  const n = Math.floor(ib.length / a.w / 3) * 3;
  const raw = a.w === 2 ? new Uint16Array(ib.buffer, 0, n) : new Uint32Array(ib.buffer, 0, n);
  const nv = pos.length / 3;
  const idx: number[] = [];
  for (let t = 0; t < raw.length; t += 3) if (raw[t] < nv && raw[t + 1] < nv && raw[t + 2] < nv) idx.push(raw[t], raw[t + 1], raw[t + 2]);
  return { pos, idx: Uint32Array.from(idx) };
}

/** Untrusted → valid asset or null (decodes once to check it has triangles). */
export function sanitizeMesh(a: unknown): MeshAsset | null {
  const m = a as MeshAsset;
  if (!m || typeof m !== 'object' || typeof m.v !== 'string' || typeof m.i !== 'string' || (m.w !== 2 && m.w !== 4)) return null;
  if (m.v.length > 8e6 || m.i.length > 8e6) return null;
  try {
    if (!decodeMesh(m).idx.length) return null;
  } catch { return null; }
  return { name: typeof m.name === 'string' ? m.name.slice(0, 120) : 'Mesh', v: m.v, i: m.i, w: m.w };
}

// ---------------------------------------------------------------------------------------------- built-ins

function gridMesh(nu: number, nv: number, f: (u: number, v: number, out: number[]) => void): MeshData {
  const pos: number[] = [], idx: number[] = [], p: number[] = [];
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) { f(i / nu, j / nv, p); pos.push(p[0], p[1], p[2]); }
  const at = (i: number, j: number) => (i % nu) + nu * (j % nv);
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) idx.push(at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j), at(i + 1, j + 1), at(i, j + 1));
  return { pos: Float32Array.from(pos), idx: Uint32Array.from(idx) };
}

function knot(): MeshData {
  const P = 2, Q = 3, TUBE = 0.42, TAU = Math.PI * 2;
  const c = (t: number, o: number[]) => {
    const r = 2 + Math.cos(Q * t);
    o[0] = r * Math.cos(P * t); o[1] = Math.sin(Q * t); o[2] = r * Math.sin(P * t);
  };
  const A: number[] = [], B: number[] = [];
  return gridMesh(200, 18, (u, v, o) => {
    // tube frame like THREE.TorusKnotGeometry: T = P2 − P1, N = P2 + P1, B = T × N, N = B × T
    const t = u * TAU;
    c(t, A); c(t + 0.01, B);
    const T = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], N0 = [B[0] + A[0], B[1] + A[1], B[2] + A[2]];
    const Bn = cross(T, N0), N = cross(Bn, T);
    nrm(Bn); nrm(N);
    const a = v * TAU, cx = -TUBE * Math.cos(a), cy = TUBE * Math.sin(a);
    for (let k = 0; k < 3; k++) o[k] = A[k] + cx * N[k] + cy * Bn[k];
  });
}

function torus(): MeshData {
  const R = 1, r = 0.38, TAU = Math.PI * 2;
  return gridMesh(72, 28, (u, v, o) => {
    const a = u * TAU, b = v * TAU, w = R + r * Math.cos(b);
    o[0] = w * Math.cos(a); o[1] = r * Math.sin(b); o[2] = -w * Math.sin(a);
  });
}

/** Lumpy closed blob: a UV sphere displaced by fBm noise. */
function rock(): MeshData {
  const TAU = Math.PI * 2;
  const pos: number[] = [], idx: number[] = [];
  const NU = 64, NV = 32;
  const push = (x: number, y: number, z: number) => {
    let n = 0, a = 1;
    for (let o = 0; o < 4; o++) { const f = 1.6 * (1 << o); n += perlin(x * f + 3.1, y * f + 7.7, z * f + 1.3) * a; a *= 0.5; }
    const s = 1 + 0.45 * n;
    pos.push(x * s * 1.25, y * s * 0.85, z * s);
  };
  push(0, 1, 0);
  for (let j = 1; j < NV; j++) {
    const th = (j / NV) * Math.PI;
    for (let i = 0; i < NU; i++) { const ph = (i / NU) * TAU; push(Math.sin(th) * Math.cos(ph), Math.cos(th), -Math.sin(th) * Math.sin(ph)); }
  }
  push(0, -1, 0);
  const ring = (j: number, i: number) => 1 + (j - 1) * NU + (i % NU);
  const last = 1 + (NV - 1) * NU;
  for (let i = 0; i < NU; i++) idx.push(0, ring(1, i), ring(1, i + 1));
  for (let j = 1; j < NV - 1; j++) for (let i = 0; i < NU; i++) idx.push(ring(j, i), ring(j + 1, i), ring(j + 1, i + 1), ring(j, i), ring(j + 1, i + 1), ring(j, i + 1));
  for (let i = 0; i < NU; i++) idx.push(last, ring(NV - 1, i + 1), ring(NV - 1, i));
  return { pos: Float32Array.from(pos), idx: Uint32Array.from(idx) };
}

function cross(a: number[], b: number[]) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function nrm(a: number[]) { const l = Math.hypot(a[0], a[1], a[2]) || 1; a[0] /= l; a[1] /= l; a[2] /= l; }

const BUILTIN_GEN: Record<string, () => MeshData> = { '@knot': knot, '@torus': torus, '@rock': rock };

// ---------------------------------------------------------------------------------------------- lookup + caches

/** Cheap content fingerprint, so a cache keyed by mesh id notices if the id now holds different data. */
function fingerprint(a: MeshAsset): string {
  let h = 2166136261;
  const s = a.v + '|' + a.i;
  const step = Math.max(1, Math.floor(s.length / 4096));
  for (let i = 0; i < s.length; i += step) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return s.length + ':' + (h >>> 0).toString(36);
}

/** Content-derived id for a newly imported mesh (the same file imported twice maps to one entry). */
export function meshId(a: MeshAsset): string {
  let h1 = 2166136261, h2 = 5381;
  const s = a.v + '|' + a.i;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2, 33) ^ c; }
  return 'm' + (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}

const meshCache = new Map<string, MeshData>();
const sdfCache = new Map<string, Sdf>();
const LRU = 12;
function remember<T>(m: Map<string, T>, k: string, v: T) {
  m.set(k, v);
  if (m.size > LRU) m.delete(m.keys().next().value!);
  return v;
}

/** Resolve a Collider `mesh` param (built-in key or id in graph.meshes) to a cache key, or null if missing. */
export function meshKey(g: Graph | undefined, key: string): string | null {
  if (isBuiltinMesh(key)) return key;
  const a = own(g?.meshes, key) ? g!.meshes![key] : undefined;
  return a ? key + '#' + fingerprint(a) : null;
}

/** Normalized triangles of a mesh (cached), or null if the key doesn't resolve. */
export function meshData(g: Graph | undefined, key: string): MeshData | null {
  const ck = meshKey(g, key);
  if (!ck) return null;
  const hit = meshCache.get(ck);
  if (hit) return hit;
  if (isBuiltinMesh(key)) {
    const m = BUILTIN_GEN[key]();
    normalize(m.pos);
    return remember(meshCache, ck, m);
  }
  try { return remember(meshCache, ck, decodeMesh(g!.meshes![key])); } catch { return null; }
}

/** Baked SDF of a mesh at `res`³ (cached per thread), or null if the key doesn't resolve. */
export function meshSdf(g: Graph | undefined, key: string, res: number): Sdf | null {
  const ck = meshKey(g, key);
  if (!ck) return null;
  const k = ck + '|' + res;
  const hit = sdfCache.get(k);
  if (hit) return hit;
  const m = meshData(g, key);
  return m ? remember(sdfCache, k, bakeSdf(m.pos, m.idx, res)) : null;
}

// ---------------------------------------------------------------------------------------------- background baking

/** Bakes an SDF somewhere else (a Web Worker); installed by the live viewport, see sdfbaker.ts. */
export type SdfBaker = (m: MeshData, res: number) => Promise<Sdf>;
let baker: SdfBaker | null = null;
const pending = new Set<string>();
const readyListeners = new Set<() => void>();

export function setSdfBaker(b: SdfBaker | null) { baker = b; }

/** Called whenever a background bake lands in the cache. Returns an unsubscribe function. */
export function onSdfReady(f: () => void): () => void {
  readyListeners.add(f);
  return () => { readyListeners.delete(f); };
}

/**
 * Non-blocking `meshSdf`: the cached SDF, or null while it bakes in the background (then `onSdfReady`
 * fires). Without an installed baker this is just the synchronous `meshSdf`.
 */
export function meshSdfAsync(g: Graph | undefined, key: string, res: number): Sdf | null {
  if (!baker) return meshSdf(g, key, res);
  const ck = meshKey(g, key);
  if (!ck) return null;
  const k = ck + '|' + res;
  const hit = sdfCache.get(k);
  if (hit) return hit;
  if (!pending.has(k)) {
    const m = meshData(g, key);
    if (!m) return null;
    pending.add(k);
    baker(m, res)
      .catch(() => bakeSdf(m.pos, m.idx, res)) // worker failed: bake here after all
      .then((s) => { remember(sdfCache, k, s); })
      .finally(() => { pending.delete(k); readyListeners.forEach((f) => f()); });
  }
  return null;
}

/** Mesh ids used by Collider nodes (built-ins excluded). */
export function usedMeshes(g: Pick<Graph, 'nodes'>): Set<string> {
  const s = new Set<string>();
  for (const n of g.nodes) if (n.type === 'collider' && typeof n.params.mesh === 'string' && !isBuiltinMesh(n.params.mesh)) s.add(n.params.mesh);
  return s;
}

// ---------------------------------------------------------------------------------------------- SDF bake

const CP = new Float64Array(3);
/** Closest point on triangle abc to p (Ericson, Real-Time Collision Detection 5.1.5) → CP; returns squared distance. */
function closestOnTri(px: number, py: number, pz: number, P: Float32Array, a: number, b: number, c: number): number {
  const ax = P[a], ay = P[a + 1], az = P[a + 2], bx = P[b], by = P[b + 1], bz = P[b + 2], cx = P[c], cy = P[c + 1], cz = P[c + 2];
  const abx = bx - ax, aby = by - ay, abz = bz - az, acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let rx: number, ry: number, rz: number;
  done: {
    if (d1 <= 0 && d2 <= 0) { rx = ax; ry = ay; rz = az; break done; }
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { rx = bx; ry = by; rz = bz; break done; }
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); rx = ax + v * abx; ry = ay + v * aby; rz = az + v * abz; break done; }
    const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
    const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) { rx = cx; ry = cy; rz = cz; break done; }
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); rx = ax + w * acx; ry = ay + w * acy; rz = az + w * acz; break done; }
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
      rx = bx + w * (cx - bx); ry = by + w * (cy - by); rz = bz + w * (cz - bz); break done;
    }
    const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
    rx = ax + abx * v + acx * w; ry = ay + aby * v + acy * w; rz = az + abz * v + acz * w;
  }
  CP[0] = rx; CP[1] = ry; CP[2] = rz;
  const dx = px - rx, dy = py - ry, dz = pz - rz;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Signed distance to the mesh on a res³ grid over [−SDF_G, SDF_G]³ (negative inside), index x + R(y + R z).
 * Exact distances in a narrow band around each triangle, closest-point propagation (8 sweeps) elsewhere;
 * inside/outside by ray parity along x, y and z with a 2-of-3 vote (tolerates small holes).
 */
export function bakeSdf(pos: Float32Array, idx: Uint32Array, res: number): Sdf {
  const R = Math.max(4, Math.min(128, Math.round(res))), N = R * R * R;
  const h = (2 * SDF_G) / (R - 1);
  const X = (i: number) => -SDF_G + i * h;
  const dist = new Float64Array(N).fill(Infinity);
  const cp = new Float64Array(N * 3);
  const ntri = idx.length / 3;
  // 1) narrow band
  const band = 1.5 * h;
  for (let t = 0; t < ntri; t++) {
    const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
    const lo = [0, 0, 0], hi = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const mn = Math.min(pos[a + k], pos[b + k], pos[c + k]) - band, mx = Math.max(pos[a + k], pos[b + k], pos[c + k]) + band;
      lo[k] = Math.max(0, Math.ceil((mn + SDF_G) / h)); hi[k] = Math.min(R - 1, Math.floor((mx + SDF_G) / h));
    }
    for (let z = lo[2]; z <= hi[2]; z++) for (let y = lo[1]; y <= hi[1]; y++) for (let x = lo[0]; x <= hi[0]; x++) {
      const d = closestOnTri(X(x), X(y), X(z), pos, a, b, c);
      const ci = x + R * (y + R * z);
      if (d < dist[ci] * dist[ci]) { dist[ci] = Math.sqrt(d); cp[ci * 3] = CP[0]; cp[ci * 3 + 1] = CP[1]; cp[ci * 3 + 2] = CP[2]; }
    }
  }
  // 2) propagate closest points: 8 sweep orders, each cell looks at its predecessor along x, y, z
  //    (allocation-free inner loop — this is the hot part of the bake)
  const XS = new Float64Array(R);
  for (let k = 0; k < R; k++) XS[k] = X(k);
  const RR = R * R;
  const relax = (ci: number, ni: number, px: number, py: number, pz: number) => {
    const d0 = dist[ni];
    if (d0 === Infinity) return;
    const n3 = ni * 3;
    const dx = px - cp[n3], dy = py - cp[n3 + 1], dz = pz - cp[n3 + 2];
    const dd = dx * dx + dy * dy + dz * dz, cur = dist[ci];
    if (dd < cur * cur) {
      dist[ci] = Math.sqrt(dd);
      const c3 = ci * 3;
      cp[c3] = cp[n3]; cp[c3 + 1] = cp[n3 + 1]; cp[c3 + 2] = cp[n3 + 2];
    }
  };
  for (let sw = 0; sw < 8; sw++) {
    const sx = sw & 1 ? -1 : 1, sy = sw & 2 ? -1 : 1, sz = sw & 4 ? -1 : 1;
    const x0 = sx > 0 ? 0 : R - 1, y0 = sy > 0 ? 0 : R - 1, z0 = sz > 0 ? 0 : R - 1;
    for (let zi = 0, z = z0; zi < R; zi++, z += sz) {
      const pz = XS[z], hasZ = zi > 0;
      for (let yi = 0, y = y0; yi < R; yi++, y += sy) {
        const py = XS[y], hasY = yi > 0, row = R * (y + R * z);
        for (let xi = 0, x = x0; xi < R; xi++, x += sx) {
          const ci = row + x, px = XS[x];
          if (xi > 0) relax(ci, ci - sx, px, py, pz);
          if (hasY) relax(ci, ci - sy * R, px, py, pz);
          if (hasZ) relax(ci, ci - sz * RR, px, py, pz);
        }
      }
    }
  }
  // 3) sign: parity of ray crossings along each axis, 2-of-3 vote
  const votes = new Uint8Array(N);
  if (ntri) {
    for (let ax = 0; ax < 3; ax++) {
      const b1 = (ax + 1) % 3, b2 = (ax + 2) % 3;
      // tiny irrational offsets keep rays off edges/vertices that sit exactly on grid lines
      const e1 = h * 1.234567e-4 * (1 + ax), e2 = h * 2.718281e-4 * (1 + ax);
      const rows: number[][] = Array.from({ length: R * R }, () => []);
      for (let t = 0; t < ntri; t++) {
        const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
        const u0 = pos[a + b1], v0 = pos[a + b2], u1 = pos[b + b1], v1 = pos[b + b2], u2 = pos[c + b1], v2 = pos[c + b2];
        const area = (u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0);
        if (Math.abs(area) < 1e-14) continue; // edge-on to this axis: rays can't cross it
        const iu0 = Math.max(0, Math.ceil((Math.min(u0, u1, u2) - e1 + SDF_G) / h)), iu1 = Math.min(R - 1, Math.floor((Math.max(u0, u1, u2) - e1 + SDF_G) / h));
        const iv0 = Math.max(0, Math.ceil((Math.min(v0, v1, v2) - e2 + SDF_G) / h)), iv1 = Math.min(R - 1, Math.floor((Math.max(v0, v1, v2) - e2 + SDF_G) / h));
        for (let j = iv0; j <= iv1; j++) {
          const pv = X(j) + e2;
          for (let i = iu0; i <= iu1; i++) {
            const pu = X(i) + e1;
            const w0 = (u1 - pu) * (v2 - pv) - (u2 - pu) * (v1 - pv);
            const w1 = (u2 - pu) * (v0 - pv) - (u0 - pu) * (v2 - pv);
            const w2 = (u0 - pu) * (v1 - pv) - (u1 - pu) * (v0 - pv);
            if (!((w0 >= 0 && w1 >= 0 && w2 >= 0) || (w0 <= 0 && w1 <= 0 && w2 <= 0))) continue;
            const s = w0 + w1 + w2;
            rows[i + R * j].push((w0 * pos[a + ax] + w1 * pos[b + ax] + w2 * pos[c + ax]) / s);
          }
        }
      }
      for (let j = 0; j < R; j++) for (let i = 0; i < R; i++) {
        const hits = rows[i + R * j];
        if (!hits.length) continue;
        hits.sort((p, q) => p - q);
        let k = 0, inside = false;
        for (let m = 0; m < R; m++) {
          const x = X(m);
          while (k < hits.length && hits[k] < x) { inside = !inside; k++; }
          if (inside) {
            const at = [0, 0, 0];
            at[ax] = m; at[b1] = i; at[b2] = j;
            votes[at[0] + R * (at[1] + R * at[2])]++;
          }
        }
      }
    }
  }
  const data = new Float32Array(N);
  for (let c = 0; c < N; c++) {
    const d = dist[c] === Infinity ? 4 * SDF_G : dist[c];
    data[c] = votes[c] >= 2 ? -d : d;
  }
  return { res: R, data };
}

/**
 * SDF at a point in normalized mesh space: trilinear inside the grid; outside it, the value at the clamped
 * point plus the distance to it. Mirrored by `sdfAt` in the GPU solver.
 */
export function sdfAt(s: Sdf, x: number, y: number, z: number): number {
  const R = s.res, h = (2 * SDF_G) / (R - 1), D = s.data;
  const cx = Math.max(-SDF_G, Math.min(SDF_G, x)), cy = Math.max(-SDF_G, Math.min(SDF_G, y)), cz = Math.max(-SDF_G, Math.min(SDF_G, z));
  const extra = Math.hypot(x - cx, y - cy, z - cz);
  const ux = (cx + SDF_G) / h, uy = (cy + SDF_G) / h, uz = (cz + SDF_G) / h;
  const ix = Math.min(Math.floor(ux), R - 2), iy = Math.min(Math.floor(uy), R - 2), iz = Math.min(Math.floor(uz), R - 2);
  const fx = ux - ix, fy = uy - iy, fz = uz - iz;
  const i0 = ix + R * (iy + R * iz), RR = R * R;
  const c00 = D[i0] + (D[i0 + 1] - D[i0]) * fx;
  const c10 = D[i0 + R] + (D[i0 + R + 1] - D[i0 + R]) * fx;
  const c01 = D[i0 + RR] + (D[i0 + RR + 1] - D[i0 + RR]) * fx;
  const c11 = D[i0 + RR + R] + (D[i0 + RR + R + 1] - D[i0 + RR + R]) * fx;
  const c0 = c00 + (c10 - c00) * fy, c1 = c01 + (c11 - c01) * fy;
  return c0 + (c1 - c0) * fz + extra;
}

/** Normalized SDF gradient by central differences (half a cell) → out; falls back to +Y. */
export function sdfNormal(s: Sdf, x: number, y: number, z: number, out: Float64Array | number[]) {
  const e = SDF_G / (s.res - 1); // = h / 2
  let gx = sdfAt(s, x + e, y, z) - sdfAt(s, x - e, y, z);
  let gy = sdfAt(s, x, y + e, z) - sdfAt(s, x, y - e, z);
  let gz = sdfAt(s, x, y, z + e) - sdfAt(s, x, y, z - e);
  const l = Math.hypot(gx, gy, gz);
  if (l > 1e-12) { gx /= l; gy /= l; gz /= l; } else { gx = 0; gy = 1; gz = 0; }
  out[0] = gx; out[1] = gy; out[2] = gz;
}
