import { sanitizeKeys, type Key } from './anim';
import { SEP_RES } from './sepgrid';
import { SDF_RES, isBuiltinMesh, sanitizeMesh, type MeshAsset } from './meshsdf';
import type { GFrame, GLink, GNode, Graph, NodeDef, ParamDef, ParamValue, RampStop } from './types';

type Extra = Partial<ParamDef>;
const F = (key: string, label: string, def: number, min?: number, max?: number, step = 0.01, o: Extra = {}): ParamDef => ({
  key, label, type: 'float', def, min, max, step, ...o,
});
const S = (key: string, label: string, options: string[], def: string, o: Extra = {}): ParamDef => ({
  key, label, type: 'select', options, def, ...o,
});
const B = (key: string, label: string, def: boolean): ParamDef => ({ key, label, type: 'bool', def });
const C = (key: string, label: string, def: string, o: Extra = {}): ParamDef => ({ key, label, type: 'color', def, ...o });
const R = (key: string, label: string, def: RampStop[]): ParamDef => ({ key, label, type: 'ramp', def });

export const SHAPES = ['Point', 'Sphere', 'Hemisphere', 'Disc', 'Ring', 'Box'];
export const RENDER_TYPES = ['Smoke', 'Fire', 'Spark', 'Flash', 'Shockwave', 'Glow', 'Debris'];

const DEFAULT_RAMP: RampStop[] = [
  { p: 0, c: '#1a0400' },
  { p: 0.35, c: '#c8420a' },
  { p: 0.7, c: '#ffae3a' },
  { p: 1, c: '#fff4d8' },
];

