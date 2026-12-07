import { describe, expect, it } from 'vitest';
import { defaultParams, normalizeGraph } from '../engine/defs';
import { BUILTIN_MESHES, MAX_TRIS, bakeSdf, decodeMesh, encodeMesh, meshData, meshSdf, sanitizeMesh, sdfAt, sdfNormal } from '../engine/meshsdf';
import { collide, quatXYZ, type Collider } from '../engine/sim';
import { SimCore, STRIDE, OFF_POS } from '../engine/simcore';
import type { Graph } from '../engine/types';

// unit cube [0,2]³ (scaled/offset on purpose — encodeMesh normalizes), outward winding
const CUBE_V = [0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0, 0, 0, 2, 2, 0, 2, 2, 2, 2, 0, 2, 2].map((x) => x + 5);
const CUBE_I = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 6, 2, 3, 7, 6, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5];

const sdfOf = (v: number[], i: number[], res = 32) => { const m = decodeMesh(encodeMesh('t', v, i)); return bakeSdf(m.pos, m.idx, res); };

describe('mesh assets', () => {
  it('encode → decode: normalized to a unit box around the origin, welded', () => {
    const a = encodeMesh('cube', CUBE_V, CUBE_I);
    const m = decodeMesh(a);
    expect(m.idx.length).toBe(36);
    expect(m.pos.length).toBe(24);
    expect(Math.min(...m.pos)).toBeCloseTo(-0.5, 4);
    expect(Math.max(...m.pos)).toBeCloseTo(0.5, 4);
    // non-indexed input (STL-style) welds to the same 8 vertices
    const soup: number[] = [];
    for (const k of CUBE_I) soup.push(CUBE_V[k * 3], CUBE_V[k * 3 + 1], CUBE_V[k * 3 + 2]);
    expect(decodeMesh(encodeMesh('soup', soup)).pos.length).toBe(24);
  });

  it('simplifies big meshes to the triangle budget', () => {
    const k = meshData(undefined, '@knot')!;
    expect(k.idx.length / 3).toBeGreaterThan(3000);
    const a = encodeMesh('knot', k.pos, k.idx, 1500);
    const n = decodeMesh(a).idx.length / 3;
    expect(n).toBeLessThanOrEqual(1500);
    expect(n).toBeGreaterThan(300);
    expect(MAX_TRIS).toBeGreaterThanOrEqual(10000);
  });

  it('rejects junk', () => {
    expect(() => encodeMesh('x', [0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 1, 2])).toThrow();
    expect(() => encodeMesh('x', [0, 0, 0, 1, 0, 0], [0, 1, 5])).toThrow();
    expect(sanitizeMesh({ v: 'AAAA', i: '!!', w: 2 })).toBe(null);
    expect(sanitizeMesh({ v: 1, i: '', w: 2 })).toBe(null);
    expect(sanitizeMesh(encodeMesh('ok', CUBE_V, CUBE_I))).not.toBe(null);
  });
});

describe('SDF bake', () => {
  it('cube: exact distances, sign, and the outside-the-grid extension', () => {
    const s = sdfOf(CUBE_V, CUBE_I);
    expect(sdfAt(s, 0, 0, 0)).toBeCloseTo(-0.5, 1); // medial point: trilinear rounds the ridge off
    expect(sdfAt(s, 0.25, 0, 0)).toBeCloseTo(-0.25, 2);
    expect(sdfAt(s, 0.55, 0, 0)).toBeCloseTo(0.05, 2);
    expect(sdfAt(s, 0, -0.9, 0)).toBeCloseTo(0.4, 2); // clamp to the grid (0.1) + 0.3 beyond it
    const n = [0, 0, 0];
    sdfNormal(s, 0.4, 0.1, -0.1, n);
    expect(n[0]).toBeCloseTo(1, 1);
  });

  it('a hole in the mesh is outvoted by the other two axes', () => {
    const open = CUBE_I.slice(0, 30); // drop the +x face
    const s = sdfOf(CUBE_V, open);
    expect(sdfAt(s, 0, 0, 0)).toBeLessThan(-0.3);
    expect(sdfAt(s, 0.58, 0.01, 0.02)).toBeGreaterThan(0);
  });

  it('built-ins are closed: torus hole is outside, the tube is inside', () => {
    const t = meshSdf(undefined, '@torus', 48)!;
    expect(sdfAt(t, 0, 0, 0)).toBeGreaterThan(0.1);
    const R = 1 / 2.76; // ring radius after normalization (outer diameter 2·1.38 → 1)
    expect(sdfAt(t, R, 0, 0)).toBeLessThan(-0.08);
    for (const k of Object.keys(BUILTIN_MESHES)) {
      const s = meshSdf(undefined, k, 32)!;
      expect(sdfAt(s, 0.59, 0.59, 0.59), k).toBeGreaterThan(0); // grid corner is outside
      expect(Math.min(...s.data), k).toBeLessThan(0);
    }
    expect(meshSdf(undefined, '@knot', 48)).toBe(meshSdf(undefined, '@knot', 48)); // cached
  });

  it('bakes a 64³ grid of the knot in reasonable time', () => {
    const m = meshData(undefined, '@knot')!;
    const t0 = performance.now();
    bakeSdf(m.pos, m.idx, 64);
    expect(performance.now() - t0).toBeLessThan(4000);
  });
});

