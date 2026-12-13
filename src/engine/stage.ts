import * as THREE from 'three';
import { meshData, meshKey, onSdfReady } from './meshsdf';
import { installSdfWorker } from './sdfbaker';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { DEFS, RENDER_TYPES, defaultParams } from './defs';
import { Evaluator } from './evaluator';
import { getNoiseTile } from './noise';
import { PARTICLE_FRAG, PARTICLE_VERT, PARTICLE_VERT_GPU, FILM_FRAG, FILM_VERT, HAZE_COMPOSITE_FRAG, HAZE_FRAG } from './shaders';
import { GpuSim, gpuSimSupported } from './gpusim';
import { GpuSorter } from './gpusort';
import { blackbodyRamp } from './blackbody';
import { LUMA, emissionOf, type Emission } from './emission';
import { VOL_SPLAT_FRAG, VolumeShadow, receiveVolumeShadow, type VolBounds } from './volshadow';
import { SimClient, type SimFrame } from './simclient';
import { MAX_ADVANCE, MAX_LIGHTS, OFF_DATA, OFF_POS, OFF_TEMP, OFF_VEL, STRIDE, SimCore, compileGraph, graphSig, type LayerSpec, type View } from './simcore';
import { buildZip, type ZipEntry } from '../utils/zip';
import type { Graph, RampStop } from './types';

const makeRuntime = () => ({
  values: new Map<string, number>(),
  counts: new Map<string, number>(),
  fps: 0,
  total: 0,
  time: 0,
  /** wall-clock ms the last simulation step took */
  simMs: 0,
  simMode: 'worker' as 'worker' | 'main',
  /** float render targets available → emitters set to GPU run on the GPU */
  gpuSim: false,
  /** live particles in GPU layers */
  gpuTotal: 0,
  /** gpuTotal is an exact readback (false: estimate from emission bookkeeping) */
  gpuExact: true,
});
/** Live stats of the editor's viewport stage (read by the UI). */
export const runtime = makeRuntime();

type Freed = { id: string; sig: string; buf: Float32Array };

/** Best container/codec the browser's MediaRecorder supports (WebM in Chromium/Firefox, MP4 in Safari). */
export function pickVideoMime(): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  const cands = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4;codecs=avc1', 'video/mp4'];
  return cands.find((m) => MediaRecorder.isTypeSupported(m)) ?? null;
}

export interface RecordOptions {
  fps?: number;
  /** bits per second */
  bitrate?: number;
  /** hard stop after this many seconds of wall time */
  maxSeconds?: number;
}

export type OfflineFormat = 'webm' | 'mp4' | 'png' | 'gif';
export interface OfflineOptions {
  width: number;
  height: number;
  fps: number;
  /** seconds of effect time */
  duration: number;
  format: OfflineFormat;
  quality?: 'medium' | 'high' | 'very-high';
  /** GIF only: ordered-dither strength, 0…255 levels (0 = off) */
  dither?: number;
  /** film grain on (default) — off for GIFs keeps them several times smaller */
  grain?: boolean;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}
export interface OfflineResult { blob: Blob; ext: string; frames: number; codec?: string }

const VIDEO_CODECS: Record<'webm' | 'mp4', ('vp9' | 'vp8' | 'av1' | 'avc' | 'hevc')[]> = {
  webm: ['vp9', 'vp8', 'av1'],
  mp4: ['avc', 'hevc', 'av1'],
};

/** Which container formats this browser can encode at the given size (WebCodecs). */
export async function supportedFormats(width: number, height: number): Promise<Record<OfflineFormat, string | null>> {
  const res: Record<OfflineFormat, string | null> = { webm: null, mp4: null, png: 'png', gif: 'gif' };
  if (typeof VideoEncoder === 'undefined') return res;
  const { getFirstEncodableVideoCodec } = await import('./encode');
  for (const f of ['webm', 'mp4'] as const) {
    try { res[f] = await getFirstEncodableVideoCodec(VIDEO_CODECS[f], { width, height }); } catch { res[f] = null; }
  }
  return res;
}

export interface Recording {
  /** 'loop' = restarted at t=0 and stops automatically after exactly one Output loop */
  mode: 'loop' | 'manual';
  mime: string;
  startedAt: number;
  done: Promise<Blob>;
}

/** colour ramp as 256 RGBA floats (linear) */
function buildRamp(stops: RampStop[]): Float32Array {
  const s = [...stops].sort((a, b) => a.p - b.p).map((x) => ({ p: x.p, c: new THREE.Color(x.c) }));
  if (!s.length) s.push({ p: 0, c: new THREE.Color(0xffffff) });
  const out = new Float32Array(256 * 4);
  const tmp = new THREE.Color();
  for (let i = 0; i < 256; i++) {
    const u = i / 255;
    let k = 0;
    while (k < s.length - 1 && s[k + 1].p < u) k++;
    const a = s[k], b = s[Math.min(k + 1, s.length - 1)];
    const t = b.p > a.p ? Math.min(1, Math.max(0, (u - a.p) / (b.p - a.p))) : 0;
    tmp.copy(a.c).lerp(b.c, t);
    out[i * 4] = tmp.r; out[i * 4 + 1] = tmp.g; out[i * 4 + 2] = tmp.b; out[i * 4 + 3] = 1;
  }
  return out;
}

/** Point lights: Light nodes take the first MAX_LIGHTS slots, layers with Emit Light fill the rest. */
export const LIGHT_SLOTS = 5;
/** Emit Light scale: Emit Light 1 on the Campfire's flames ≈ its hand-placed Light node (intensity ~70) */
const EMIT_K = 8.5;
const toHalf = (f: Float32Array) => Uint16Array.from(f, (v) => THREE.DataUtils.toHalfFloat(v));

const TONE_MAPS: Record<string, THREE.ToneMapping> = {
  ACES: THREE.ACESFilmicToneMapping, AgX: THREE.AgXToneMapping, Neutral: THREE.NeutralToneMapping,
};

type Shared = Record<string, THREE.IUniform>;

/**
 * One particle layer on the GPU. CPU layers: state lives in the simulation (worker) and arrives as packed
 * buffers. GPU layers: state lives in float textures owned by `gpu`, read directly by the vertex shader.
 */
class Layer {
  gpu: GpuSim | null = null;
  /** back-to-front ordering for non-additive GPU layers (created on demand) */
  private sorter: GpuSorter | null = null;
  private sorted = false;
  private sol = new THREE.Vector4();
  mesh: THREE.Mesh;
  geo: THREE.InstancedBufferGeometry;
  mat: THREE.ShaderMaterial;
  /** splat into the volume shadow map (smoke / debris casters; see volshadow.ts) */
  volMesh: THREE.Mesh;
  volMat: THREE.ShaderMaterial;
  /** casts a volume shadow this frame */
  casts = false;
  /** heat-haze splat (Fire / Glow layers with Heat Haze > 0) */
  hazeMesh: THREE.Mesh;
  hazeMat: THREE.ShaderMaterial;
  hazes = false;
  rampTex: THREE.DataTexture;
  rampKey = '';
  /** the same ramp on the CPU (for Emit Light) */
  rampF: Float32Array = new Float32Array(4).fill(1);
  n = 0;
  private ib: THREE.InstancedInterleavedBuffer;
  readonly id: string;
  readonly cap: number;
  readonly sig: string;