const list: NodeDef[] = [
  {
    type: 'emitter', title: 'Emitter', cat: 'Emitter', out: 'particles',
    params: [
      S('shape', 'Shape', SHAPES, 'Sphere', { socket: false }),
      F('size', 'Shape Size', 0.3, 0, 20),
      F('surface', 'Surface', 0, 0, 1, 0.01, { when: { key: 'shape', in: ['Sphere', 'Hemisphere', 'Disc'] } }),
      F('px', 'Pos X', 0, -20, 20), F('py', 'Pos Y', 0, -2, 20), F('pz', 'Pos Z', 0, -20, 20),
      F('rate', 'Rate /s', 60, 0, 1000, 1),
      F('burst', 'Burst', 0, 0, 5000, 1),
      F('delay', 'Delay', 0, 0, 30, 0.01, { socket: false }),
      F('duration', 'Duration', 0, 0, 30, 0.01, { socket: false }),
      F('life', 'Life', 2, 0.05, 30),
      F('lifeVar', 'Life Var', 0.3, 0, 1),
      S('dirMode', 'Direction', ['Up', 'Radial'], 'Up', { socket: false }),
      F('speed', 'Speed', 1, 0, 60),
      F('speedVar', 'Speed Var', 0.3, 0, 1),
      F('spread', 'Spread °', 30, 0, 180, 1),
      F('psize', 'Size', 0.5, 0.001, 10),
      F('psizeVar', 'Size Var', 0.3, 0, 1),
      F('temp', 'Temperature', 1, 0, 4),
      F('tempVar', 'Temp Var', 0.2, 0, 1),
      F('cooling', 'Cooling', 0.5, 0, 6),
      F('spin', 'Spin', 0, -20, 20),
      F('randRot', 'Rand Rot', 1, 0, 1),
      S('sim', 'Simulation', ['CPU', 'GPU'], 'CPU', { socket: false }),
      F('max', 'Max Count', 4000, 1, 40000, 1, { socket: false, when: { key: 'sim', in: ['CPU'] } }),
      F('gpuCount', 'GPU Count', 200000, 1000, 1048576, 1000, { socket: false, when: { key: 'sim', in: ['GPU'] } }),
      F('gpuMul', 'Density ×', 20, 1, 1000, 1, { when: { key: 'sim', in: ['GPU'] } }),
      F('seed', 'Seed', 1, 0, 9999, 1, { socket: false }),
    ],
  },
  { type: 'force', title: 'Force', cat: 'Modifier', in: { type: 'particles', label: 'Particles' }, out: 'particles',
    params: [F('fx', 'Force X', 0, -50, 50), F('fy', 'Force Y', -9.8, -50, 50), F('fz', 'Force Z', 0, -50, 50)] },
  { type: 'drag', title: 'Drag', cat: 'Modifier', in: { type: 'particles', label: 'Particles' }, out: 'particles',
    params: [F('amount', 'Amount', 1, 0, 10)] },
  { type: 'turbulence', title: 'Turbulence', cat: 'Modifier', in: { type: 'particles', label: 'Particles' }, out: 'particles',
    params: [
      F('strength', 'Strength', 2, 0, 40), F('scale', 'Scale', 0.8, 0.02, 6), F('speed', 'Evolution', 0.4, 0, 4),
      F('detail', 'Detail', 0.5, 0, 1), F('ageBias', 'Age Bias', 0, 0, 1),
    ] },
  { type: 'buoyancy', title: 'Buoyancy', cat: 'Modifier', in: { type: 'particles', label: 'Particles' }, out: 'particles',
    params: [F('lift', 'Heat Lift', 3, -20, 20), F('base', 'Base Lift', 0, -20, 20)] },
  { type: 'vortex', title: 'Vortex', cat: 'Modifier', in: { type: 'particles', label: 'Particles' }, out: 'particles',
    params: [
      F('cx', 'Center X', 0, -20, 20), F('cz', 'Center Z', 0, -20, 20), F('strength', 'Swirl', 4, -40, 40),
      F('pull', 'Pull', 0, -40, 40), F('radius', 'Radius', 2, 0.05, 30),
    ] },
  { type: 'pointforce', title: 'Point Force', cat: 'Modifier', in: { type: 'particles', label: 'Particles' }, out: 'particles',
    params: [
      F('px', 'Pos X', 0, -20, 20), F('py', 'Pos Y', 1, -2, 20), F('pz', 'Pos Z', 0, -20, 20),
      F('strength', 'Strength', 5, -100, 100), F('radius', 'Radius', 3, 0, 30),
    ] },
  { type: 'wind', title: 'Wind', cat: 'Modifier', in: { type: 'particles', label: 'Particles' }, out: 'particles',
    params: [
      F('wx', 'Wind X', 1, -20, 20), F('wy', 'Wind Y', 0, -20, 20), F('wz', 'Wind Z', 0, -20, 20),
      F('gust', 'Gust', 0.5, 0, 2), F('gustFreq', 'Gust Freq', 0.3, 0, 5), F('influence', 'Influence', 1, 0, 10),
    ] },
  { type: 'ground', title: 'Ground', cat: 'Modifier', in: { type: 'particles', label: 'Particles' }, out: 'particles',
    params: [F('height', 'Height', 0, -2, 10), F('bounce', 'Bounce', 0.4, 0, 1), F('friction', 'Friction', 0.3, 0, 1), F('pradius', 'Particle Radius ×', 0, 0, 2), B('kill', 'Kill On Hit', false)] },
  { type: 'collider', title: 'Collider', cat: 'Modifier', in: { type: 'particles', label: 'Particles' }, out: 'particles',
    params: [
      S('shape', 'Shape', ['Sphere', 'Box', 'Mesh'], 'Sphere', { socket: false }),
      { key: 'mesh', label: 'Mesh', type: 'mesh', def: '@knot', when: { key: 'shape', in: ['Mesh'] } },
      S('mode', 'Keep', ['Outside', 'Inside'], 'Outside', { socket: false }),
      F('px', 'Pos X', 0, -20, 20), F('py', 'Pos Y', 1, -2, 20), F('pz', 'Pos Z', 0, -20, 20),
      F('radius', 'Radius', 0.6, 0.01, 20, 0.01, { when: { key: 'shape', in: ['Sphere'] } }),
      F('sx', 'Width', 1, 0.01, 40, 0.01, { when: { key: 'shape', in: ['Box'] } }),
      F('sy', 'Height', 1, 0.01, 40, 0.01, { when: { key: 'shape', in: ['Box'] } }),
      F('sz', 'Depth', 1, 0.01, 40, 0.01, { when: { key: 'shape', in: ['Box'] } }),
      F('size', 'Size', 2, 0.01, 40, 0.01, { when: { key: 'shape', in: ['Mesh'] } }),
      F('rx', 'Rot X °', 0, -180, 180, 1, { when: { key: 'shape', in: ['Box', 'Mesh'] } }),
      F('ry', 'Rot Y °', 0, -180, 180, 1, { when: { key: 'shape', in: ['Box', 'Mesh'] } }),
      F('rz', 'Rot Z °', 0, -180, 180, 1, { when: { key: 'shape', in: ['Box', 'Mesh'] } }),
      S('res', 'SDF Res', SDF_RES, '48', { socket: false, when: { key: 'shape', in: ['Mesh'] } }),
      F('bounce', 'Bounce', 0.4, 0, 1), F('friction', 'Friction', 0.3, 0, 1),
      F('pradius', 'Particle Radius ×', 0, 0, 2),
      B('kill', 'Kill On Hit', false),
      S('display', 'Display', ['Solid', 'Wire', 'Hidden'], 'Solid', { socket: false }),
      C('color', 'Color', '#77716b', { when: { key: 'display', in: ['Solid', 'Wire'] } }),
    ] },
  { type: 'separate', title: 'Separation', cat: 'Modifier', in: { type: 'particles', label: 'Particles' }, out: 'particles',
    params: [
      F('strength', 'Strength', 12, 0, 200, 0.1),
      F('density', 'Target Density', 1, 0.05, 50, 0.05),
      F('visc', 'Viscosity', 0, 0, 30),
      F('px', 'Center X', 0, -20, 20), F('py', 'Center Y', 1.5, -2, 20), F('pz', 'Center Z', 0, -20, 20),
      F('size', 'Domain Size', 4, 0.1, 60),
      S('res', 'Grid Res', SEP_RES, '32', { socket: false }),
      B('show', 'Show Domain', true),
    ] },
  { type: 'size', title: 'Size Over Life', cat: 'Modifier', in: { type: 'particles', label: 'Particles' }, out: 'particles',
    params: [F('start', 'Start ×', 1, 0, 10), F('end', 'End ×', 0.3, 0, 10), F('curve', 'Curve', 1, 0.1, 5)] },
  {
    type: 'render', title: 'Render', cat: 'Render', in: { type: 'particles', label: 'Particles' }, out: 'layer',
    params: [
      S('type', 'Material', RENDER_TYPES, 'Smoke', { socket: false }),
      S('orient', 'Orientation', ['Billboard', 'Ground'], 'Billboard', { socket: false }),
      R('ramp', 'Color Ramp', DEFAULT_RAMP),
      S('rampSrc', 'Ramp By', ['Age', 'Heat', 'Blackbody'], 'Heat', { socket: false }),
      F('kelvin', 'Peak Kelvin', 1900, 900, 6500, 10, { when: { key: 'rampSrc', in: ['Blackbody'] } }),
      F('intensity', 'Intensity', 1.5, 0, 40),
      F('hdr', 'Core Boost', 1, 0, 8),
      F('opacity', 'Opacity', 1, 0, 1),
      F('additive', 'Additive', 0.8, 0, 1),
      F('fadeIn', 'Fade In', 0.08, 0, 1),
      F('fadeOut', 'Fade Out', 0.5, 0, 1),
      F('erode', 'Erosion', 0.6, 0, 1, 0.01, { when: { key: 'type', in: ['Smoke', 'Fire'] } }),
      F('detail', 'Detail', 1.1, 0, 2, 0.01, { when: { key: 'type', in: ['Smoke', 'Fire', 'Debris'] } }),
      F('warp', 'Warp', 0.5, 0, 1.5, 0.01, { when: { key: 'type', in: ['Smoke', 'Fire', 'Debris'] } }),
      F('scale', 'Noise Scale', 1, 0.2, 4, 0.01, { when: { key: 'type', in: ['Smoke', 'Fire', 'Debris'] } }),
      F('stretch', 'Streak', 0.05, 0, 1, 0.005, { when: { key: 'type', in: ['Spark'] } }),
      F('haze', 'Heat Haze', 0, 0, 3, 0.01, { when: { key: 'type', in: ['Fire', 'Glow'] } }),
      F('emitLight', 'Emit Light', 0, 0, 10, 0.01, { when: { key: 'type', in: ['Fire', 'Spark', 'Glow', 'Flash'] } }),
      F('lit', 'Lighting', 1, 0, 1, 0.01, { when: { key: 'type', in: ['Smoke', 'Debris'] } }),
      F('emissive', 'Heat Glow', 0, 0, 10, 0.01, { when: { key: 'type', in: ['Smoke', 'Debris'] } }),
      F('shadow', 'Shadow Density', 1, 0, 4, 0.01, { when: { key: 'type', in: ['Smoke', 'Debris'] } }),
      F('scatter', 'Forward Scatter', 0.35, 0, 0.9, 0.01, { when: { key: 'type', in: ['Smoke', 'Debris'] } }),
      F('soft', 'Soft Fade', 0.1, 0, 3),
      F('order', 'Order', 0, -10, 10, 1, { socket: false }),
    ],
  },
  {
    type: 'light', title: 'Light', cat: 'Render', out: 'layer',
    params: [
      F('px', 'Pos X', 0, -20, 20), F('py', 'Pos Y', 1, -2, 20), F('pz', 'Pos Z', 0, -20, 20),
      C('color', 'Color', '#ff9a45'), F('intensity', 'Intensity', 50, 0, 5000, 0.1),
    ],
  },
  // ---------- scalar generators ----------
  { type: 'value', title: 'Value', cat: 'Value', out: 'float', params: [F('v', 'Value', 1, -1000, 1000, 0.001)] },
  { type: 'time', title: 'Time', cat: 'Value', out: 'float', params: [F('speed', 'Speed', 1, -10, 10), F('offset', 'Offset', 0, -100, 100)] },
  { type: 'sine', title: 'Sine', cat: 'Value', out: 'float', params: [F('freq', 'Frequency', 1, 0, 30), F('amp', 'Amplitude', 1, -100, 100), F('offset', 'Offset', 0, -100, 100), F('phase', 'Phase', 0, 0, 1)] },
  { type: 'noise', title: 'Noise', cat: 'Value', out: 'float', params: [F('freq', 'Frequency', 2, 0, 60), F('amp', 'Amplitude', 0.3, -100, 100), F('offset', 'Offset', 1, -100, 100), F('octaves', 'Octaves', 3, 1, 4, 1), F('seed', 'Seed', 0, 0, 100, 1)] },
  { type: 'envelope', title: 'Envelope', cat: 'Value', out: 'float', params: [F('delay', 'Delay', 0, 0, 30), F('attack', 'Attack', 0.05, 0, 10), F('hold', 'Hold', 0.05, 0, 10), F('decay', 'Decay', 1, 0.01, 30), F('curve', 'Curve', 2, 0.1, 8), F('amp', 'Amplitude', 1, -5000, 5000, 0.1)] },
  { type: 'math', title: 'Math', cat: 'Value', out: 'float', params: [S('op', 'Operation', ['Add', 'Sub', 'Mul', 'Div', 'Min', 'Max', 'Pow'], 'Mul', { socket: false }), F('a', 'A', 1, -1000, 1000, 0.001), F('b', 'B', 1, -1000, 1000, 0.001)] },
  { type: 'remap', title: 'Remap', cat: 'Value', out: 'float', params: [F('x', 'Input', 0, -1000, 1000, 0.001), F('inMin', 'In Min', 0, -1000, 1000), F('inMax', 'In Max', 1, -1000, 1000), F('outMin', 'Out Min', 0, -1000, 1000), F('outMax', 'Out Max', 1, -1000, 1000), B('clamp', 'Clamp', true)] },
  // ---------- output ----------
  {
    type: 'output', title: 'Output', cat: 'Output', in: { type: 'layer', label: 'Layers', multi: true },
    params: [
      F('loop', 'Loop (s)', 0, 0, 60, 0.01, { socket: false }),
      F('exposure', 'Exposure', 1, 0.05, 6),
      F('bloom', 'Bloom', 0.7, 0, 3),
      F('bloomRadius', 'Bloom Radius', 0.7, 0, 1),
      F('bloomThreshold', 'Bloom Thresh', 0.8, 0, 4),
      F('ambient', 'Ambient', 0.15, 0, 3),
      F('sun', 'Sun', 0.3, 0, 6),
      F('sunAz', 'Sun Azimuth', 40, -180, 180, 1),
      F('sunEl', 'Sun Elevation', 35, 0, 90, 1),
      C('sunColor', 'Sun Color', '#a9bcff'),
      C('bgColor', 'Background', '#05070b'),
      F('fog', 'Fog', 0.03, 0, 0.5, 0.001),
      S('ground', 'Ground', ['None', 'Concrete', 'Grid'], 'Concrete', { socket: false }),
      S('toneMap', 'Tone Map', ['ACES', 'AgX', 'Neutral'], 'ACES', { socket: false }),
      F('vignette', 'Vignette', 0.6, 0, 2),
      F('grain', 'Grain', 0.05, 0, 0.5),
      F('aberration', 'Aberration', 0.15, 0, 2),
    ],
  },
];