const sdfCube = sdfOf(CUBE_V, CUBE_I, 48);
const MC = (o: Partial<Collider>): Collider => ({
  box: false, inside: false, kill: false, cx: 0, cy: 0, cz: 0, hx: 2, hy: 0, hz: 0, bounce: 0.5, fr: 1, ox: 0, oy: 0, oz: 0, ow: 1,
  mesh: true, sdf: sdfCube, ...o,
});
const one = (p: number[], v: number[]) => ({ pos: new Float32Array(p), vel: new Float32Array(v) });

describe('mesh collider', () => {
  it('outside: pushes out through the nearest face and reflects (cube mesh of size 2 ≈ box of half-size 1)', () => {
    const { pos, vel } = one([0.2, 0.9, -0.1], [1, -4, 0]);
    expect(collide(pos, vel, 0, MC({ bounce: 1, fr: 0.5 }))).toBe(true);
    expect(pos[1]).toBeCloseTo(1, 1);
    expect(pos[0]).toBeCloseTo(0.2, 1);
    expect(vel[1]).toBeCloseTo(4, 0);
    expect(vel[0]).toBeCloseTo(0.5, 1);
    const far = one([0, 1.3, 0], [0, -1, 0]);
    expect(collide(far.pos, far.vel, 0, MC({}))).toBe(false);
  });

  it('inside: keeps particles in the mesh volume', () => {
    const { pos, vel } = one([0, 1.4, 0], [0, 3, 0]);
    expect(collide(pos, vel, 0, MC({ inside: true, bounce: 0 }))).toBe(true);
    expect(pos[1]).toBeCloseTo(1, 1);
    expect(vel[1]).toBeCloseTo(0, 1);
    const ok = one([0.3, 0.2, 0], [9, 0, 0]);
    expect(collide(ok.pos, ok.vel, 0, MC({ inside: true }))).toBe(false);
  });

  it('respects position, size and rotation', () => {
    const [ox, oy, oz, ow] = quatXYZ(0, 0, 45);
    // cube of size 2 rotated 45° about Z, centered at (3, 1, 0): its corner reaches x = 3 + √2
    const c = MC({ cx: 3, cy: 1, ox, oy, oz, ow });
    const hit = one([3 + 1.3, 1, 0], [-1, 0, 0]);
    expect(collide(hit.pos, hit.vel, 0, c)).toBe(true);
    const miss = one([3 + 1.3, 1, 0], [-1, 0, 0]);
    expect(collide(miss.pos, miss.vel, 0, MC({ cx: 3, cy: 1 }))).toBe(false); // unrotated: face at x = 4
  });

  it('missing mesh is a no-op', () => {
    const { pos, vel } = one([0, 0, 0], [0, -1, 0]);
    expect(collide(pos, vel, 0, MC({ sdf: null }))).toBe(false);
  });

  const solverGraph = (collider: Record<string, unknown>, meshes?: unknown): Graph => normalizeGraph({
    nodes: [
      { id: 'e', type: 'emitter', x: 0, y: 0, params: { ...defaultParams('emitter'), rate: 0, burst: 300, shape: 'Box', size: 0.5, py: 3.2, speed: 0, speedVar: 0, life: 6, lifeVar: 0, max: 500 } },
      { id: 'f', type: 'force', x: 0, y: 0, params: { ...defaultParams('force'), fy: -9.8 } },
      { id: 'c', type: 'collider', x: 0, y: 0, params: { ...defaultParams('collider'), shape: 'Mesh', size: 2, px: 0, py: 1, pz: 0, bounce: 0, friction: 1, ...collider } },
      { id: 'r', type: 'render', x: 0, y: 0, params: defaultParams('render') },
      { id: 'o', type: 'output', x: 0, y: 0, params: defaultParams('output') },
    ],
    links: [
      { id: 'l1', from: 'e', to: 'f', port: 'in' }, { id: 'l2', from: 'f', to: 'c', port: 'in' },
      { id: 'l3', from: 'c', to: 'r', port: 'in' }, { id: 'l4', from: 'r', to: 'o', port: 'in' },
    ],
    meshes,
  });
  const simulate = (g: Graph, secs: number) => {
    const core = new SimCore();
    core.setGraph(g);
    for (let t = 0; t < secs; t += 1 / 30) core.advance(1 / 30);
    const L = core.pack({ cam: [0, 2, 8], fwd: [0, 0, -1] })[0];
    return Array.from({ length: L.n }, (_, i) => [0, 1, 2].map((k) => L.buf[i * STRIDE + OFF_POS + k]));
  };

  it('in the solver: particles land and stay on the flat top of a cube mesh', () => {
    const pts = simulate(solverGraph({ mesh: 'cube' }, { cube: encodeMesh('cube', CUBE_V, CUBE_I) }), 2);
    expect(pts.length).toBe(300);
    const onTop = pts.filter(([, y]) => Math.abs(y - 2) < 0.05).length;
    expect(onTop / pts.length).toBeGreaterThan(0.95);
  });

  it('in the solver: nothing ends up inside the rock (it slides off the slopes instead)', () => {
    const pts = simulate(solverGraph({ mesh: '@rock' }), 1.5);
    const sdf = meshSdf(undefined, '@rock', 48)!;
    const depth = pts.map(([x, y, z]) => sdfAt(sdf, x / 2, (y - 1) / 2, z / 2) * 2);
    expect(Math.min(...depth)).toBeGreaterThan(-0.03);
    expect(pts.filter(([, y]) => y < -2).length).toBeGreaterThan(0); // some slid off and fell
  });
});

