import { defaultParams } from './defs';
import type { GLink, GNode, Graph, ParamValue, RampStop } from './types';

type P = Record<string, ParamValue>;
type Item = [string, string, P?];
interface Row { y: number; items: Item[] }
interface Extra { id: string; type: string; x: number; y: number; params?: P }

function build(name: string, rows: Row[], extra: Extra[], links: [string, string, string?][], out: P): Graph {
  const nodes: GNode[] = [];
  const gl: GLink[] = [];
  let n = 0, maxX = 0;
  const link = (f: string, t: string, port = 'in') => gl.push({ id: 'l' + n++, from: f, to: t, port });
  for (const row of rows) {
    row.items.forEach(([id, type, params], i) => {
      nodes.push({ id, type, x: i * 230, y: row.y, params: { ...defaultParams(type), ...params }, collapsed: true });
      if (i > 0) link(row.items[i - 1][0], id);
      maxX = Math.max(maxX, i * 230);
    });
    const last = row.items[row.items.length - 1];
    if (last[1] === 'render') link(last[0], 'out');
  }
  for (const e of extra) {
    nodes.push({ id: e.id, type: e.type, x: e.x, y: e.y, params: { ...defaultParams(e.type), ...e.params } });
    if (e.type === 'light') link(e.id, 'out');
  }
  nodes.push({ id: 'out', type: 'output', x: maxX + 270, y: 0, params: { ...defaultParams('output'), ...out }, collapsed: true });
  for (const [f, t, port] of links) link(f, t, port);
  return { version: 1, name, nodes, links: gl };
}

const rp = (...s: [number, string][]): RampStop[] => s.map(([p, c]) => ({ p, c }));
const FIRE = rp([0, '#140100'], [0.2, '#6a1202'], [0.4, '#d4480a'], [0.65, '#ff9a2e'], [0.85, '#ffd88a'], [1, '#fff3d6']);
const SMOKE_DARK = rp([0, '#0d0c0b'], [0.3, '#2b2825'], [0.7, '#4d4a46'], [1, '#6e6c69']);
const SMOKE_MID = rp([0, '#1a1917'], [0.3, '#3d3a37'], [0.7, '#77746f'], [1, '#a4a29e']);
const SPARK = rp([0, '#240200'], [0.25, '#ff2a00'], [0.6, '#ff9230'], [1, '#fff1c4']);
const DUST = rp([0, '#6b5d4c'], [1, '#9a8b77']);
const FLASH = rp([0, '#fff8ea'], [0.4, '#ffc27a'], [1, '#ff6d24']);
const BLUE = rp([0, '#05103a'], [0.3, '#1a55ff'], [0.65, '#6ac6ff'], [1, '#e8fbff']);
const ROCK = rp([0, '#3a332c'], [1, '#1c1815']);

const smokeRender = (o: P = {}): P => ({
  type: 'Smoke', ramp: SMOKE_DARK, rampSrc: 'Age', intensity: 1, hdr: 0, opacity: 0.85, additive: 0, fadeIn: 0.05, fadeOut: 0.5,
  erode: 0.55, detail: 1.1, warp: 0.6, scale: 1, lit: 1, emissive: 0, soft: 0.3, order: 0, ...o,
});
const fireRender = (o: P = {}): P => ({
  type: 'Fire', ramp: FIRE, rampSrc: 'Blackbody', kelvin: 1800, haze: 0.6, intensity: 0.9, hdr: 0.8, opacity: 1, additive: 0.9, fadeIn: 0.08, fadeOut: 0.55,
  erode: 0.5, detail: 1.0, warp: 0.55, scale: 1, soft: 0.12, order: 3, ...o,
});
const sparkRender = (o: P = {}): P => ({
  type: 'Spark', ramp: SPARK, rampSrc: 'Heat', intensity: 6, hdr: 2, opacity: 1, additive: 1, fadeIn: 0.02, fadeOut: 0.35, stretch: 0.05, soft: 0, order: 4, ...o,
});