export const FRAME_COLORS = ['#3a3f47', '#5b4a2e', '#2e4a5b', '#2f5240', '#5b2e3c', '#463466'];
export const FRAME_MIN_W = 120;
export const FRAME_MIN_H = 60;

export const DEFS: Record<string, NodeDef> = Object.fromEntries(list.map((d) => [d.type, d]));
export const DEF_LIST = list;

export function defaultParams(type: string): Record<string, ParamValue> {
  const d = DEFS[type];
  const out: Record<string, ParamValue> = {};
  if (!d) return out;
  for (const p of d.params) out[p.key] = Array.isArray(p.def) ? p.def.map((s) => ({ ...s })) : p.def;
  return out;
}

export function isFloatSocket(p: ParamDef) {
  return p.type === 'float' && p.socket !== false;
}

export function visibleParams(def: NodeDef, params: Record<string, ParamValue>): ParamDef[] {
  return def.params.filter((p) => !p.when || p.when.in.includes(String(params[p.when.key] ?? defaultParams(def.type)[p.when.key])));
}

const HEX = /^#[0-9a-f]{6}$/i;

/** Coerce a raw (possibly hand-edited / imported) param value to the shape its def expects. */
function sanitizeParam(p: ParamDef, v: unknown): ParamValue {
  switch (p.type) {
    case 'float': {
      const x = typeof v === 'number' ? v : typeof v === 'string' ? parseFloat(v) : NaN;
      if (!Number.isFinite(x)) return p.def;
      let r = x;
      if (p.min !== undefined) r = Math.max(p.min, r);
      if (p.max !== undefined) r = Math.min(p.max, r);
      return r;
    }
    case 'select':
      return typeof v === 'string' && p.options?.includes(v) ? v : p.def;
    case 'bool':
      return typeof v === 'boolean' ? v : p.def;
    case 'color':
      return typeof v === 'string' && HEX.test(v) ? v.toLowerCase() : p.def;
    case 'mesh':
      return typeof v === 'string' && v.length > 0 && v.length <= 64 ? v : p.def;
    case 'ramp': {
      const def = (p.def as RampStop[]).map((s) => ({ ...s }));
      if (!Array.isArray(v)) return def;
      const stops = v
        .filter((s): s is RampStop => !!s && typeof s.c === 'string' && HEX.test(s.c) && Number.isFinite(Number(s.p)))
        .map((s) => ({ p: Math.max(0, Math.min(1, Number(s.p))), c: s.c.toLowerCase() }));
      return stops.length ? stops : def;
    }
  }
}