describe('graph meshes', () => {
  const asset = encodeMesh('cube', CUBE_V, CUBE_I);
  const graph = (meshes: unknown, mesh = 'm1') => normalizeGraph({
    nodes: [{ id: 'c', type: 'collider', x: 0, y: 0, params: { shape: 'Mesh', mesh } }],
    links: [], meshes,
  });
  it('keeps used meshes, drops unused ones and junk', () => {
    const g = graph({ m1: asset, m2: asset, bad: { v: 3 } });
    expect(Object.keys(g.meshes!)).toEqual(['m1']);
    expect(g.nodes[0].params.mesh).toBe('m1');
  });
  it('a Collider pointing at a missing / invalid mesh falls back to a built-in', () => {
    const g = graph({ m1: { v: 'x', i: 'y', w: 2 } });
    expect(g.meshes).toBeUndefined();
    expect(g.nodes[0].params.mesh).toBe('@knot');
    expect(graph(undefined, '__proto__').nodes[0].params.mesh).toBe('@knot');
  });
});

describe('mesh ids and fragments', () => {
  it('content-derived ids; copied Colliders carry their mesh', async () => {
    const { meshId } = await import('../engine/meshsdf');
    const { extractFragment } = await import('../store');
    const a = encodeMesh('cube', CUBE_V, CUBE_I), b = encodeMesh('again', CUBE_V, CUBE_I);
    expect(meshId(a)).toBe(meshId(b));
    expect(meshId(a)).not.toBe(meshId(encodeMesh('oct', [1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1], [0, 2, 4, 2, 1, 4, 1, 3, 4, 3, 0, 4, 2, 0, 5, 1, 2, 5, 3, 1, 5, 0, 3, 5])));
    const id = meshId(a);
    const g = normalizeGraph({ nodes: [
      { id: 'c', type: 'collider', x: 0, y: 0, params: { shape: 'Mesh', mesh: id } },
      { id: 'd', type: 'collider', x: 0, y: 0, params: { shape: 'Mesh', mesh: '@rock' } },
    ], links: [], meshes: { [id]: a } });
    expect(Object.keys(extractFragment(g, ['c']).meshes!)).toEqual([id]);
    expect(extractFragment(g, ['d']).meshes).toBeUndefined();
  });
});