  constructor(spec: LayerSpec, shared: Shared, renderer: THREE.WebGLRenderer) {
    this.id = spec.id;
    this.cap = spec.cap;
    this.sig = spec.sig;
    const cap = spec.cap;
    const g = (this.geo = new THREE.InstancedBufferGeometry());
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    // single interleaved buffer → one GPU upload per frame (CPU layers only)
    this.ib = new THREE.InstancedInterleavedBuffer(new Float32Array(spec.gpu ? STRIDE : cap * STRIDE), STRIDE, 1);
    this.ib.setUsage(THREE.DynamicDrawUsage);
    if (spec.gpu) {
      this.gpu = new GpuSim(renderer, spec);
      g.instanceCount = this.gpu.cap; // dead slots are culled in the vertex shader
    } else {
      g.setAttribute('iPos', new THREE.InterleavedBufferAttribute(this.ib, 3, OFF_POS));
      g.setAttribute('iVel', new THREE.InterleavedBufferAttribute(this.ib, 3, OFF_VEL));
      g.setAttribute('iData', new THREE.InterleavedBufferAttribute(this.ib, 4, OFF_DATA));
      g.setAttribute('iTemp', new THREE.InterleavedBufferAttribute(this.ib, 1, OFF_TEMP));
      g.instanceCount = 0;
    }

    this.rampTex = new THREE.DataTexture(new Uint16Array(256 * 4), 256, 1, THREE.RGBAFormat, THREE.HalfFloatType);
    this.rampTex.minFilter = this.rampTex.magFilter = THREE.LinearFilter;
    this.rampTex.generateMipmaps = false;

    const f = (v: number) => ({ value: v });
    const gu: Shared = this.gpu
      ? {
          tPos: { value: null }, tVel: { value: null }, tAttr: { value: null }, tOrder: { value: null },
          uTexW: { value: this.gpu.side }, uSortW: { value: 0 }, uSOL: { value: this.sol },
        }
      : {};
    this.mat = new THREE.ShaderMaterial({
      vertexShader: this.gpu ? PARTICLE_VERT_GPU : PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      uniforms: {
        ...shared,
        ...gu,
        uRamp: { value: this.rampTex },
        uType: f(0), uRampSrc: f(0), uOpacity: f(1), uIntensity: f(1), uHdr: f(0), uAdditive: f(0),
        uFadeIn: f(0.1), uFadeOut: f(0.5), uErode: f(0.5), uDetail: f(1), uWarp: f(0.5), uScale: f(1),
        uLit: f(1), uEmissive: f(0), uSoft: f(0), uOrient: f(0), uStretch: f(0), uScatter: f(0.35),
        uGrow: { value: new THREE.Vector2(1, 0) },
      },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false;

    const mu = this.mat.uniforms;
    const pick = (...k: string[]) => Object.fromEntries(k.map((x) => [x, mu[x]]));
    this.volMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: this.gpu ? PARTICLE_VERT_GPU : PARTICLE_VERT,
      fragmentShader: VOL_SPLAT_FRAG,
      // the same uniform objects as the visible material, so both always agree (no sorting needed: additive)
      uniforms: {
        ...pick('uNoise', 'uSplatView', 'uSplatNear', 'uSplatRange', 'uType', 'uOpacity', 'uFadeIn', 'uFadeOut', 'uErode', 'uDetail', 'uScale', 'uSoft', 'uOrient', 'uStretch', 'uGrow'),
        ...(this.gpu ? { ...pick('tPos', 'tVel', 'tAttr', 'tOrder', 'uTexW', 'uSOL'), uSortW: f(0) } : {}),
        uShadow: f(1),
      },
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor,
    });
    this.volMesh = new THREE.Mesh(g, this.volMat);
    this.volMesh.frustumCulled = false;

    this.hazeMat = new THREE.ShaderMaterial({
      vertexShader: this.gpu ? PARTICLE_VERT_GPU : PARTICLE_VERT,
      fragmentShader: HAZE_FRAG,
      uniforms: {
        ...pick('uOpacity', 'uFadeIn', 'uFadeOut', 'uOrient', 'uStretch'),
        ...(this.gpu ? { ...pick('tPos', 'tVel', 'tAttr', 'tOrder', 'uTexW', 'uSOL'), uSortW: f(0) } : {}),
        uGrow: { value: new THREE.Vector2(1.8, 0.7) },
        uHaze: f(0),
      },
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor,
    });
    this.hazeMesh = new THREE.Mesh(g, this.hazeMat);
    this.hazeMesh.frustumCulled = false;
  }

  updateParams(ev: Evaluator) {
    const id = this.id, u = this.mat.uniforms;
    const N = (k: string) => ev.num(id, k);
    u.uType.value = Math.max(0, RENDER_TYPES.indexOf(ev.str(id, 'type')));
    u.uOrient.value = ev.str(id, 'orient') === 'Ground' ? 1 : 0;
    const src = ev.str(id, 'rampSrc');
    u.uRampSrc.value = src === 'Heat' || src === 'Blackbody' ? 1 : 0;
    u.uOpacity.value = N('opacity');
    u.uIntensity.value = N('intensity');
    u.uHdr.value = N('hdr');
    u.uAdditive.value = N('additive');
    u.uFadeIn.value = N('fadeIn');
    u.uFadeOut.value = N('fadeOut');
    u.uErode.value = N('erode');
    u.uDetail.value = N('detail');
    u.uWarp.value = N('warp');
    u.uScale.value = N('scale');
    u.uLit.value = N('lit');
    u.uEmissive.value = N('emissive');
    u.uSoft.value = N('soft');
    u.uStretch.value = ev.str(id, 'type') === 'Spark' ? N('stretch') : 0;
    const type = ev.str(id, 'type'), lit = type === 'Smoke' || type === 'Debris';
    u.uScatter.value = lit ? N('scatter') : 0;
    this.volMat.uniforms.uShadow.value = lit ? N('shadow') : 0;
    this.casts = lit && N('shadow') > 0 && N('opacity') > 0 && this.n > 0;
    this.volMesh.visible = this.casts;
    const haze = type === 'Fire' || type === 'Glow' ? N('haze') : 0;
    this.hazeMat.uniforms.uHaze.value = haze;
    this.hazes = haze > 0 && N('opacity') > 0 && this.n > 0;
    this.hazeMesh.visible = this.hazes;
    this.mesh.renderOrder = 10 + N('order');
    if (this.gpu) {
      const [p, v, a] = this.gpu.textures;
      u.tPos.value = p; u.tVel.value = v; u.tAttr.value = a;
      this.gpu.sizeOverLife(ev, this.sol);
      this.sorted = N('additive') < 0.99; // same rule as the CPU path
    }
    // Blackbody replaces the colour ramp with incandescence up to Peak Kelvin (blackbody.ts)
    const bb = src === 'Blackbody';
    const ramp = ev.param(id, 'ramp') as RampStop[];
    const kelvin = Math.round(N('kelvin') / 10) * 10;
    const key = bb ? 'bb' + kelvin : JSON.stringify(ramp);
    if (key !== this.rampKey) {
      this.rampKey = key;
      this.rampF = bb ? blackbodyRamp(kelvin) : buildRamp(Array.isArray(ramp) ? ramp : []);
      this.rampTex.image.data = toHalf(this.rampF) as any;
      this.rampTex.needsUpdate = true;
    }
  }

  /**
   * Swap in a freshly packed buffer from the simulation. Returns the previously attached buffer,
   * which the GPU no longer needs once this frame is rendered.
   */
  install(buf: Float32Array, n: number): Float32Array | null {
    if (this.gpu || buf.length !== this.ib.array.length) return null;
    const prev = this.ib.array as Float32Array;
    this.ib.array = buf;
    this.n = n;
    this.ib.clearUpdateRanges();
    if (n > 0) {
      this.ib.addUpdateRange(0, n * STRIDE);
      this.ib.needsUpdate = true;
    }
    this.geo.instanceCount = n;
    return prev;
  }