const campfire = build('Campfire',
  [
    { y: 0, items: [
      ['fe', 'emitter', { shape: 'Disc', size: 0.2, py: 0.08, rate: 420, life: 1.3, lifeVar: 0.35, dirMode: 'Up', speed: 0.9, speedVar: 0.5, spread: 10, psize: 0.32, psizeVar: 0.4, temp: 0.95, tempVar: 0.25, cooling: 0.55, randRot: 0.12, max: 3000 }],
      ['ft', 'turbulence', { strength: 2.0, scale: 1.6, speed: 1.4, detail: 0.6, ageBias: 0.4 }],
      ['fb', 'buoyancy', { lift: 4.5, base: 1.0 }],
      ['fd', 'drag', { amount: 0.9 }],
      ['fs', 'size', { start: 1, end: 0.25, curve: 0.9 }],
      ['fr', 'render', fireRender({ intensity: 0.8, hdr: 0.8, additive: 0.92, fadeIn: 0.1, erode: 0.5 })],
    ] },
    { y: 50, items: [
      ['se', 'emitter', { shape: 'Disc', size: 0.18, py: 1.0, rate: 16, life: 5.5, lifeVar: 0.3, speed: 0.5, speedVar: 0.4, spread: 12, psize: 0.45, psizeVar: 0.4, temp: 0.15, tempVar: 0, cooling: 0.6, spin: 0.25, max: 600 }],
      ['st', 'turbulence', { strength: 1.2, scale: 0.55, speed: 0.15, detail: 0.5, ageBias: 0.8 }],
      ['sb', 'buoyancy', { lift: 1.5, base: 0.35 }],
      ['sd', 'drag', { amount: 0.45 }],
      ['sw', 'wind', { wx: 0.5, wy: 0, wz: 0.15, gust: 0.6, gustFreq: 0.25, influence: 0.6 }],
      ['ss', 'size', { start: 0.7, end: 3.3, curve: 0.65 }],
      ['sr', 'render', smokeRender({ opacity: 0.5, fadeIn: 0.18, fadeOut: 0.6, soft: 0.4, order: -1 })],
    ] },
    { y: 100, items: [
      ['ee', 'emitter', { shape: 'Disc', size: 0.25, py: 0.2, rate: 14, life: 3.5, lifeVar: 0.5, speed: 1.1, speedVar: 0.8, spread: 40, psize: 0.025, psizeVar: 0.5, temp: 1, tempVar: 0.2, cooling: 0.35, max: 500 }],
      ['et', 'turbulence', { strength: 3.5, scale: 1, speed: 0.5, detail: 0.4 }],
      ['eb', 'buoyancy', { lift: 1.8, base: 0.3 }],
      ['ed', 'drag', { amount: 0.5 }],
      ['er', 'render', sparkRender({ intensity: 5, stretch: 0.04 })],
    ] },
    { y: 150, items: [
      ['ge', 'emitter', { shape: 'Point', py: 0.55, rate: 6, life: 1.4, speed: 0, psize: 1.7, psizeVar: 0.1, temp: 0.6, cooling: 0.3, randRot: 0, max: 50 }],
      ['gr', 'render', { type: 'Glow', ramp: rp([0, '#ff7a22'], [1, '#ff4a08']), rampSrc: 'Age', intensity: 0.25, hdr: 0, additive: 1, fadeIn: 0.4, fadeOut: 0.5, soft: 0.7 }],
    ] },
  ],
  [
    { id: 'nz1', type: 'noise', x: 0, y: 230, params: { freq: 5, amp: 0.28, offset: 1, octaves: 3 } },
    { id: 'm1', type: 'math', x: 230, y: 230, params: { op: 'Mul', b: 70 } },
    { id: 'L1', type: 'light', x: 460, y: 230, params: { px: 0, py: 0.9, pz: 0, color: '#ff8a3a' } },
  ],
  [['nz1', 'm1', 'a'], ['m1', 'L1', 'intensity']],
  { loop: 0, exposure: 1.15, bloom: 0.4, bloomRadius: 0.5, bloomThreshold: 1, ambient: 0.12, sun: 0.25, sunAz: 40, sunEl: 30, sunColor: '#8fa8ff', bgColor: '#04060a', fog: 0.025, ground: 'Concrete', vignette: 0.7, grain: 0.06, aberration: 0.2 },
);

