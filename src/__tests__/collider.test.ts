import { describe, expect, it } from 'vitest';
import { defaultParams, normalizeGraph } from '../engine/defs';
import * as THREE from 'three';
import { collide, quatXYZ, type Collider } from '../engine/sim';
import { SimCore, STRIDE, OFF_POS } from '../engine/simcore';
import type { Graph } from '../engine/types';

const C = (o: Partial<Collider>): Collider => ({
  box: false, inside: false, kill: false, cx: 0, cy: 0, cz: 0, hx: 1, hy: 1, hz: 1, bounce: 0.5, fr: 1, ox: 0, oy: 0, oz: 0, ow: 1, ...o,
});
const one = (p: number[], v: number[]) => ({ pos: new Float32Array(p), vel: new Float32Array(v) });

describe('collide()', () => {
  it('sphere, outside: pushes to the surface and reflects the normal velocity', () => {
    const { pos, vel } = one([0, 0.5, 0], [1, -2, 0]);
    expect(collide(pos, vel, 0, C({ hx: 1, bounce: 0.5, fr: 0.5 }))).toBe(true);
    expect([...pos]).toEqual([0, 1, 0]);
    expect(vel[1]).toBeCloseTo(1); // −2 → +1 (bounce 0.5)
    expect(vel[0]).toBeCloseTo(0.5); // tangential × friction factor
    const far = one([3, 0, 0], [0, 0, 0]);
    expect(collide(far.pos, far.vel, 0, C({}))).toBe(false);
  });

  it('sphere, inside: keeps particles in and only damps velocity heading out', () => {
    const { pos, vel } = one([2, 0, 0], [3, 0, 0]);
    expect(collide(pos, vel, 0, C({ inside: true, hx: 1, bounce: 0 }))).toBe(true);
    expect(pos[0]).toBeCloseTo(1);
    expect(vel[0]).toBeCloseTo(0);
    const inner = one([0.2, 0, 0], [5, 0, 0]);
    expect(collide(inner.pos, inner.vel, 0, C({ inside: true }))).toBe(false);
  });

  it('box, outside: exits through the nearest face', () => {
    const { pos, vel } = one([0.2, 0.9, -0.1], [0, -4, 0]);
    expect(collide(pos, vel, 0, C({ box: true, hx: 1, hy: 1, hz: 1, bounce: 1 }))).toBe(true);
    expect([...pos].map((x) => +x.toFixed(4))).toEqual([0.2, 1, -0.1]);
    expect(vel[1]).toBeCloseTo(4);
  });

  it('box, inside: clamps every violated axis', () => {
    const { pos, vel } = one([5, -5, 0.5], [1, -1, 1]);
    expect(collide(pos, vel, 0, C({ box: true, inside: true, cy: 1, hx: 2, hy: 1, hz: 1, bounce: 0.25, fr: 0.5 }))).toBe(true);
    expect([...pos]).toEqual([2, 0, 0.5]);
    expect([vel[0], vel[1], vel[2]].map((x) => +x.toFixed(4))).toEqual([-0.25, 0.25, 0.5]);
  });
});

describe('rotated box', () => {
  it('quatXYZ matches THREE.Quaternion.setFromEuler (XYZ)', () => {
    for (const [x, y, z] of [[0, 0, 0], [30, 0, 0], [10, -70, 145], [-180, 45, 90]]) {
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(x * Math.PI / 180, y * Math.PI / 180, z * Math.PI / 180, 'XYZ'));
      const [a, b, c, d] = quatXYZ(x, y, z);
      expect([a, b, c, d].map((v) => +v.toFixed(9))).toEqual([q.x, q.y, q.z, q.w].map((v) => +v.toFixed(9)));
    }
  });

  it('collides in the box frame: a corner rotated onto +X catches a point the axis-aligned box misses', () => {
    const [ox, oy, oz, ow] = quatXYZ(0, 0, 45);
    const rot = C({ box: true, ox, oy, oz, ow, bounce: 1 });
    const { pos, vel } = one([1.2, 0, 0], [-1, 0, 0]);
    expect(collide(pos, vel, 0, C({ box: true }))).toBe(false); // outside the unrotated box
    expect(collide(pos, vel, 0, rot)).toBe(true);
    // back in the box frame the point sits on a face, not inside
    const l = new THREE.Vector3(pos[0], pos[1], pos[2]).applyQuaternion(new THREE.Quaternion(ox, oy, oz, ow).invert());
    expect(Math.max(Math.abs(l.x), Math.abs(l.y))).toBeCloseTo(1, 5);
    // the velocity component into that face was reflected (speed kept with bounce 1)
    expect(Math.hypot(vel[0], vel[1], vel[2])).toBeCloseTo(1, 5);
    expect(collide(pos, vel, 0, rot)).toBe(false); // resolved
  });
});

describe('Collider node in the solver', () => {
  const graph = (collider: Record<string, unknown>): Graph => normalizeGraph({
    version: 1, name: 't',
    nodes: [
      { id: 'e', type: 'emitter', x: 0, y: 0, params: { ...defaultParams('emitter'), shape: 'Point', py: 3, rate: 600, speed: 0.5, spread: 10, life: 3, max: 4000 } },
      { id: 'f', type: 'force', x: 0, y: 0, params: { ...defaultParams('force'), fy: -9.8 } },
      { id: 'c', type: 'collider', x: 0, y: 0, params: { ...defaultParams('collider'), py: 1, radius: 0.8, ...collider } },
      { id: 'r', type: 'render', x: 0, y: 0, params: defaultParams('render') },
      { id: 'out', type: 'output', x: 0, y: 0, params: defaultParams('output') },
    ],
    links: [
      { id: 'l1', from: 'e', to: 'f', port: 'in' }, { id: 'l2', from: 'f', to: 'c', port: 'in' },
      { id: 'l3', from: 'c', to: 'r', port: 'in' }, { id: 'l4', from: 'r', to: 'out', port: 'in' },
    ],
    frames: [],
  } as unknown as Graph);

  const run = (g: Graph, secs: number) => {
    const core = new SimCore();
    core.setGraph(g);
    for (let t = 0; t < secs; t += 1 / 30) core.advance(1 / 30);
    const L = core.pack({ cam: [0, 2, 8], fwd: [0, 0, -1] })[0];
    const pts: number[][] = [];
    for (let i = 0; i < L.n; i++) pts.push([0, 1, 2].map((k) => L.buf[i * STRIDE + OFF_POS + k]));
    return pts;
  };

  it('no particle ends up inside a solid sphere; they pile up on top', () => {
    const pts = run(graph({}), 2);
    expect(pts.length).toBeGreaterThan(300);
    const d = pts.map(([x, y, z]) => Math.hypot(x, y - 1, z));
    expect(Math.min(...d)).toBeGreaterThan(0.8 - 1e-4);
    expect(pts.filter(([, y]) => y > 1.5 && y < 1.9).length).toBeGreaterThan(50); // resting on the cap
  });

  it('Kill On Hit removes particles that touch it', () => {
    const pts = run(graph({ kill: true }), 2);
    expect(pts.every(([x, y, z]) => Math.hypot(x, y - 1, z) > 0.8 - 1e-4)).toBe(true);
    expect(pts.filter(([, y]) => y < 1.8).length).toBeLessThan(5); // nothing gets past the sphere
  });
});