  /** GPU layers: advance the texture simulation to stage time `t` (resets when time goes backwards). */
  stepGpu(t: number, ev: Evaluator, count = true) {
    const g = this.gpu;
    if (!g) return;
    if (t < g.time - 1e-6) g.reset();
    g.advanceTo(t, ev);
    if (count) g.updateCount();
    this.n = g.alive;
  }

  /** Non-additive GPU layers: depth-sort on the GPU for the current camera (after stepGpu/updateParams). */
  sortGpu(renderer: THREE.WebGLRenderer, cam: THREE.Vector3, fwd: THREE.Vector3) {
    const g = this.gpu;
    if (!g) return;
    const u = this.mat.uniforms;
    if (!this.sorted || this.n === 0) { u.uSortW.value = 0; return; }
    this.sorter ??= new GpuSorter(g.cap, g.side);
    const [p, v] = g.textures;
    this.sorter.sort(renderer, p, v, cam, fwd);
    u.tOrder.value = this.sorter.texture;
    u.uSortW.value = this.sorter.side;
  }

  /**
   * Light this layer gives off (Emit Light > 0): a point light at the brightness-weighted centre of the particles.
   * Each particle radiates what it shows — its area (size²) × the ramp colour at its heat (Blackbody: Planck
   * luminance) × Core Boost × fade — so the light dims, reddens and flickers exactly with the visible fire.
   * GPU layers (state on the GPU) use their emitter and live count.
   */
  emission(ev: Evaluator): Emission | null {
    const id = this.id, k = ev.num(id, 'emitLight');
    const type = ev.str(id, 'type');
    if (!(k > 0) || this.n === 0 || !['Fire', 'Spark', 'Glow', 'Flash'].includes(type)) return null;
    const R = this.rampF, nR = R.length / 4, byHeat = ev.str(id, 'rampSrc') !== 'Age';
    const fi = Math.max(ev.num(id, 'fadeIn'), 1e-3), fo = ev.num(id, 'fadeOut');
    const I = ev.num(id, 'intensity') * ev.num(id, 'opacity'), hdr = ev.num(id, 'hdr');
    const col = (u: number) => Math.min(nR - 1, Math.max(0, Math.round(u * (nR - 1)))) * 4;
    if (this.gpu) {
      const e = this.gpu.spec.chain[0].id, heat = Math.min(1, ev.num(e, 'temp')), s = ev.num(e, 'psize');
      const o = col(byHeat ? heat * 0.7 : 0.4), w = this.n * s * s * 0.5 * (1 + hdr * heat * 0.7);
      return { x: ev.num(e, 'px'), y: ev.num(e, 'py') + s, z: ev.num(e, 'pz'), r: R[o], g: R[o + 1], b: R[o + 2], power: w * k * I * EMIT_K * LUMA(R[o], R[o + 1], R[o + 2]) };
    }
    const e = emissionOf(this.ib.array as Float32Array, this.n, R, { fadeIn: fi, fadeOut: fo, hdr, byHeat });
    if (!e) return null;
    e.power *= k * I * EMIT_K;
    return e;
  }

  /**
   * Grow `b` by this layer's extent. CPU layers: exact (positions ± size). GPU layers keep their state in textures,
   * so they use a generous box above the emitter instead.
   */
  growBounds(b: VolBounds, ev: Evaluator) {
    if (this.gpu) {
      const e = this.gpu.spec.chain[0].id;
      const x = ev.num(e, 'px'), y = ev.num(e, 'py'), z = ev.num(e, 'pz');
      b.min.min(new THREE.Vector3(x - 6, Math.min(0, y - 2), z - 6));
      b.max.max(new THREE.Vector3(x + 6, y + 12, z + 6));
      return;
    }
    const a = this.ib.array as Float32Array;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = 0, o = 0; i < this.n; i++, o += STRIDE) {
      const s = a[o + OFF_DATA], x = a[o + OFF_POS], y = a[o + OFF_POS + 1], z = a[o + OFF_POS + 2];
      if (x - s < x0) x0 = x - s; if (x + s > x1) x1 = x + s;
      if (y - s < y0) y0 = y - s; if (y + s > y1) y1 = y + s;
      if (z - s < z0) z0 = z - s; if (z + s > z1) z1 = z + s;
    }
    if (x0 > x1) return;
    b.min.min(new THREE.Vector3(x0, y0, z0));
    b.max.max(new THREE.Vector3(x1, y1, z1));
  }

  reset() {
    if (this.gpu) { this.gpu.reset(); this.n = 0; }
    else this.install(new Float32Array(this.cap * STRIDE), 0);
  }

  dispose() {
    this.geo.dispose();
    this.mat.dispose();
    this.volMat.dispose();
    this.hazeMat.dispose();
    this.rampTex.dispose();
    this.gpu?.dispose();
    this.sorter?.dispose();
  }
}