const explosion = build('Explosion',
  [
    { y: 0, items: [
      ['xe', 'emitter', { shape: 'Point', py: 1, rate: 0, burst: 1, life: 0.45, speed: 0, psize: 4.5, psizeVar: 0, temp: 1, cooling: 0, randRot: 0, max: 4 }],
      ['xr', 'render', { type: 'Flash', ramp: FLASH, rampSrc: 'Age', intensity: 2.5, hdr: 1.5, opacity: 1, additive: 1, fadeIn: 0.03, fadeOut: 0.85, soft: 0, order: 5 }],
    ] },
    { y: 50, items: [
      ['fe', 'emitter', { shape: 'Hemisphere', size: 0.5, py: 0.2, rate: 0, burst: 320, delay: 0.02, life: 1.7, lifeVar: 0.35, dirMode: 'Radial', speed: 6.5, speedVar: 0.5, spread: 10, psize: 1.0, psizeVar: 0.4, temp: 1.2, tempVar: 0.2, cooling: 1.3, spin: 0.6, randRot: 0.3, max: 800, seed: 3 }],
      ['fd', 'drag', { amount: 2.3 }],
      ['fb', 'buoyancy', { lift: 2.5, base: 0 }],
      ['ft', 'turbulence', { strength: 3, scale: 0.5, speed: 0.6, detail: 0.6, ageBias: 0.3 }],
      ['fs', 'size', { start: 1, end: 1.9, curve: 0.5 }],
      ['fr', 'render', fireRender({ kelvin: 2200, haze: 0.4, intensity: 0.85, hdr: 0.8, additive: 0.85, fadeIn: 0.04, erode: 0.8, detail: 1.3, warp: 0.7, soft: 0.25 })],
    ] },
    { y: 100, items: [
      ['be', 'emitter', { shape: 'Hemisphere', size: 0.6, py: 0.3, rate: 0, burst: 260, delay: 0.04, life: 7, lifeVar: 0.3, dirMode: 'Radial', speed: 5, speedVar: 0.6, spread: 20, psize: 1.5, psizeVar: 0.4, temp: 0.9, tempVar: 0.2, cooling: 0.8, spin: 0.15, max: 1200, seed: 7 }],
      ['bd', 'drag', { amount: 1.5 }],
      ['bb', 'buoyancy', { lift: 1.5, base: 1.2 }],
      ['bt', 'turbulence', { strength: 2.2, scale: 0.35, speed: 0.2, detail: 0.5, ageBias: 0.5 }],
      ['bg', 'ground', { height: 0.2, bounce: 0, friction: 0.7 }],
      ['bs', 'size', { start: 0.8, end: 3, curve: 0.55 }],
      ['br', 'render', smokeRender({ emissive: 2.2 })],
    ] },
    { y: 150, items: [
      ['ce', 'emitter', { shape: 'Disc', size: 0.6, py: 0.5, rate: 60, delay: 0.35, duration: 1.6, life: 6, lifeVar: 0.3, speed: 3, speedVar: 0.4, spread: 12, psize: 1.2, psizeVar: 0.35, temp: 0.6, cooling: 0.9, spin: 0.1, max: 700, seed: 11 }],
      ['cd', 'drag', { amount: 0.8 }],
      ['cb', 'buoyancy', { lift: 3.5, base: 1 }],
      ['ct', 'turbulence', { strength: 3, scale: 0.4, speed: 0.25, detail: 0.5, ageBias: 0.3 }],
      ['cs', 'size', { start: 0.6, end: 3.2, curve: 0.6 }],
      ['cr', 'render', smokeRender({ emissive: 0.3, order: 1 })],
    ] },
    { y: 200, items: [
      ['de', 'emitter', { shape: 'Ring', size: 0.8, py: 0.5, rate: 0, burst: 110, delay: 0.03, life: 4, lifeVar: 0.3, dirMode: 'Radial', speed: 9, speedVar: 0.3, spread: 5, psize: 0.9, psizeVar: 0.5, temp: 0, tempVar: 0, cooling: 0, spin: 0.1, max: 400, seed: 5 }],
      ['dd', 'drag', { amount: 2 }],
      ['dg', 'ground', { height: 0.3, bounce: 0, friction: 0.8 }],
      ['dt', 'turbulence', { strength: 2, scale: 0.5, speed: 0.3, detail: 0.5, ageBias: 0.3 }],
      ['db', 'buoyancy', { lift: 0, base: 0.15 }],
      ['ds', 'size', { start: 0.7, end: 3, curve: 0.6 }],
      ['dr', 'render', smokeRender({ ramp: DUST, opacity: 0.55, fadeIn: 0.08, fadeOut: 0.6, soft: 0.35, order: -1 })],
    ] },
    { y: 250, items: [
      ['pe', 'emitter', { shape: 'Sphere', size: 0.3, py: 0.6, rate: 0, burst: 380, delay: 0.02, life: 2.6, lifeVar: 0.5, dirMode: 'Radial', speed: 15, speedVar: 0.6, spread: 25, psize: 0.035, psizeVar: 0.5, temp: 1, cooling: 0.55, max: 800, seed: 13 }],
      ['pf', 'force', { fx: 0, fy: -9.8, fz: 0 }],
      ['pd', 'drag', { amount: 0.35 }],
      ['pt', 'turbulence', { strength: 1.5, scale: 1.2, speed: 0.8, detail: 0.3 }],
      ['pg', 'ground', { height: 0, bounce: 0.35, friction: 0.4 }],
      ['pr', 'render', sparkRender({ intensity: 5, fadeIn: 0.01, fadeOut: 0.3, stretch: 0.06 })],
    ] },
    { y: 300, items: [
      ['re', 'emitter', { shape: 'Sphere', size: 0.3, py: 0.5, rate: 0, burst: 70, delay: 0.02, life: 3.2, lifeVar: 0.3, dirMode: 'Radial', speed: 11, speedVar: 0.6, spread: 25, psize: 0.08, psizeVar: 0.6, temp: 0.6, cooling: 1.4, spin: 8, max: 200, seed: 17 }],
      ['rf', 'force', { fx: 0, fy: -9.8, fz: 0 }],
      ['rd', 'drag', { amount: 0.12 }],
      ['rg', 'ground', { height: 0.05, bounce: 0.3, friction: 0.6 }],
      ['rr', 'render', { type: 'Debris', ramp: ROCK, rampSrc: 'Age', intensity: 1, opacity: 1, additive: 0, fadeIn: 0.01, fadeOut: 0.2, detail: 1, warp: 0.5, scale: 1, lit: 1, emissive: 3, soft: 0, order: 2 }],
    ] },
    { y: 350, items: [
      ['we', 'emitter', { shape: 'Point', py: 0.08, rate: 0, burst: 1, life: 1, speed: 0, psize: 9, psizeVar: 0, temp: 1, cooling: 0, randRot: 0, max: 4 }],
      ['wr', 'render', { type: 'Shockwave', orient: 'Ground', ramp: rp([0, '#ffffff'], [1, '#ffbb80']), rampSrc: 'Age', intensity: 1.6, hdr: 1, opacity: 0.6, additive: 0.6, fadeIn: 0.01, fadeOut: 0.5, soft: 0, order: 6 }],
    ] },
  ],
  [
    { id: 'env', type: 'envelope', x: 0, y: 430, params: { delay: 0.02, attack: 0.02, hold: 0.05, decay: 1.4, curve: 2, amp: 2200 } },
    { id: 'L1', type: 'light', x: 240, y: 430, params: { px: 0, py: 1.8, pz: 0, color: '#ffb066' } },
    { id: 'env2', type: 'envelope', x: 0, y: 590, params: { delay: 0.05, attack: 0.2, hold: 0.3, decay: 3, curve: 1.5, amp: 220 } },
    { id: 'L2', type: 'light', x: 240, y: 590, params: { px: 0, py: 1.2, pz: 0, color: '#ff6a1a' } },
  ],
  [['env', 'L1', 'intensity'], ['env2', 'L2', 'intensity']],
  { loop: 7, exposure: 1, bloom: 0.5, bloomRadius: 0.6, bloomThreshold: 1, ambient: 0.35, sun: 0.7, sunAz: -50, sunEl: 25, sunColor: '#ffd9b0', bgColor: '#0e1218', fog: 0.02, ground: 'Concrete', vignette: 0.7, grain: 0.05, aberration: 0.3 },
);

