import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { SHAPES } from './defs';
import type { Evaluator } from './evaluator';
import { GpuEmitter, texSide } from './gpuemit';
import { perlin } from './noise';
import { GPU_MAX_PARTICLES, MAX_SUBSTEP, type LayerSpec } from './simcore';
const MAXM = 8;

const MOD_TYPE: Record<string, number> = {
  force: 1, drag: 2, turbulence: 3, buoyancy: 4, vortex: 5, pointforce: 6, wind: 7, ground: 8,
};

/** True if this renderer can run GPU particle layers (needs float colour attachments, WebGL2). */
export function gpuSimSupported(renderer: THREE.WebGLRenderer): boolean {
  return renderer.capabilities.isWebGL2 && renderer.extensions.has('EXT_color_buffer_float');
}

const SIM_VERT = /* glsl */ `
in vec3 position;
in vec2 uv;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

// 3D simplex noise: Ian McEwan, Ashima Arts / Stefan Gustavson (MIT) — github.com/ashima/webgl-noise
const SNOISE = /* glsl */ `
vec4 permute(vec4 x) { return mod(((x * 34.0) + 1.0) * x, 289.0); }
vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }
float snoise(vec3 v) {
  const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0);
  const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
  vec3 i = floor(v + dot(v, C.yyy));
  vec3 x0 = v - i + dot(i, C.xxx);
  vec3 g = step(x0.yzx, x0.xyz);
  vec3 l = 1.0 - g;
  vec3 i1 = min(g.xyz, l.zxy);
  vec3 i2 = max(g.xyz, l.zxy);
  vec3 x1 = x0 - i1 + C.xxx;
  vec3 x2 = x0 - i2 + C.yyy;
  vec3 x3 = x0 - D.yyy;
  i = mod(i, 289.0);
  vec4 p = permute(permute(permute(i.z + vec4(0.0, i1.z, i2.z, 1.0)) + i.y + vec4(0.0, i1.y, i2.y, 1.0)) + i.x + vec4(0.0, i1.x, i2.x, 1.0));
  float n_ = 1.0 / 7.0;
  vec3 ns = n_ * D.wyz - D.xzx;
  vec4 j = p - 49.0 * floor(p * ns.z * ns.z);
  vec4 x_ = floor(j * ns.z);
  vec4 y_ = floor(j - 7.0 * x_);
  vec4 x = x_ * ns.x + ns.yyyy;
  vec4 y = y_ * ns.x + ns.yyyy;
  vec4 h = 1.0 - abs(x) - abs(y);
  vec4 b0 = vec4(x.xy, y.xy);
  vec4 b1 = vec4(x.zw, y.zw);
  vec4 s0 = floor(b0) * 2.0 + 1.0;
  vec4 s1 = floor(b1) * 2.0 + 1.0;
  vec4 sh = -step(h, vec4(0.0));
  vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  vec4 a1 = b1.xzyw + s1.xzyw * sh.zzww;
  vec3 p0 = vec3(a0.xy, h.x);
  vec3 p1 = vec3(a0.zw, h.y);
  vec3 p2 = vec3(a1.xy, h.z);
  vec3 p3 = vec3(a1.zw, h.w);
  vec4 norm = taylorInvSqrt(vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
  vec4 m = max(0.6 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
  m = m * m;
  return 42.0 * dot(m * m, vec4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
}
// curl of a 3-component potential, same construction as the CPU solver
vec3 curl(vec3 p) {
  const float E = 0.08;
  vec3 o2 = vec3(31.416, 47.853, 12.793), o3 = vec3(-17.2, 8.43, 53.1);
  float b1 = snoise(p), b2 = snoise(p + o2), b3 = snoise(p + o3);
  return vec3(
    (snoise(p + vec3(0.0, E, 0.0) + o3) - b3 - (snoise(p + vec3(0.0, 0.0, E) + o2) - b2)),
    (snoise(p + vec3(0.0, 0.0, E)) - b1 - (snoise(p + vec3(E, 0.0, 0.0) + o3) - b3)),
    (snoise(p + vec3(E, 0.0, 0.0) + o2) - b2 - (snoise(p + vec3(0.0, E, 0.0)) - b1))
  ) * (1.0 / E);
}
`;

const SIM_FRAG = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D tPos, tVel, tAttr;
uniform int uTexW, uCap, uSpawnStart, uSpawnCount;
uniform uint uFrame, uSeed;
uniform float uDt, uTime;
// emitter
uniform int uShape, uRadial;
uniform vec3 uEPos;
uniform float uSize, uSurface, uLife, uLifeVar, uSpeed, uSpeedVar, uSpread, uPSize, uPSizeVar, uTemp, uTempVar, uCool, uSpin, uRandRot;
// modifiers (chain order)
uniform int uModCount;
uniform int uModType[${MAXM}];
uniform vec4 uModA[${MAXM}];
uniform vec4 uModB[${MAXM}];
layout(location = 0) out vec4 oPos;   // xyz position, w age
layout(location = 1) out vec4 oVel;   // xyz velocity, w life (<0 = dead)
layout(location = 2) out vec4 oAttr;  // size0, rotation, temperature, seed
${SNOISE}
const float TAU = 6.28318530718;
uint hash(uint x) { x ^= x >> 16; x *= 0x7feb352du; x ^= x >> 15; x *= 0x846ca68bu; x ^= x >> 16; return x; }
uint rngState;
float rnd() { rngState = hash(rngState + 0x9e3779b9u); return float(rngState >> 8) * (1.0 / 16777216.0); }

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  int i = c.y * uTexW + c.x;
  vec4 P = texelFetch(tPos, c, 0), V = texelFetch(tVel, c, 0), A = texelFetch(tAttr, c, 0);
  if (i >= uCap) { oPos = P; oVel = vec4(0.0, 0.0, 0.0, -1.0); oAttr = A; return; }

  // ---- spawn into this slot? (ring buffer range, wrap-aware) ----
  if (((i - uSpawnStart + uCap) % uCap) < uSpawnCount) {
    rngState = hash(uint(i) * 747796405u ^ hash(uFrame * 2891336453u ^ uSeed));
    vec3 n = vec3(0.0, 1.0, 0.0), p = vec3(0.0);
    #define UNIT { float u = rnd() * 2.0 - 1.0, a = rnd() * TAU, s = sqrt(1.0 - u * u); n = vec3(s * cos(a), u, s * sin(a)); }
    if (uShape == 0) { UNIT }
    else if (uShape == 1 || uShape == 2) {
      UNIT
      if (uShape == 2) n.y = abs(n.y);
      p = n * uSize * (uSurface + (1.0 - uSurface) * pow(rnd(), 1.0 / 3.0));
    } else if (uShape == 3) {
      float a = rnd() * TAU; n = vec3(cos(a), 0.0, sin(a));
      p = n * uSize * (uSurface + (1.0 - uSurface) * sqrt(rnd()));
    } else if (uShape == 4) {
      float a = rnd() * TAU; n = vec3(cos(a), 0.0, sin(a)); p = n * uSize;
    } else {
      p = (vec3(rnd(), rnd(), rnd()) * 2.0 - 1.0) * uSize;
      n = length(p) > 0.0 ? normalize(p) : vec3(0.0, 1.0, 0.0);
    }
    vec3 d;
    if (uRadial == 1) {
      vec3 o = n; UNIT
      d = o + n * (uSpread / 3.14159265 * 1.2);
      d = length(d) > 0.0 ? normalize(d) : vec3(0.0, 1.0, 0.0);
    } else {
      float cs = 1.0 - rnd() * (1.0 - cos(min(uSpread, 3.14159265)));
      float sn = sqrt(max(0.0, 1.0 - cs * cs)), a = rnd() * TAU;
      d = vec3(sn * cos(a), cs, sn * sin(a));
    }
    vec3 vel = d * uSpeed * (1.0 + uSpeedVar * (rnd() * 2.0 - 1.0));
    float jt = uDt * rnd();
    P = vec4(uEPos + p + vel * jt, jt);
    V = vec4(vel, uLife * (1.0 + uLifeVar * (rnd() * 2.0 - 1.0)));
    A = vec4(max(1e-4, uPSize * (1.0 + uPSizeVar * (rnd() * 2.0 - 1.0))), rnd() * TAU * uRandRot,
             max(0.0, uTemp * (1.0 + uTempVar * (rnd() * 2.0 - 1.0))), rnd());
  }

  if (V.w <= 0.0 || P.w >= V.w) { oPos = P; oVel = vec4(V.xyz, -1.0); oAttr = A; return; }

  // ---- forces ----
  vec3 pos = P.xyz, vel = V.xyz;
  float age = P.w, life = V.w, temp = A.z;
  for (int m = 0; m < ${MAXM}; m++) {
    if (m >= uModCount) break;
    int t = uModType[m]; vec4 a = uModA[m], b = uModB[m];
    if (t == 1) vel += a.xyz * uDt;
    else if (t == 2) vel *= exp(-a.x * uDt);
    else if (t == 3) {
      float a01 = age / life;
      float k = a.x * uDt * (1.0 - b.x + b.x * min(1.0, a01 * 2.0));
      vec3 q = vec3(pos.x * a.y, pos.y * a.y - a.z * 0.6, pos.z * a.y + a.z * 0.35);
      vec3 cv = curl(vec3(q.x + a.z * 0.2, q.y, q.z));
      if (a.w > 0.01) cv += curl(vec3(q.x * 2.37 + 7.1, q.y * 2.37 + 3.3, q.z * 2.37 - a.z * 0.5)) * a.w * 0.5;
      vel += cv * k;
    } else if (t == 4) vel.y += (a.y + a.x * temp) * uDt;
    else if (t == 5) {
      vec2 dd = pos.xz - a.xy; float d = length(dd) + 1e-4;
      float q = d / max(0.05, b.x), f = 1.0 / (1.0 + q * q);
      vec2 dn = dd / d;
      vel.xz += (vec2(-dn.y, dn.x) * a.z - dn * a.w) * uDt * f;
    } else if (t == 6) {
      vec3 dd = a.xyz - pos; float d = length(dd) + 1e-4, f;
      if (b.x > 0.0) { f = max(0.0, 1.0 - d / b.x); f *= f; } else f = 1.0 / (1.0 + d * d);
      vel += dd * (a.w * uDt * f / d);
    } else if (t == 7) {
      vel += (a.xyz - vel) * (1.0 - exp(-a.w * uDt));
    }
  }

  // ---- integrate ----
  pos += vel * uDt;
  age += uDt;
  float spinRate = uSpin * (fract(A.w * 7919.123) * 2.0 - 1.0);
  float rot = A.y + spinRate * uDt;
  temp *= uCool;

  // ---- collisions (post) ----
  for (int m = 0; m < ${MAXM}; m++) {
    if (m >= uModCount) break;
    if (uModType[m] == 8) {
      vec4 a = uModA[m];
      if (pos.y < a.x) {
        if (a.w > 0.5) { life = -1.0; }
        else {
          pos.y = a.x;
          if (vel.y < 0.0) vel.y *= -a.y;
          float fr = 1.0 - a.z * min(1.0, uDt * 8.0);
          vel.xz *= fr;
        }
      }
    }
  }
  if (age >= life) life = -1.0;
  oPos = vec4(pos, age);
  oVel = vec4(vel, life);
  oAttr = vec4(A.x, rot, temp, A.w);
}
`;

/** GPU particle state + solver for one layer. Rendering reads the current textures. */
export class GpuSim {
  readonly side: number;
  readonly cap: number;
  private rt: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private cur = 0;
  private quad: FullScreenQuad;
  private mat: THREE.RawShaderMaterial;
  private emitter: GpuEmitter;
  private frame = 0;
  time = 0;

  constructor(private renderer: THREE.WebGLRenderer, public spec: LayerSpec) {
    this.cap = Math.max(1, Math.min(GPU_MAX_PARTICLES, spec.cap));
    this.side = texSide(this.cap);
    const mk = () => {
      const t = new THREE.WebGLRenderTarget(this.side, this.side, {
        count: 3, type: THREE.FloatType, format: THREE.RGBAFormat,
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, stencilBuffer: false,
      });
      t.textures.forEach((x) => { x.generateMipmaps = false; });
      return t;
    };
    this.rt = [mk(), mk()];
    this.emitter = new GpuEmitter(this.cap);
    const u = (v: unknown) => ({ value: v });
    this.mat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: SIM_VERT,
      fragmentShader: SIM_FRAG,
      uniforms: {
        tPos: u(null), tVel: u(null), tAttr: u(null),
        uTexW: u(this.side), uCap: u(this.cap), uSpawnStart: u(0), uSpawnCount: u(0),
        uFrame: u(0), uSeed: u((spec.seed >>> 0) * 2654435761 >>> 0), uDt: u(0), uTime: u(0),
        uShape: u(1), uRadial: u(0), uEPos: u(new THREE.Vector3()),
        uSize: u(0), uSurface: u(0), uLife: u(1), uLifeVar: u(0), uSpeed: u(0), uSpeedVar: u(0), uSpread: u(0),
        uPSize: u(1), uPSizeVar: u(0), uTemp: u(1), uTempVar: u(0), uCool: u(1), uSpin: u(0), uRandRot: u(1),
        uModCount: u(0),
        uModType: u(new Array(MAXM).fill(0)),
        uModA: u(Array.from({ length: MAXM }, () => new THREE.Vector4())),
        uModB: u(Array.from({ length: MAXM }, () => new THREE.Vector4())),
      },
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.mat);
    this.reset();
  }

  /** Current state textures: [pos+age, vel+life, size0/rot/temp/seed]. */
  get textures(): THREE.Texture[] {
    return this.rt[this.cur].textures;
  }

  get alive(): number {
    return this.emitter.alive();
  }

  reset() {
    this.frame = 0;
    this.time = 0;
    this.emitter.reset();
    const prev = this.renderer.getRenderTarget();
    const cc = new THREE.Color();
    this.renderer.getClearColor(cc);
    const ca = this.renderer.getClearAlpha();
    this.renderer.setClearColor(0x000000, 0); // life = 0 → dead
    for (const t of this.rt) { this.renderer.setRenderTarget(t); this.renderer.clear(true, false, false); }
    this.renderer.setClearColor(cc, ca);
    this.renderer.setRenderTarget(prev);
  }

  /** Empty state whose clock starts at `t` (a layer created mid-playback). */
  startAt(t: number) {
    this.reset();
    this.time = t;
    this.emitter.time = t;
  }

  /** Advance to time `t` (sub-stepped), evaluating parameters at each sub-step. */
  advanceTo(t: number, ev: Evaluator) {
    let left = t - this.time;
    if (left <= 1e-6) return;
    left = Math.min(left, 0.1);
    while (left > 1e-6) {
      const h = Math.min(left, MAX_SUBSTEP);
      left -= h;
      this.step(h, ev);
    }
  }

  private step(dt: number, ev: Evaluator) {
    const E = this.spec.chain[0].id;
    ev.frame(this.time + dt);
    const N = (k: string) => ev.num(E, k);
    const u = this.mat.uniforms;
    const mul = Math.max(0, N('gpuMul'));
    const range = this.emitter.step(dt, { rate: N('rate') * mul, burst: N('burst') * mul, delay: N('delay'), duration: N('duration'), life: N('life') });
    this.time += dt;
    u.uSpawnStart.value = range.start;
    u.uSpawnCount.value = range.count;
    u.uFrame.value = this.frame++;
    u.uDt.value = dt;
    u.uTime.value = this.time;
    u.uShape.value = Math.max(0, SHAPES.indexOf(ev.str(E, 'shape')));
    u.uRadial.value = ev.str(E, 'dirMode') === 'Radial' ? 1 : 0;
    (u.uEPos.value as THREE.Vector3).set(N('px'), N('py'), N('pz'));
    u.uSize.value = N('size'); u.uSurface.value = N('surface');
    u.uLife.value = Math.max(0.05, N('life')); u.uLifeVar.value = N('lifeVar');
    u.uSpeed.value = N('speed'); u.uSpeedVar.value = N('speedVar');
    u.uSpread.value = (N('spread') * Math.PI) / 180;
    u.uPSize.value = N('psize'); u.uPSizeVar.value = N('psizeVar');
    u.uTemp.value = N('temp'); u.uTempVar.value = N('tempVar');
    u.uCool.value = Math.exp(-N('cooling') * dt);
    u.uSpin.value = N('spin'); u.uRandRot.value = N('randRot');

    const types = u.uModType.value as number[], A = u.uModA.value as THREE.Vector4[], B = u.uModB.value as THREE.Vector4[];
    let m = 0;
    for (let k = 1; k < this.spec.chain.length && m < MAXM; k++) {
      const { id, type } = this.spec.chain[k];
      const t = MOD_TYPE[type];
      if (!t) continue; // size-over-life is applied at render time
      const M = (key: string) => ev.num(id, key);
      types[m] = t;
      B[m].set(0, 0, 0, 0);
      switch (type) {
        case 'force': A[m].set(M('fx'), M('fy'), M('fz'), 0); break;
        case 'drag': A[m].set(M('amount'), 0, 0, 0); break;
        case 'turbulence': A[m].set(M('strength'), M('scale'), this.time * M('speed'), M('detail')); B[m].set(M('ageBias'), 0, 0, 0); break;
        case 'buoyancy': A[m].set(M('lift'), M('base'), 0, 0); break;
        case 'vortex': A[m].set(M('cx'), M('cz'), M('strength'), M('pull')); B[m].set(M('radius'), 0, 0, 0); break;
        case 'pointforce': A[m].set(M('px'), M('py'), M('pz'), M('strength')); B[m].set(M('radius'), 0, 0, 0); break;
        case 'wind': {
          const g = 1 + M('gust') * perlin(this.time * M('gustFreq'), 0.5, 1.7);
          A[m].set(M('wx') * g, M('wy') * g, M('wz') * g, M('influence'));
          break;
        }
        case 'ground': A[m].set(M('height'), M('bounce'), M('friction'), ev.param(id, 'kill') ? 1 : 0); break;
      }
      m++;
    }
    u.uModCount.value = m;

    const src = this.rt[this.cur], dst = this.rt[1 - this.cur];
    u.tPos.value = src.textures[0]; u.tVel.value = src.textures[1]; u.tAttr.value = src.textures[2];
    const prev = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(dst);
    this.quad.render(this.renderer);
    this.renderer.setRenderTarget(prev);
    this.cur = 1 - this.cur;
  }

  /** Size-over-life uniform for the render shader: (enabled, start, end, curve). Last Size node wins, like the CPU path. */
  sizeOverLife(ev: Evaluator, out: THREE.Vector4) {
    out.set(0, 1, 1, 1);
    for (const c of this.spec.chain) if (c.type === 'size') out.set(1, ev.num(c.id, 'start'), ev.num(c.id, 'end'), ev.num(c.id, 'curve'));
  }

  dispose() {
    this.rt.forEach((t) => t.dispose());
    this.mat.dispose();
    this.quad.dispose();
  }
}