function groundTexture(kind: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d')!;
  if (kind === 'Grid') {
    c.width = c.height = 256;
    ctx.fillStyle = '#17191c';
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = '#34383d';
    ctx.fillRect(0, 0, 256, 2);
    ctx.fillRect(0, 0, 2, 256);
  } else {
    const t = getNoiseTile();
    c.width = c.height = t.size;
    const img = ctx.createImageData(t.size, t.size);
    const [r, , b, a] = t.fields;
    for (let i = 0; i < t.size * t.size; i++) {
      const v = 38 + 120 * (0.5 * r[i] + 0.3 * a[i] + 0.2 * b[i]) + (Math.random() - 0.5) * 22;
      img.data[i * 4] = v; img.data[i * 4 + 1] = v * 0.98; img.data[i * 4 + 2] = v * 0.95; img.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.repeat.set(kind === 'Grid' ? 120 : 14, kind === 'Grid' ? 120 : 14);
  return tex;
}

export interface StageOptions {
  /** orbit / zoom with the mouse (default true) */
  interactive?: boolean;
  /** cap for devicePixelRatio (default 2) */
  maxPixelRatio?: number;
  powerPreference?: WebGLPowerPreference;
  /** offscreen still renderer (thumbnails): no render loop, no worker, no resize tracking, doesn't touch `runtime` */
  still?: boolean;
  /** draw editor guides such as Separation domains (default true; never in offline renders, PNGs, recordings or stills) */
  helpers?: boolean;
}

export class Stage {
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  composer: EffectComposer;
  bloom: UnrealBloomPass;
  film: ShaderPass;
  ev = new Evaluator();
  playing = true;
  t = 0;
  private layers = new Map<string, Layer>();
  private sim: SimClient;
  private rt: ReturnType<typeof makeRuntime>;
  private still: boolean;
  private freed: Freed[] = [];
  private lightIds: string[] = [];
  private outId: string | undefined;
  private sig = '';
  private dirty = true;
  private raf = 0;
  private last = performance.now();
  private fpsAcc = 0;
  private fpsN = 0;
  private hemi: THREE.HemisphereLight;
  private sunL: THREE.DirectionalLight;
  private pts: THREE.PointLight[] = [];
  private ground: THREE.Mesh;
  private vol = new VolumeShadow();
  private hazeScene = new THREE.Scene();
  private hazeRT = new THREE.WebGLRenderTarget(2, 2, { type: THREE.HalfFloatType, depthBuffer: false, generateMipmaps: false });
  private hazePass: ShaderPass;
  /** opaque-scene depth for soft particles (half res); particles live on layer 1 so this camera skips them */
  private depthRT = new THREE.WebGLRenderTarget(2, 2, { depthTexture: new THREE.DepthTexture(2, 2), depthBuffer: true, generateMipmaps: false });
  private depthCam = new THREE.PerspectiveCamera();
  private volBox: VolBounds = { min: new THREE.Vector3(), max: new THREE.Vector3() };
  /** visible Collider nodes (display ≠ Hidden), by node id */
  private colliders = new Map<string, THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>>();
  private colliderGeo = { Sphere: new THREE.SphereGeometry(1, 48, 24), SphereWire: new THREE.SphereGeometry(1, 20, 10), Box: new THREE.BoxGeometry(1, 1, 1) };
  /** Separation domain guides, by node id */
  private domains = new Map<string, THREE.LineSegments>();
  private domainGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1));
  private domainMat = new THREE.LineBasicMaterial({ color: '#6fb6ff', transparent: true, opacity: 0.5, depthWrite: false });
  private helpers: boolean;
  private groundMat: THREE.MeshStandardMaterial;
  private groundKind = '';
  private groundTex = new Map<string, THREE.CanvasTexture>();
  private shared: Shared;
  private ro: ResizeObserver;
  private fwd = new THREE.Vector3();
  private view: View = { cam: [0, 0, 0], fwd: [0, 0, -1] };
  private rec: { r: MediaRecorder; info: Recording; stream: MediaStream; timer: number } | null = null;
  private offline = false;
  /** offline render with film grain switched off (GIF) */
  private noGrain = false;
  private gpuOk = false;
  /** called when a recording stops on its own (loop finished / time limit) */
  onRecordingEnd?: () => void;
  private outDefaults = defaultParams('output');

  constructor(private container: HTMLElement, opts: StageOptions = {}) {
    const w = container.clientWidth || 800, h = container.clientHeight || 600;
    this.still = !!opts.still;
    this.helpers = opts.helpers ?? true;
    this.rt = opts.still ? makeRuntime() : runtime;
    this.sim = new SimClient(!opts.still);
    if (opts.still) this.active = false;
    this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: opts.powerPreference ?? 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, opts.maxPixelRatio ?? 2));
    this.renderer.setSize(w, h);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.gpuOk = gpuSimSupported(this.renderer);
    this.rt.gpuSim = this.gpuOk;
    this.sim.setGpu(this.gpuOk);
    if (!opts.still) {
      // mesh SDFs for GPU layers bake in a worker instead of stalling the UI; when one lands, the GPU layers
      // colliding with meshes re-simulate from 0 to now, so the result is the same as an inline bake
      installSdfWorker();
      this.ev.asyncSdf = true;
      this.offSdf = onSdfReady(() => this.resetMeshGpuLayers());
    }
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.display = 'block';

    this.camera = new THREE.PerspectiveCamera(42, w / h, 0.05, 400);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.01;
    this.controls.minDistance = 0.5;
    this.controls.maxDistance = 80;
    this.controls.enabled = opts.interactive ?? true;
    this.frameCamera();

    this.scene.background = new THREE.Color('#05070b');
    this.scene.fog = new THREE.FogExp2('#05070b', 0.03);

    this.hemi = new THREE.HemisphereLight('#8fa6d0', '#202020', 0.5);
    this.sunL = new THREE.DirectionalLight('#a9bcff', 1);
    this.scene.add(this.hemi, this.sunL);
    for (let i = 0; i < LIGHT_SLOTS; i++) {
      const p = new THREE.PointLight('#ff9a45', 0, 0, 2);
      this.pts.push(p);
      this.scene.add(p);
    }

    this.groundMat = new THREE.MeshStandardMaterial({ color: '#9a948d', roughness: 0.92, metalness: 0 });
    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(240, 240), this.groundMat);
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.renderOrder = 0;
    this.scene.add(this.ground);

    const tile = getNoiseTile();
    const noiseTex = new THREE.DataTexture(tile.data, tile.size, tile.size, THREE.RGBAFormat, THREE.UnsignedByteType);
    noiseTex.wrapS = noiseTex.wrapT = THREE.RepeatWrapping;
    noiseTex.minFilter = THREE.LinearMipmapLinearFilter;
    noiseTex.magFilter = THREE.LinearFilter;
    noiseTex.generateMipmaps = true;
    noiseTex.anisotropy = 4;
    noiseTex.needsUpdate = true;
    this.shared = {
      uNoise: { value: noiseTex },
      uTime: { value: 0 },
      uSunDir: { value: new THREE.Vector3(0, 1, 0) },
      uSunColor: { value: new THREE.Vector3() },
      uAmb: { value: new THREE.Vector3() },
      uLP: { value: Array.from({ length: LIGHT_SLOTS }, () => new THREE.Vector3()) },
      uLC: { value: Array.from({ length: LIGHT_SLOTS }, () => new THREE.Vector3()) },
      ...this.vol.uniforms,
      ...this.vol.splat,
      tSceneDepth: { value: this.depthRT.depthTexture },
      uInvRes: { value: new THREE.Vector2(1, 1) },
      uDepthOn: { value: 0 },
      uNear: { value: 0.05 },
      uFar: { value: 400 },
    };
    this.camera.layers.enable(1);
    receiveVolumeShadow(this.groundMat, this.vol.uniforms);

    const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: 4 });
    this.composer = new EffectComposer(this.renderer, rt);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.hazePass = new ShaderPass({ uniforms: { tDiffuse: { value: null }, tHaze: { value: null }, uNoise: { value: null }, uTime: { value: 0 }, uAspect: { value: 1 } }, vertexShader: FILM_VERT, fragmentShader: HAZE_COMPOSITE_FRAG });
    // ShaderPass clones its uniforms (dropping render-target textures): set the shared ones afterwards
    this.hazePass.uniforms.tHaze.value = this.hazeRT.texture;
    this.hazePass.uniforms.uNoise = this.shared.uNoise;
    this.hazePass.uniforms.uTime = this.shared.uTime;
    this.hazePass.enabled = false;
    this.composer.addPass(this.hazePass);
    this.bloom = new UnrealBloomPass(new THREE.Vector2(w, h), 0.7, 0.7, 0.8);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());
    this.film = new ShaderPass({
      uniforms: { tDiffuse: { value: null }, uTime: { value: 0 }, uGrain: { value: 0.05 }, uVig: { value: 0.6 }, uAb: { value: 0.15 }, uRes: { value: new THREE.Vector2(w, h) } },
      vertexShader: FILM_VERT,
      fragmentShader: FILM_FRAG,
    });
    this.composer.addPass(this.film);

    this.ro = new ResizeObserver(() => this.resize());
    this.loop = this.loop.bind(this);
    if (opts.still) return;
    this.ro.observe(container);
    this.resize();
    this.raf = requestAnimationFrame(this.loop);
  }

  frameCamera() {
    this.camera.position.set(6.2, 2.9, 8.6);
    this.controls.target.set(0, 1.4, 0);
    this.controls.update();
  }

  /** Stop/resume the render loop entirely (e.g. an embedded player scrolled out of view). */
  setActive(v: boolean) {
    if (v === this.active || this.offline) return;
    this.active = v;
    cancelAnimationFrame(this.raf);
    if (v) {
      this.last = performance.now();
      this.raf = requestAnimationFrame(this.loop);
    }
  }
  private active = true;

  /**
   * Render a single frame of graph `g` at time `t` into a `w`×`h` image (data URL). The simulation runs
   * synchronously from 0 to t on this thread — meant for a `still` stage (thumbnails), not the live viewport.
   */
  renderStill(g: Graph, t: number, w: number, h: number, type = 'image/webp', quality = 0.82): string {
    if (this.offline) throw new Error('A render is in progress');
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(w, h, false);
    this.composer.setPixelRatio(1);
    this.composer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.film.uniforms.uRes.value.set(w, h);
    this.frameCamera();
    this.setGraph(g);
    this.t = 0;
    if (this.dirty) this.compile();
    this.freed = [];
    for (const L of this.layers.values()) L.reset();
    const sim = new SimCore();
    sim.setGpu(this.gpuOk);
    sim.setGraph(this.ev.graph);
    sim.seek(t);
    this.camera.getWorldDirection(this.fwd);
    const c = this.camera.position;
    this.applyFrame({ epoch: 0, t: sim.t, ms: 0, layers: sim.pack({ cam: [c.x, c.y, c.z], fwd: [this.fwd.x, this.fwd.y, this.fwd.z] }) });
    this.freed = [];
    this.draw(sim.t);
    // read back right after rendering (the drawing buffer isn't preserved)
    return this.renderer.domElement.toDataURL(type, quality);
  }

  setAutoRotate(v: boolean) {
    this.controls.autoRotate = v;
    this.controls.autoRotateSpeed = 0.8;
  }

  resize() {
    if (this.offline) return; // offline render owns the canvas size
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (w < 2 || h < 2) return;
    this.renderer.setSize(w, h);
    this.composer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    const pr = this.renderer.getPixelRatio();
    this.film.uniforms.uRes.value.set(w * pr, h * pr);
  }

  setGraph(g: Graph) {
    this.ev.setGraph(g);
    this.sim.setGraph(g);
    const sig = graphSig(g);
    if (sig !== this.sig) {
      this.sig = sig;
      this.dirty = true;
    }
  }

  restart() {
    this.t = 0;
    this.sim.restart();
    this.freed = [];
    for (const L of this.layers.values()) L.reset();
  }

  private offSdf?: () => void;
  private resetMeshGpuLayers() {
    if (this.offline) return;
    for (const L of this.layers.values()) {
      if (L.gpu?.spec.chain.some((c) => c.type === 'collider' && this.ev.str(c.id, 'shape') === 'Mesh')) L.reset();
    }
  }

  /** Jump to time t: the simulation re-runs from 0 up to t (CPU layers in the worker, GPU layers here). */
  seek(t: number) {
    if (this.offline) return;
    this.t = Math.max(0, t);
    this.sim.seek(this.t);
    this.freed = [];
    for (const L of this.layers.values()) L.reset();
  }

  get recording(): Recording | null {
    return this.rec?.info ?? null;
  }

  /**
   * Record the viewport canvas to a video. If the Output has a loop length, the effect restarts and
   * exactly one loop is captured; otherwise it records until `stopRecording()` (or `maxSeconds`).
   */
  startRecording(opts: RecordOptions = {}): Recording {
    if (this.rec) return this.rec.info;
    const mime = pickVideoMime();
    const canvas = this.renderer.domElement;
    if (!mime || typeof canvas.captureStream !== 'function') throw new Error('Video recording is not supported in this browser');
    const fps = opts.fps ?? 60;
    const stream = canvas.captureStream(fps);
    const px = canvas.width * canvas.height;
    const bitrate = opts.bitrate ?? Math.round(Math.min(40e6, Math.max(6e6, px * fps * 0.12)));
    const r = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrate });
    const chunks: Blob[] = [];
    r.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const mode: Recording['mode'] = this.O('loop') > 0 ? 'loop' : 'manual';
    const done = new Promise<Blob>((resolve, reject) => {
      r.onstop = () => resolve(new Blob(chunks, { type: mime.split(';')[0] }));
      r.onerror = (e) => reject((e as unknown as { error?: Error }).error ?? new Error('recording failed'));
    });
    if (mode === 'loop') this.restart();
    r.start(250);
    const timer = window.setTimeout(() => this.stopRecording(true), (opts.maxSeconds ?? 120) * 1000);
    const info: Recording = { mode, mime, startedAt: performance.now(), done };
    this.rec = { r, info, stream, timer };
    return info;
  }

  stopRecording(auto = false) {
    const rec = this.rec;
    if (!rec) return;
    this.rec = null;
    clearTimeout(rec.timer);
    if (rec.r.state !== 'inactive') rec.r.stop();
    rec.stream.getTracks().forEach((t) => t.stop());
    if (auto) this.onRecordingEnd?.();
  }

  capture(): string {
    const shown = [...this.domains.values()].filter((b) => b.visible);
    shown.forEach((b) => { b.visible = false; });
    this.composer.render();
    const url = this.renderer.domElement.toDataURL('image/png');
    shown.forEach((b) => { b.visible = true; });
    return url;
  }

  /** Mirror the simulation's layer set with GPU meshes (same compile rules → same ids/sigs). */
  private compile() {
    this.ev.frame(this.t);
    const { outId, layers, lights } = compileGraph(this.ev, this.gpuOk);
    this.outId = outId;
    const keep = new Set<string>();
    for (const spec of layers) {
      let L = this.layers.get(spec.id);
      if (!L || L.sig !== spec.sig) {
        if (L) { this.scene.remove(L.mesh); this.vol.scene.remove(L.volMesh); this.hazeScene.remove(L.hazeMesh); L.dispose(); }
        L = new Layer(spec, this.shared, this.renderer);
        this.vol.scene.add(L.volMesh);
        this.hazeScene.add(L.hazeMesh);
        L.mesh.layers.set(1);
        L.gpu?.startAt(this.t); // like new CPU layers: start empty at the current time
        this.layers.set(spec.id, L);
        this.scene.add(L.mesh);
      }
      keep.add(spec.id);
    }
    for (const [id, L] of this.layers) {
      if (!keep.has(id)) { this.scene.remove(L.mesh); this.vol.scene.remove(L.volMesh); this.hazeScene.remove(L.hazeMesh); L.dispose(); this.layers.delete(id); this.rt.counts.delete(id); }
    }
    this.lightIds = lights;
    this.dirty = false;
  }

  /** Attach a finished simulation frame to the meshes. */
  private applyFrame(f: SimFrame) {
    this.t = f.t;
    this.rt.simMs = f.ms;
    for (const p of f.layers) {
      const L = this.layers.get(p.id);
      if (!L || L.sig !== p.sig) continue; // layer was rebuilt since the request — drop
      const prev = L.install(p.buf, p.n);
      if (prev) this.freed.push({ id: L.id, sig: L.sig, buf: prev });
      this.rt.counts.set(L.id, p.n);
    }
  }

  private O(k: string): number {
    return this.outId ? this.ev.num(this.outId, k) : Number(this.outDefaults[k]);
  }
  private OS(k: string): string {
    return this.outId ? this.ev.str(this.outId, k) : String(this.outDefaults[k]);
  }

  private applyScene() {
    this.renderer.toneMappingExposure = this.O('exposure');
    this.renderer.toneMapping = TONE_MAPS[this.OS('toneMap')] ?? THREE.ACESFilmicToneMapping;
    this.bloom.strength = this.O('bloom');
    this.bloom.radius = this.O('bloomRadius');
    this.bloom.threshold = this.O('bloomThreshold');
    const bg = new THREE.Color(this.OS('bgColor'));
    (this.scene.background as THREE.Color).copy(bg);
    const fog = this.scene.fog as THREE.FogExp2;
    fog.color.copy(bg);
    fog.density = this.O('fog');

    const amb = this.O('ambient'), sun = this.O('sun');
    this.hemi.intensity = amb * 3;
    this.hemi.color.set('#9bb0d8');
    this.hemi.groundColor.copy(bg).multiplyScalar(2);
    const az = (this.O('sunAz') * Math.PI) / 180, el = (this.O('sunEl') * Math.PI) / 180;
    const dir = this.shared.uSunDir.value as THREE.Vector3;
    dir.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
    this.sunL.position.copy(dir).multiplyScalar(30);
    const sc = new THREE.Color(this.OS('sunColor'));
    this.sunL.color.copy(sc);
    this.sunL.intensity = sun * 3;
    (this.shared.uSunColor.value as THREE.Vector3).set(sc.r * sun, sc.g * sun, sc.b * sun);
    (this.shared.uAmb.value as THREE.Vector3).set(0.55 * amb, 0.65 * amb, 0.85 * amb);

    const LP = this.shared.uLP.value as THREE.Vector3[], LC = this.shared.uLC.value as THREE.Vector3[];
    for (let i = 0; i < LIGHT_SLOTS; i++) {
      const id = i < MAX_LIGHTS ? this.lightIds[i] : undefined;
      if (id) {
        const I = Math.max(0, this.ev.num(id, 'intensity'));
        const c = new THREE.Color(this.ev.str(id, 'color'));
        const x = this.ev.num(id, 'px'), y = this.ev.num(id, 'py'), z = this.ev.num(id, 'pz');
        this.pts[i].position.set(x, y, z);
        this.pts[i].color.copy(c);
        this.pts[i].intensity = I * 0.35;
        LP[i].set(x, y, z);
        LC[i].set(c.r, c.g, c.b).multiplyScalar(I * 0.03);
      } else {
        this.pts[i].intensity = 0;
        LC[i].set(0, 0, 0);
      }
    }

    const kind = this.OS('ground');
    if (kind !== this.groundKind) {
      this.groundKind = kind;
      this.ground.visible = kind !== 'None';
      if (kind !== 'None') {
        let tex = this.groundTex.get(kind);
        if (!tex) { tex = groundTexture(kind); this.groundTex.set(kind, tex); }
        this.groundMat.map = tex;
        this.groundMat.bumpMap = tex;
        this.groundMat.bumpScale = kind === 'Grid' ? 0.2 : 2.5;
        this.groundMat.roughness = kind === 'Grid' ? 0.55 : 0.92;
        this.groundMat.needsUpdate = true;
      }
    }
    this.syncColliders();
    this.syncDomains();
    this.film.uniforms.uGrain.value = this.noGrain ? 0 : this.O('grain');
    this.film.uniforms.uVig.value = this.O('vignette');
    this.film.uniforms.uAb.value = this.O('aberration');
  }

  /** Show Collider nodes as scene geometry (params can be animated, so this runs every frame). */
  private syncColliders() {
    const ev = this.ev, seen = new Set<string>();
    for (const n of ev.graph.nodes) {
      if (n.type !== 'collider') continue;
      const display = ev.str(n.id, 'display');
      if (display === 'Hidden') continue;
      seen.add(n.id);
      let m = this.colliders.get(n.id);
      if (!m) {
        m = new THREE.Mesh(this.colliderGeo.Sphere, new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0 }));
        receiveVolumeShadow(m.material, this.vol.uniforms);
        m.renderOrder = 0;
        this.colliders.set(n.id, m);
        this.scene.add(m);
      }
      const shape = ev.str(n.id, 'shape'), box = shape === 'Box', mesh = shape === 'Mesh';
      const mg = mesh ? this.meshGeometry(ev.str(n.id, 'mesh')) : null;
      m.visible = !mesh || !!mg;
      m.geometry = mg ?? (box ? this.colliderGeo.Box : display === 'Wire' ? this.colliderGeo.SphereWire : this.colliderGeo.Sphere);
      m.position.set(ev.num(n.id, 'px'), ev.num(n.id, 'py'), ev.num(n.id, 'pz'));
      const D = Math.PI / 180;
      if (box || mesh) m.rotation.set(ev.num(n.id, 'rx') * D, ev.num(n.id, 'ry') * D, ev.num(n.id, 'rz') * D);
      else m.rotation.set(0, 0, 0);
      if (box) m.scale.set(ev.num(n.id, 'sx'), ev.num(n.id, 'sy'), ev.num(n.id, 'sz'));
      else m.scale.setScalar(ev.num(n.id, mesh ? 'size' : 'radius'));
      const mat = m.material, wire = display === 'Wire';
      // a container (Keep Inside) is drawn from the inside: back faces only, so the particles stay visible
      const side = ev.str(n.id, 'mode') === 'Inside' && !wire ? THREE.BackSide : THREE.FrontSide;
      if (mat.wireframe !== wire || mat.side !== side) { mat.wireframe = wire; mat.side = side; mat.needsUpdate = true; }
      mat.color.set(ev.str(n.id, 'color'));
      // wireframe is a guide, not a surface: self-lit so it reads in dark scenes
      if (wire) mat.emissive.copy(mat.color).multiplyScalar(0.6); else mat.emissive.setRGB(0, 0, 0);
      mat.opacity = wire ? 0.45 : 1;
      mat.transparent = wire;
      mat.depthWrite = !wire;
    }
    for (const [id, m] of this.colliders) {
      if (seen.has(id)) continue;
      this.scene.remove(m);
      m.material.dispose();
      this.colliders.delete(id);
    }
  }

  /** Separation domains as wire boxes — an editor guide only (hidden in renders, captures and recordings). */
  private syncDomains() {
    const ev = this.ev, on = this.helpers && !this.still && !this.offline && !this.rec, seen = new Set<string>();
    if (on) for (const n of ev.graph.nodes) {
      if (n.type !== 'separate' || !ev.param(n.id, 'show')) continue;
      seen.add(n.id);
      let b = this.domains.get(n.id);
      if (!b) {
        b = new THREE.LineSegments(this.domainGeo, this.domainMat);
        b.renderOrder = 1;
        this.domains.set(n.id, b);
        this.scene.add(b);
      }
      b.position.set(ev.num(n.id, 'px'), ev.num(n.id, 'py'), ev.num(n.id, 'pz'));
      b.scale.setScalar(Math.max(0.01, ev.num(n.id, 'size')));
    }
    for (const [id, b] of this.domains) if (!seen.has(id)) { this.scene.remove(b); this.domains.delete(id); }
  }

  /** Display geometry for a Collider mesh (normalized; cached by content), or null if it's missing. */
  private meshGeos = new Map<string, THREE.BufferGeometry>();
  private meshGeometry(key: string): THREE.BufferGeometry | null {
    const ck = meshKey(this.ev.graph, key);
    if (!ck) return null;
    let g = this.meshGeos.get(ck);
    if (!g) {
      const d = meshData(this.ev.graph, key);
      if (!d) return null;
      g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(d.pos, 3));
      g.setIndex(new THREE.BufferAttribute(d.idx, 1));
      g.computeVertexNormals();
      this.meshGeos.set(ck, g);
      // drop geometries no Collider uses any more (keeps memory bounded while switching meshes)
      if (this.meshGeos.size > 8) {
        const used = new Set<string>();
        for (const n of this.ev.graph.nodes) if (n.type === 'collider') { const k = meshKey(this.ev.graph, this.ev.str(n.id, 'mesh')); if (k) used.add(k); }
        for (const [k, geo] of this.meshGeos) if (!used.has(k)) { geo.dispose(); this.meshGeos.delete(k); }
      }
    }
    return g;
  }

  /** Evaluate params at the current time and render one frame. */
  private draw(filmTime: number) {
    const ev = this.ev;
    this.rt.time = this.t;
    let gpuTotal = 0, gpuExact = true;
    for (const L of this.layers.values()) if (L.gpu) { L.stepGpu(this.t, ev, !this.still); gpuTotal += L.n; gpuExact &&= L.gpu.exact; this.rt.counts.set(L.id, L.n); }
    this.rt.gpuTotal = gpuTotal;
    this.rt.gpuExact = gpuExact;
    ev.frame(this.t);
    this.shared.uTime.value = this.t;
    this.applyScene();
    let total = 0;
    this.camera.getWorldDirection(this.fwd);
    for (const L of this.layers.values()) {
      L.updateParams(ev);
      L.sortGpu(this.renderer, this.camera.position, this.fwd);
      total += L.n;
    }
    this.rt.total = total;
    for (const n of ev.graph.nodes) if (DEFS[n.type]?.cat === 'Value') this.rt.values.set(n.id, ev.value(n.id));
    this.applyEmission();
    this.renderVolumeShadow();
    this.renderHaze();
    this.renderSceneDepth();
    this.film.uniforms.uTime.value = filmTime;
    this.composer.render();
  }

  /** Splat smoke/debris into the sun's opacity shadow map (skipped when nothing casts or the sun is off). */
  private renderVolumeShadow() {
    const b = this.volBox;
    b.min.set(Infinity, Infinity, Infinity);
    b.max.set(-Infinity, -Infinity, -Infinity);
    let any = false;
    for (const L of this.layers.values()) if (L.casts) { L.growBounds(b, this.ev); any = true; }
    any &&= b.min.x <= b.max.x;
    if (any) {
      // keep the map's footprint sane when a few particles fly far away
      const c = b.min.clone().add(b.max).multiplyScalar(0.5);
      b.min.max(c.clone().subScalar(30)); b.max.min(c.clone().addScalar(30));
    }
    // point lights: the brightest slots get a perspective map over the casters themselves
    const lit: [number, THREE.Vector3][] = this.pts.map((p, i) => [i, p] as const).filter(([, p]) => p.intensity > 0)
      .sort((x, y) => y[1].intensity - x[1].intensity).map(([i, p]) => [i, p.position.clone()]);
    this.vol.renderPoints(this.renderer, lit, any ? { min: b.min.clone(), max: b.max.clone() } : null);
    any &&= this.O('sun') > 0;
    if (any) {
      // include the ground under the casters and where their shadow falls (top corners projected along the sun)
      const L = this.shared.uSunDir.value as THREE.Vector3, k = Math.min(b.max.y / Math.max(L.y, 0.2), 40);
      const sx = -L.x * k, sz = -L.z * k;
      b.min.x = Math.min(b.min.x, b.min.x + sx); b.max.x = Math.max(b.max.x, b.max.x + sx);
      b.min.z = Math.min(b.min.z, b.min.z + sz); b.max.z = Math.max(b.max.z, b.max.z + sz);
      b.min.y = Math.min(b.min.y, 0);
    }
    this.vol.renderSun(this.renderer, this.shared.uSunDir.value as THREE.Vector3, any ? b : null);
  }

  /** Layers with Emit Light take the point-light slots left free by Light nodes (brightest first). */
  private applyEmission() {
    const free = LIGHT_SLOTS - Math.min(this.lightIds.length, MAX_LIGHTS);
    if (free <= 0) return;
    const em: Emission[] = [];
    for (const L of this.layers.values()) { const e = L.emission(this.ev); if (e && e.power > 0) em.push(e); }
    em.sort((a, b) => b.power - a.power);
    const LP = this.shared.uLP.value as THREE.Vector3[], LC = this.shared.uLC.value as THREE.Vector3[];
    for (let j = 0; j < Math.min(free, em.length); j++) {
      const e = em[j], i = LIGHT_SLOTS - free + j;
      const l = Math.max(e.r, e.g, e.b, 1e-6); // colour normalised; power carries the brightness
      this.pts[i].position.set(e.x, e.y, e.z);
      this.pts[i].color.setRGB(e.r / l, e.g / l, e.b / l, THREE.LinearSRGBColorSpace);
      this.pts[i].intensity = e.power * 0.35;
      LP[i].set(e.x, e.y, e.z);
      LC[i].set(e.r / l, e.g / l, e.b / l).multiplyScalar(e.power * 0.03);
    }
  }

  /** Depth of the solid colliders for soft particles (the ground is faded analytically) — only when needed. */
  private renderSceneDepth() {
    const u = this.shared;
    let soft = false;
    for (const L of this.layers.values()) soft ||= L.n > 0 && (L.mat.uniforms.uSoft.value as number) > 0.001;
    let opaque = false;
    for (const m of this.colliders.values()) opaque ||= m.visible && !m.material.transparent;
    const on = soft && opaque;
    u.uDepthOn.value = on ? 1 : 0;
    if (!on) return;
    const r = this.renderer, s = r.getDrawingBufferSize(this.hazeSize);
    const w = Math.max(1, s.x >> 1), h = Math.max(1, s.y >> 1);
    if (this.depthRT.width !== w || this.depthRT.height !== h) this.depthRT.setSize(w, h);
    (u.uInvRes.value as THREE.Vector2).set(1 / Math.max(1, s.x), 1 / Math.max(1, s.y));
    u.uNear.value = this.camera.near;
    u.uFar.value = this.camera.far;
    this.depthCam.copy(this.camera);
    this.depthCam.layers.set(0);
    const prev = r.getRenderTarget(), gv = this.ground.visible;
    this.ground.visible = false;
    r.setRenderTarget(this.depthRT);
    r.render(this.scene, this.depthCam);
    r.setRenderTarget(prev);
    this.ground.visible = gv;
  }

  /** Heat haze: splat refraction offsets of hot layers into a half-res buffer; the composite pass is on only then. */
  private hazeSize = new THREE.Vector2();
  private renderHaze() {
    let any = false;
    for (const L of this.layers.values()) any ||= L.hazes;
    this.hazePass.enabled = any;
    if (!any) return;
    const r = this.renderer, s = r.getDrawingBufferSize(this.hazeSize);
    const w = Math.max(1, s.x >> 1), h = Math.max(1, s.y >> 1);
    if (this.hazeRT.width !== w || this.hazeRT.height !== h) this.hazeRT.setSize(w, h);
    this.hazePass.uniforms.uAspect.value = s.x / Math.max(1, s.y);
    const prev = r.getRenderTarget(), col = r.getClearColor(new THREE.Color()), a = r.getClearAlpha();
    r.setRenderTarget(this.hazeRT);
    r.setClearColor(0x000000, 0);
    r.clear(true, false, false);
    r.render(this.hazeScene, this.camera);
    r.setRenderTarget(prev);
    r.setClearColor(col, a);
  }

  get rendering() { return this.offline; }

  /**
   * Deterministic offline render: fixed time step per frame, any resolution, independent of the live FPS.
   * The live loop is paused meanwhile; the simulation runs synchronously on this thread for exact timing.
   */
  async renderOffline(o: OfflineOptions): Promise<OfflineResult> {
    if (this.offline) throw new Error('A render is already in progress');
    this.stopRecording();
    this.offline = true;
    this.ev.asyncSdf = false; // exact frames: bake mesh SDFs inline
    cancelAnimationFrame(this.raf);
    const canvas = this.renderer.domElement;
    const prevPR = this.renderer.getPixelRatio();
    const w = Math.max(16, Math.round(o.width / 2) * 2), h = Math.max(16, Math.round(o.height / 2) * 2); // encoders want even sizes
    const fps = Math.max(1, Math.min(120, Math.round(o.fps)));
    const total = Math.max(1, Math.round(o.duration * fps));
    const pngs: ZipEntry[] = [];
    let gif: import('./encode').GifWriter | null = null;
    let grab: CanvasRenderingContext2D | null = null;
    let output: import('./encode').Output | null = null;
    let source: import('./encode').CanvasSource | null = null;
    let codec: string | undefined;
    const sim = new SimCore();
    try {
      this.renderer.setPixelRatio(1);
      this.renderer.setSize(w, h, false);
      this.composer.setPixelRatio(1);
      this.composer.setSize(w, h);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.film.uniforms.uRes.value.set(w, h);

      this.noGrain = o.grain === false;
      if (o.format === 'gif') {
        const mb = await import('./encode');
        gif = new mb.GifWriter(w, h, fps, { dither: o.dither ?? 0 });
        const c2 = document.createElement('canvas');
        c2.width = w; c2.height = h;
        grab = c2.getContext('2d', { willReadFrequently: true });
        if (!grab) throw new Error('2D canvas unavailable');
      } else if (o.format !== 'png') {
        const mb = await import('./encode');
        codec = (await mb.getFirstEncodableVideoCodec(VIDEO_CODECS[o.format], { width: w, height: h })) ?? undefined;
        if (!codec) throw new Error(`This browser cannot encode ${o.format.toUpperCase()} at ${w}×${h}`);
        // explicit bitrate (bits per pixel per frame): mediabunny's Quality presets try quantizer mode first,
        // which some VP9 encoders map to extremely low quality — a plain VBR target is predictable everywhere
        const bpp = o.quality === 'medium' ? 0.06 : o.quality === 'very-high' ? 0.2 : 0.11;
        const quality = Math.round(Math.min(120e6, Math.max(1e6, w * h * fps * bpp)));
        output = new mb.Output({
          format: o.format === 'mp4' ? new mb.Mp4OutputFormat({ fastStart: 'in-memory' }) : new mb.WebMOutputFormat(),
          target: new mb.BufferTarget(),
        });
        source = new mb.CanvasSource(canvas, { codec: codec as 'vp9', bitrate: quality, keyFrameInterval: 2 });
        output.addVideoTrack(source, { frameRate: fps });
        await output.start();
      }

      if (this.dirty) this.compile();
      this.t = 0;
      this.freed = [];
      for (const L of this.layers.values()) L.reset();
      sim.setGpu(this.gpuOk);
      sim.setGraph(this.ev.graph);
      sim.restart();

      const dt = 1 / fps;
      for (let i = 0; i < total; i++) {
        if (o.signal?.aborted) throw new DOMException('Render cancelled', 'AbortError');
        if (i > 0) sim.advance(dt);
        this.camera.getWorldDirection(this.fwd);
        const c = this.camera.position;
        this.applyFrame({ epoch: 0, t: sim.t, ms: 0, layers: sim.pack({ cam: [c.x, c.y, c.z], fwd: [this.fwd.x, this.fwd.y, this.fwd.z] }) });
        for (const f of this.freed) sim.recycle(f.id, f.sig, f.buf);
        this.freed = [];
        if (this.controls.autoRotate) this.controls.update(dt); else this.controls.update();
        this.draw(i * dt);
        // capture synchronously, right after rendering (drawing buffer is not preserved)
        if (source) await source.add(i * dt, dt);
        else if (gif && grab) {
          grab.drawImage(canvas, 0, 0, w, h);
          gif.add(grab.getImageData(0, 0, w, h).data);
        } else {
          const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
          if (!blob) throw new Error('PNG encoding failed');
          pngs.push({ name: `frame_${String(i).padStart(5, '0')}.png`, data: new Uint8Array(await blob.arrayBuffer()) });
        }
        o.onProgress?.(i + 1, total);
        if (i % 2 === 1) await new Promise((r) => setTimeout(r, 0)); // keep the UI responsive
      }

      if (gif) return { blob: new Blob([gif.finish() as BlobPart], { type: 'image/gif' }), ext: 'gif', frames: total, codec: 'gif' };
      if (output) {
        await output.finalize();
        const buf = (output.target as import('./encode').BufferTarget).buffer!;
        return { blob: new Blob([buf], { type: o.format === 'mp4' ? 'video/mp4' : 'video/webm' }), ext: o.format, frames: total, codec };
      }
      return { blob: new Blob([buildZip(pngs)], { type: 'application/zip' }), ext: 'zip', frames: total, codec: 'png' };
    } catch (e) {
      if (output && output.state !== 'finalized' && output.state !== 'canceled') await output.cancel().catch(() => {});
      throw e;
    } finally {
      this.noGrain = false;
      this.ev.asyncSdf = !this.still;
      this.renderer.setPixelRatio(prevPR);
      this.composer.setPixelRatio(prevPR);
      this.offline = false;
      this.resize();
      this.restart();
      this.last = performance.now();
      if (this.active) this.raf = requestAnimationFrame(this.loop);
    }
  }

  private loop() {
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    const rawDt = (now - this.last) / 1000;
    this.last = now;
    this.fpsAcc += rawDt; this.fpsN++;
    if (this.fpsAcc > 0.5) { this.rt.fps = this.fpsN / this.fpsAcc; this.fpsAcc = 0; this.fpsN = 0; }

    if (this.dirty) this.compile();

    // newest simulation result (from the worker, or computed synchronously in fallback mode)
    const f = this.sim.poll();
    if (f) this.applyFrame(f);
    const loop = this.O('loop');
    if (loop > 0 && this.t >= loop) {
      // a loop-mode recording captures exactly one cycle
      if (this.rec?.info.mode === 'loop') this.stopRecording(true);
      this.restart();
    }

    this.rt.simMode = this.sim.mode;
    this.controls.update();
    this.draw(now * 0.001);

    // kick off the next step; buffers detached by this frame go back to the sim for reuse
    this.camera.getWorldDirection(this.fwd);
    const c = this.camera.position;
    this.view.cam[0] = c.x; this.view.cam[1] = c.y; this.view.cam[2] = c.z;
    this.view.fwd[0] = this.fwd.x; this.view.fwd[1] = this.fwd.y; this.view.fwd[2] = this.fwd.z;
    const dt = this.playing ? Math.min(rawDt, MAX_ADVANCE) : 0;
    const freed = this.freed;
    this.freed = [];
    this.sim.request(dt, { cam: [...this.view.cam], fwd: [...this.view.fwd] }, freed);
  }

  dispose() {
    this.offSdf?.();
    cancelAnimationFrame(this.raf);
    this.stopRecording();
    this.sim.dispose();
    this.ro.disconnect();
    this.layers.forEach((l) => l.dispose());
    this.vol.dispose();
    this.hazeRT.dispose();
    this.depthRT.dispose();
    this.colliders.forEach((m) => m.material.dispose());
    this.domainGeo.dispose();
    this.domainMat.dispose();
    Object.values(this.colliderGeo).forEach((g) => g.dispose());
    this.meshGeos.forEach((g) => g.dispose());
    this.controls.dispose();
    this.composer.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }
}