const oilFire = build('Oil Fire / Plume',
  [
    { y: 0, items: [
      ['fe', 'emitter', { shape: 'Disc', size: 0.35, py: 0.15, rate: 260, life: 0.9, lifeVar: 0.35, speed: 1.2, speedVar: 0.5, spread: 9, psize: 0.38, psizeVar: 0.4, temp: 0.95, tempVar: 0.25, cooling: 1.1, randRot: 0.12, max: 3000 }],
      ['ft', 'turbulence', { strength: 2.4, scale: 1.2, speed: 1.2, detail: 0.6, ageBias: 0.4 }],
      ['fb', 'buoyancy', { lift: 4.5, base: 0.8 }],
      ['fd', 'drag', { amount: 0.8 }],
      ['fs', 'size', { start: 1, end: 0.3, curve: 0.9 }],
      ['fr', 'render', fireRender({ kelvin: 1600, haze: 1, intensity: 0.7, hdr: 0.7, additive: 0.9, fadeIn: 0.1, soft: 0.1 })],
    ] },
    { y: 50, items: [
      ['pe', 'emitter', { shape: 'Disc', size: 0.35, py: 0.9, rate: 55, life: 9, lifeVar: 0.3, speed: 2.2, speedVar: 0.3, spread: 8, psize: 0.8, psizeVar: 0.35, temp: 0.5, cooling: 0.5, spin: 0.1, max: 2500 }],
      ['pb', 'buoyancy', { lift: 1.5, base: 0.9 }],
      ['pt', 'turbulence', { strength: 1.6, scale: 0.3, speed: 0.18, detail: 0.55, ageBias: 0.6 }],
      ['pd', 'drag', { amount: 0.4 }],
      ['pw', 'wind', { wx: 1.5, wy: 0, wz: 0.3, gust: 0.4, gustFreq: 0.2, influence: 0.5 }],
      ['ps', 'size', { start: 0.5, end: 4.5, curve: 0.7 }],
      ['pr', 'render', smokeRender({ ramp: SMOKE_MID, opacity: 0.6, fadeIn: 0.1, fadeOut: 0.6, erode: 0.6, detail: 1.15, warp: 0.65, emissive: 0.6, soft: 0.5 })],
    ] },
    { y: 100, items: [
      ['ee', 'emitter', { shape: 'Disc', size: 0.3, py: 0.3, rate: 22, life: 2.5, lifeVar: 0.5, speed: 2, speedVar: 0.7, spread: 30, psize: 0.03, psizeVar: 0.5, temp: 1, cooling: 0.4, max: 500 }],
      ['et', 'turbulence', { strength: 3, scale: 0.8, speed: 0.5, detail: 0.4 }],
      ['eb', 'buoyancy', { lift: 2, base: 0.4 }],
      ['er', 'render', sparkRender({ intensity: 5 })],
    ] },
  ],
  [
    { id: 'nz', type: 'noise', x: 0, y: 200, params: { freq: 0.12, amp: 1.2, offset: 1.5, octaves: 2, seed: 4 } },
    { id: 'nf', type: 'noise', x: 0, y: 380, params: { freq: 6, amp: 0.25, offset: 1, octaves: 3 } },
    { id: 'mf', type: 'math', x: 230, y: 380, params: { op: 'Mul', b: 120 } },
    { id: 'L1', type: 'light', x: 460, y: 380, params: { px: 0, py: 1.2, pz: 0, color: '#ff8030' } },
  ],
  [['nz', 'pw', 'wx'], ['nf', 'mf', 'a'], ['mf', 'L1', 'intensity']],
  { loop: 0, exposure: 0.9, bloom: 0.3, bloomRadius: 0.5, bloomThreshold: 1.1, ambient: 1.1, sun: 1.8, sunAz: 55, sunEl: 40, sunColor: '#fff0dc', bgColor: '#7d93a8', fog: 0.012, ground: 'Concrete', vignette: 0.5, grain: 0.04, aberration: 0.15 },
);