/** Throws a readable error if `g` is clearly not an effect graph (used for user imports). */
export function assertGraphLike(g: unknown): void {
  if (!g || typeof g !== 'object' || !Array.isArray((g as { nodes?: unknown }).nodes)) {
    throw new Error('Not an effect graph: expected an object with a "nodes" array');
  }
}

/**
 * Makes imported / persisted JSON safe:
 * - drops unknown node types and duplicate ids
 * - fills in missing params and coerces wrong-typed / out-of-range values
 * - guarantees exactly one Output node
 * - drops links that point to missing nodes/ports, mismatch socket types, or overfill single inputs
 */
export function normalizeGraph(g: any): Graph {
  const nodes: GNode[] = [];
  const seen = new Set<string>();
  let hasOutput = false;
  for (const n of Array.isArray(g?.nodes) ? g.nodes : []) {
    const def = n && DEFS[n.type];
    if (!def) continue;
    const id = String(n.id ?? '');
    if (!id || seen.has(id)) continue;
    if (def.type === 'output') {
      if (hasOutput) continue;
      hasOutput = true;
    }
    seen.add(id);
    const raw = n.params && typeof n.params === 'object' ? n.params : {};
    const params: Record<string, ParamValue> = {};
    for (const p of def.params) params[p.key] = sanitizeParam(p, raw[p.key]);
    const node: GNode = { id, type: n.type, x: Number(n.x) || 0, y: Number(n.y) || 0, params, collapsed: !!n.collapsed };
    if (n.anim && typeof n.anim === 'object') {
      const anim: Record<string, Key[]> = {};
      for (const p of def.params) {
        if (!isFloatSocket(p)) continue; // structural params (max, seed, loop…) are not animatable
        const keys = sanitizeKeys(n.anim[p.key], p.min, p.max);
        if (keys) anim[p.key] = keys;
      }
      if (Object.keys(anim).length) node.anim = anim;
    }
    nodes.push(node);
  }
  if (!hasOutput) {
    const x = nodes.reduce((m, n) => Math.max(m, n.x + 270), 0);
    let id = 'out';
    while (seen.has(id)) id += '_';
    nodes.push({ id, type: 'output', x, y: 0, params: defaultParams('output') });
  }

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const linkIds = new Set<string>();
  const filled = new Set<string>();
  const links: GLink[] = [];
  const rawLinks: any[] = Array.isArray(g?.links) ? g.links : [];
  rawLinks.forEach((l, i) => {
    const from = byId.get(String(l?.from)), to = byId.get(String(l?.to));
    if (!from || !to || from.id === to.id) return;
    const out = DEFS[from.type].out;
    const tdef = DEFS[to.type];
    const port = String(l.port ?? 'in');
    let multi = false;
    if (port === 'in') {
      if (!tdef.in || tdef.in.type !== out) return;
      multi = !!tdef.in.multi;
    } else {
      const p = tdef.params.find((q) => q.key === port);
      if (!p || !isFloatSocket(p) || out !== 'float') return;
    }
    const slot = to.id + '|' + port;
    const pair = from.id + '>' + slot;
    if (filled.has(multi ? pair : slot)) return;
    filled.add(multi ? pair : slot);
    let id = String(l.id ?? 'l' + i);
    while (linkIds.has(id)) id += '_';
    linkIds.add(id);
    links.push({ id, from: from.id, to: to.id, port });
  });
  const frames: GFrame[] = [];
  const frameIds = new Set<string>();
  for (const f of Array.isArray(g?.frames) ? g.frames : []) {
    if (!f || typeof f !== 'object') continue;
    let id = String(f.id ?? '') || 'f' + frames.length;
    while (frameIds.has(id) || seen.has(id)) id += '_';
    frameIds.add(id);
    const num = (v: unknown, d: number) => (Number.isFinite(Number(v)) ? Number(v) : d);
    frames.push({
      id,
      x: num(f.x, 0), y: num(f.y, 0),
      w: Math.max(FRAME_MIN_W, num(f.w, 300)), h: Math.max(FRAME_MIN_H, num(f.h, 200)),
      title: typeof f.title === 'string' ? f.title.slice(0, 200) : 'Frame',
      text: typeof f.text === 'string' ? f.text.slice(0, 5000) : '',
      color: typeof f.color === 'string' && HEX.test(f.color) ? f.color.toLowerCase() : FRAME_COLORS[0],
    });
  }
  const out: Graph = { version: 1, name: typeof g?.name === 'string' ? g.name : 'Untitled', nodes, links };
  if (frames.length) out.frames = frames;
  // keep only valid meshes that a Collider actually uses; a Collider pointing at a missing one falls back to the default
  const meshes: Record<string, MeshAsset> = {};
  const rawMeshes = g?.meshes && typeof g.meshes === 'object' ? g.meshes : {};
  for (const n of nodes) {
    if (n.type !== 'collider') continue;
    const k = n.params.mesh as string;
    if (isBuiltinMesh(k) || Object.prototype.hasOwnProperty.call(meshes, k)) continue;
    const m = Object.prototype.hasOwnProperty.call(rawMeshes, k) ? sanitizeMesh(rawMeshes[k]) : null;
    if (m) meshes[k] = m; else n.params.mesh = '@knot';
  }
  if (Object.keys(meshes).length) out.meshes = meshes;
  return out;
}