const grinder = build('Grinder Sparks',
  [
    { y: 0, items: [
      ['se', 'emitter', { shape: 'Point', py: 0.6, rate: 700, life: 1.3, lifeVar: 0.5, speed: 5.5, speedVar: 0.6, spread: 38, psize: 0.016, psizeVar: 0.5, temp: 1, tempVar: 0.2, cooling: 0.7, max: 3000 }],
      ['sf', 'force', { fx: 0, fy: -9.8, fz: 0 }],
      ['sd', 'drag', { amount: 0.25 }],
      ['st', 'turbulence', { strength: 1.2, scale: 1.5, speed: 1, detail: 0.3 }],
      ['sg', 'ground', { height: 0, bounce: 0.45, friction: 0.35 }],
      ['sr', 'render', sparkRender({ intensity: 5, hdr: 1.8, stretch: 0.09 })],
    ] },
    { y: 50, items: [
      ['ge', 'emitter', { shape: 'Point', py: 0.6, rate: 40, life: 0.12, speed: 0, psize: 0.35, psizeVar: 0.3, temp: 1, cooling: 0, randRot: 1, max: 40 }],
      ['gr', 'render', { type: 'Glow', ramp: rp([0, '#fff2d0'], [1, '#ff8a30']), rampSrc: 'Age', intensity: 2.5, hdr: 0, additive: 1, fadeIn: 0.1, fadeOut: 0.6, soft: 0, order: 5 }],
    ] },
    { y: 100, items: [
      ['we', 'emitter', { shape: 'Point', py: 0.6, rate: 5, life: 3, speed: 0.3, speedVar: 0.5, spread: 60, psize: 0.2, psizeVar: 0.4, temp: 0.15, cooling: 0.5, max: 100 }],
      ['wb', 'buoyancy', { lift: 0, base: 0.5 }],
      ['wt', 'turbulence', { strength: 1, scale: 0.8, speed: 0.2, detail: 0.4 }],
      ['wz', 'size', { start: 0.6, end: 2.5, curve: 0.7 }],
      ['wr', 'render', smokeRender({ ramp: SMOKE_MID, opacity: 0.25, fadeIn: 0.2, fadeOut: 0.7, soft: 0.3, order: -1 })],
    ] },
  ],
  [
    { id: 'nf', type: 'noise', x: 0, y: 200, params: { freq: 22, amp: 0.45, offset: 1, octaves: 2 } },
    { id: 'mf', type: 'math', x: 230, y: 200, params: { op: 'Mul', b: 90 } },
    { id: 'L1', type: 'light', x: 460, y: 200, params: { px: 0, py: 0.7, pz: 0, color: '#ffa555' } },
  ],
  [['nf', 'mf', 'a'], ['mf', 'L1', 'intensity']],
  { loop: 0, exposure: 1.1, bloom: 0.6, bloomRadius: 0.5, bloomThreshold: 1, ambient: 0.05, sun: 0.1, sunColor: '#8fa8ff', bgColor: '#030405', fog: 0.03, ground: 'Concrete', vignette: 0.8, grain: 0.07, aberration: 0.3 },
);

const dust = build('Dust Impact',
  [
    { y: 0, items: [
      ['de', 'emitter', { shape: 'Ring', size: 0.4, py: 0.45, rate: 0, burst: 70, life: 3.5, lifeVar: 0.3, dirMode: 'Radial', speed: 5, speedVar: 0.35, spread: 8, psize: 0.7, psizeVar: 0.5, temp: 0, cooling: 0, spin: 0.15, max: 300, seed: 21 }],
      ['dd', 'drag', { amount: 1.6 }],
      ['dg', 'ground', { height: 0.25, bounce: 0, friction: 0.8 }],
      ['dt', 'turbulence', { strength: 1.8, scale: 0.6, speed: 0.3, detail: 0.5, ageBias: 0.4 }],
      ['db', 'buoyancy', { lift: 0, base: 0.2 }],
      ['ds', 'size', { start: 0.7, end: 3, curve: 0.55 }],
      ['dr', 'render', smokeRender({ ramp: DUST, opacity: 0.6, fadeOut: 0.65, soft: 0.35, order: 0 })],
    ] },
    { y: 50, items: [
      ['ue', 'emitter', { shape: 'Disc', size: 0.3, py: 0.5, rate: 0, burst: 60, life: 4.5, lifeVar: 0.3, speed: 2.5, speedVar: 0.5, spread: 25, psize: 0.7, psizeVar: 0.4, temp: 0, cooling: 0, spin: 0.1, max: 200, seed: 8 }],
      ['ud', 'drag', { amount: 1.2 }],
      ['ub', 'buoyancy', { lift: 0, base: 0.6 }],
      ['ut', 'turbulence', { strength: 2, scale: 0.45, speed: 0.25, detail: 0.5, ageBias: 0.5 }],
      ['us', 'size', { start: 0.6, end: 3, curve: 0.6 }],
      ['ur', 'render', smokeRender({ ramp: DUST, opacity: 0.5, fadeOut: 0.65, soft: 0.4, order: 1 })],
    ] },
    { y: 100, items: [
      ['re', 'emitter', { shape: 'Hemisphere', size: 0.2, py: 0.2, rate: 0, burst: 90, life: 2.5, lifeVar: 0.4, dirMode: 'Radial', speed: 6, speedVar: 0.7, spread: 30, psize: 0.05, psizeVar: 0.7, temp: 0, spin: 10, max: 200, seed: 31 }],
      ['rf', 'force', { fx: 0, fy: -9.8, fz: 0 }],
      ['rd', 'drag', { amount: 0.1 }],
      ['rg', 'ground', { height: 0.03, bounce: 0.3, friction: 0.6 }],
      ['rr', 'render', { type: 'Debris', ramp: rp([0, '#5b5045'], [1, '#2a241f']), rampSrc: 'Age', intensity: 1, opacity: 1, additive: 0, fadeIn: 0.01, fadeOut: 0.2, detail: 1, warp: 0.5, scale: 1, lit: 1, emissive: 0, soft: 0, order: 2 }],
    ] },
    { y: 150, items: [
      ['fe', 'emitter', { shape: 'Point', py: 0.3, rate: 0, burst: 1, life: 0.2, speed: 0, psize: 1.8, psizeVar: 0, temp: 1, cooling: 0, randRot: 0, max: 4 }],
      ['fr', 'render', { type: 'Flash', ramp: FLASH, rampSrc: 'Age', intensity: 2.5, hdr: 1.5, additive: 1, fadeIn: 0.05, fadeOut: 0.8, soft: 0, order: 5 }],
    ] },
  ],
  [],
  [],
  { loop: 4.5, exposure: 1, bloom: 0.4, bloomRadius: 0.5, bloomThreshold: 1, ambient: 0.9, sun: 1.6, sunAz: 60, sunEl: 28, sunColor: '#ffe6c4', bgColor: '#9aa7b3', fog: 0.015, ground: 'Concrete', vignette: 0.5, grain: 0.04, aberration: 0.1 },
);

const vortex = build('Plasma Vortex',
  [
    { y: 0, items: [
      ['ve', 'emitter', { shape: 'Disc', size: 1.6, py: 0.1, rate: 380, life: 3, lifeVar: 0.4, speed: 0.2, speedVar: 0.5, spread: 20, psize: 0.03, psizeVar: 0.5, temp: 1, tempVar: 0.25, cooling: 0.35, max: 4000 }],
      ['vv', 'vortex', { cx: 0, cz: 0, strength: 5, pull: 2.5, radius: 1.5 }],
      ['vb', 'buoyancy', { lift: 1.2, base: 1.4 }],
      ['vd', 'drag', { amount: 0.6 }],
      ['vt', 'turbulence', { strength: 1.5, scale: 0.8, speed: 0.6, detail: 0.4 }],
      ['vr', 'render', sparkRender({ ramp: BLUE, intensity: 1.6, hdr: 1.2, stretch: 0.1, fadeOut: 0.5 })],
    ] },
    { y: 50, items: [
      ['ge', 'emitter', { shape: 'Disc', size: 1.2, py: 0.3, rate: 28, life: 2.2, lifeVar: 0.3, speed: 0.2, spread: 20, psize: 0.9, psizeVar: 0.3, temp: 0.5, cooling: 0.3, max: 200 }],
      ['gv', 'vortex', { strength: 3, pull: 1.5, radius: 1.5 }],
      ['gb', 'buoyancy', { lift: 0, base: 1 }],
      ['gr', 'render', { type: 'Glow', ramp: rp([0, '#1a45ff'], [1, '#0a1a88']), rampSrc: 'Age', intensity: 0.12, hdr: 0, additive: 1, fadeIn: 0.3, fadeOut: 0.6, soft: 0 }],
    ] },
  ],
  [
    { id: 'nf', type: 'noise', x: 0, y: 160, params: { freq: 3, amp: 0.3, offset: 1, octaves: 2 } },
    { id: 'mf', type: 'math', x: 230, y: 160, params: { op: 'Mul', b: 90 } },
    { id: 'L1', type: 'light', x: 460, y: 160, params: { px: 0, py: 1.2, pz: 0, color: '#3a7bff' } },
  ],
  [['nf', 'mf', 'a'], ['mf', 'L1', 'intensity']],
  { loop: 0, exposure: 1, bloom: 0.5, bloomRadius: 0.5, bloomThreshold: 1, ambient: 0.05, sun: 0.1, sunColor: '#6a8cff', bgColor: '#02030a', fog: 0.03, ground: 'Grid', vignette: 0.8, grain: 0.05, aberration: 0.4 },
);

const shower = build('Spark Shower',
  [
    { y: 0, items: [
      ['se', 'emitter', { shape: 'Disc', size: 0.06, py: 3.3, rate: 520, life: 2.4, lifeVar: 0.3, speed: 1.1, speedVar: 0.5, spread: 22, psize: 0.022, psizeVar: 0.5, temp: 1, tempVar: 0.2, cooling: 0.7, max: 3500, seed: 5 }],
      ['sf', 'force', { fx: 0, fy: -9.8, fz: 0 }],
      ['sd', 'drag', { amount: 0.15 }],
      ['sc', 'collider', { shape: 'Sphere', py: 0.95, radius: 0.7, bounce: 0.35, friction: 0.12, color: '#8c867f' }],
      ['sg', 'ground', { height: 0, bounce: 0.3, friction: 0.5 }],
      ['sr', 'render', sparkRender({ intensity: 5, stretch: 0.06, fadeOut: 0.4 })],
    ] },
    { y: 50, items: [
      ['ge', 'emitter', { shape: 'Point', py: 3.3, rate: 24, life: 0.45, lifeVar: 0.3, speed: 0.05, psize: 0.55, psizeVar: 0.3, temp: 1, cooling: 0, max: 60 }],
      ['gr', 'render', { type: 'Glow', ramp: rp([0, '#ff5a0a'], [1, '#ffb347']), rampSrc: 'Age', intensity: 0.5, hdr: 0.5, additive: 1, fadeIn: 0.2, fadeOut: 0.6, soft: 0, order: 5 }],
    ] },
  ],
  [
    { id: 'nf', type: 'noise', x: 0, y: 160, params: { freq: 9, amp: 0.35, offset: 1, octaves: 2 } },
    { id: 'mf', type: 'math', x: 230, y: 160, params: { op: 'Mul', b: 90 } },
    { id: 'L1', type: 'light', x: 460, y: 160, params: { px: 0, py: 2.6, pz: 0.3, color: '#ff8a3a' } },
  ],
  [['nf', 'mf', 'a'], ['mf', 'L1', 'intensity']],
  { loop: 0, exposure: 1.05, bloom: 0.55, bloomRadius: 0.5, bloomThreshold: 1, ambient: 0.08, sun: 0.15, sunAz: 30, sunEl: 35, sunColor: '#8fa8ff', bgColor: '#030405', fog: 0.03, ground: 'Concrete', vignette: 0.8, grain: 0.06, aberration: 0.25 },
);

// sparks pouring over a slowly turning built-in mesh collider (signed distance field, same on CPU and GPU)
const knot = build('Molten Knot',
  [
    { y: 0, items: [
      ['ke', 'emitter', { shape: 'Disc', size: 0.22, py: 3.6, rate: 900, life: 2.2, lifeVar: 0.3, speed: 0.6, speedVar: 0.5, spread: 14, psize: 0.02, psizeVar: 0.5, temp: 1, tempVar: 0.2, cooling: 0.8, max: 4000, seed: 11 }],
      ['kf', 'force', { fx: 0, fy: -9.8, fz: 0 }],
      ['kd', 'drag', { amount: 0.12 }],
      ['kc', 'collider', { shape: 'Mesh', mesh: '@knot', size: 2.3, py: 1.3, rx: 62, bounce: 0.3, friction: 0.15, color: '#5f5a55' }],
      ['kg', 'ground', { height: 0, bounce: 0.25, friction: 0.5 }],
      ['kr', 'render', sparkRender({ intensity: 5, stretch: 0.05, fadeOut: 0.45 })],
    ] },
  ],
  [
    { id: 'kt', type: 'time', x: 690, y: 120, params: { speed: 10, offset: 0 } },
    { id: 'L1', type: 'light', x: 460, y: 160, params: { px: 0, py: 3.2, pz: 0.6, color: '#ff8a3a', intensity: 60 } },
  ],
  [['kt', 'kc', 'ry']],
  { loop: 0, exposure: 1.05, bloom: 0.55, bloomRadius: 0.5, bloomThreshold: 1, ambient: 0.1, sun: 0.25, sunAz: 30, sunEl: 35, sunColor: '#8fa8ff', bgColor: '#030405', fog: 0.03, ground: 'Concrete', vignette: 0.8, grain: 0.06, aberration: 0.25 },
);

// glowing embers poured into a glass sphere: Separation keeps them from collapsing into a point, so they fill it like a liquid
const jar = build('Ember Jar',
  [
    { y: 0, items: [
      ['je', 'emitter', { shape: 'Disc', size: 0.06, py: 1.85, rate: 400, duration: 7, life: 30, lifeVar: 0, speed: 0.3, speedVar: 0.3, spread: 8, dirMode: 'Up', psize: 0.04, psizeVar: 0.3, temp: 1, tempVar: 0.15, cooling: 0.1, max: 3000, seed: 3 }],
      ['jf', 'force', { fx: 0, fy: -9.8, fz: 0 }],
      ['js', 'separate', { strength: 30, density: 1, visc: 3, px: 0, py: 1.05, pz: 0, size: 2.3, res: '32', show: false }],
      ['jd', 'drag', { amount: 0.6 }],
      ['jc', 'collider', { shape: 'Sphere', mode: 'Inside', py: 1.05, radius: 1, bounce: 0.1, friction: 0.4, display: 'Wire', color: '#3c4652', pradius: 0.5 }],
      ['jr', 'render', sparkRender({ intensity: 1.1, hdr: 0.4, additive: 0.6, stretch: 0.01, fadeIn: 0.05, fadeOut: 0.02 })],
    ] },
  ],
  [
    { id: 'L1', type: 'light', x: 460, y: 160, params: { px: 0, py: 1, pz: 0, color: '#ff7a2a', intensity: 20 } },
  ],
  [],
  { loop: 0, exposure: 1.05, bloom: 0.6, bloomRadius: 0.5, bloomThreshold: 1, ambient: 0.1, sun: 0.2, sunAz: 30, sunEl: 35, sunColor: '#8fa8ff', bgColor: '#030405', fog: 0.03, ground: 'Concrete', vignette: 0.8, grain: 0.06, aberration: 0.25 },
);

export const PRESETS: Record<string, Graph> = {
  Campfire: campfire,
  Explosion: explosion,
  'Oil Fire / Plume': oilFire,
  'Grinder Sparks': grinder,
  'Dust Impact': dust,
  'Plasma Vortex': vortex,
  'Spark Shower': shower,
  'Molten Knot': knot,
  'Ember Jar': jar,
};

export const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));
