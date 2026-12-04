import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { SHAPES } from './defs';
import type { Evaluator } from './evaluator';
import { GpuEmitter, texSide } from './gpuemit';
import { colliderOf } from './sim';
import { perlin, perm } from './noise';
import { GPU_MAX_PARTICLES, MAX_SUBSTEP, type LayerSpec } from './simcore';
const MAXM = 8;

const MOD_TYPE: Record<string, number> = {
  force: 1, drag: 2, turbulence: 3, buoyancy: 4, vortex: 5, pointforce: 6, wind: 7, ground: 8, collider: 9,
};
/** collider uniform type = COLLIDER + (box ? 1 : 0) + (inside ? 2 : 0) + (kill ? 4 : 0) → 9…16 */
const COLLIDER = 9;

/** True if this renderer can run GPU particle layers (needs float colour attachments, WebGL2). */
export function gpuSimSupported(renderer: THREE.WebGLRenderer): boolean {
  return renderer.capabilities.isWebGL2 && renderer.extensions.has('EXT_color_buffer_float');
}

const SIM_VERT = /* glsl */ `
in vec3 position;
in vec2 uv;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

// The CPU solver's improved Perlin noise + curl (noise.ts), same permutation table → same turbulence field.
/** exported for the headless parity check */
export const PERLIN_GLSL = /* glsl */ `
uniform sampler2D tPerm;
int P(int i) { return int(texelFetch(tPerm, ivec2(i, 0), 0).r * 255.0 + 0.5); }
float fade(float t) { return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }
float grad(int h, float x, float y, float z) {
  h &= 15;
  float u = h < 8 ? x : y;
  float v = h < 4 ? y : (h == 12 || h == 14 ? x : z);
  return ((h & 1) == 0 ? u : -u) + ((h & 2) == 0 ? v : -v);
}
float lrp(float a, float b, float t) { return a + t * (b - a); }
float perlin(vec3 p) {
  vec3 f = floor(p);
  int X = int(f.x) & 255, Y = int(f.y) & 255, Z = int(f.z) & 255;
  float x = p.x - f.x, y = p.y - f.y, z = p.z - f.z;
  float u = fade(x), v = fade(y), w = fade(z);
  int A = P(X) + Y, AA = P(A) + Z, AB = P(A + 1) + Z;
  int B = P(X + 1) + Y, BA = P(B) + Z, BB = P(B + 1) + Z;
  return lrp(
    lrp(lrp(grad(P(AA), x, y, z), grad(P(BA), x - 1.0, y, z), u), lrp(grad(P(AB), x, y - 1.0, z), grad(P(BB), x - 1.0, y - 1.0, z), u), v),
    lrp(lrp(grad(P(AA + 1), x, y, z - 1.0), grad(P(BA + 1), x - 1.0, y, z - 1.0), u), lrp(grad(P(AB + 1), x, y - 1.0, z - 1.0), grad(P(BB + 1), x - 1.0, y - 1.0, z - 1.0), u), v),
    w);
}
vec3 curl(vec3 p) {
  const float E = 0.08;
  const vec3 o2 = vec3(31.416, 47.853, 12.793), o3 = vec3(-17.2, 8.43, 53.1);
  float b1 = perlin(p), b2 = perlin(p + o2), b3 = perlin(p + o3);
  return vec3(
    perlin(p + vec3(0.0, E, 0.0) + o3) - b3 - (perlin(p + vec3(0.0, 0.0, E) + o2) - b2),
    perlin(p + vec3(0.0, 0.0, E)) - b1 - (perlin(p + vec3(E, 0.0, 0.0) + o3) - b3),
    perlin(p + vec3(E, 0.0, 0.0) + o2) - b2 - (perlin(p + vec3(0.0, E, 0.0)) - b1)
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
${PERLIN_GLSL}
const float TAU = 6.28318530718;
// Collider response — mirror of collide() in sim.ts. a = (center, bounce), b = (half-extents | radius, friction factor)
bool collide(int f, vec4 a, vec4 b, inout vec3 pos, inout vec3 vel) {
  bool box = (f & 1) != 0, inside = (f & 2) != 0;
  vec3 q = pos - a.xyz;
  float bounce = a.w, fr = b.w;
  if (!box) {
    float r = b.x, l = length(q);
    if (inside ? l <= r : l >= r) return false;
    vec3 n = l > 1e-6 ? q / l : vec3(0.0, 1.0, 0.0);
    pos = a.xyz + n * r;
    if (inside) n = -n;
    float vn = dot(vel, n);
    vec3 t = vel - n * vn;
    vel = n * (vn < 0.0 ? -vn * bounce : vn) + t * fr;
    return true;
  }
  vec3 h = b.xyz, aq = abs(q), sg = vec3(q.x < 0.0 ? -1.0 : 1.0, q.y < 0.0 ? -1.0 : 1.0, q.z < 0.0 ? -1.0 : 1.0);
  if (!inside) {
    if (aq.x >= h.x || aq.y >= h.y || aq.z >= h.z) return false;
    vec3 e = h - aq;
    int ax = 0; float best = e.x;
    if (e.y < best) { best = e.y; ax = 1; }
    if (e.z < best) { ax = 2; }
    pos[ax] = a.xyz[ax] + sg[ax] * h[ax];
    if (vel[ax] * sg[ax] < 0.0) vel[ax] *= -bounce;
    for (int k = 0; k < 3; k++) if (k != ax) vel[k] *= fr;
    return true;
  }
  bvec3 hit = greaterThan(aq, h);
  if (!any(hit)) return false;
  for (int k = 0; k < 3; k++) {
    if (hit[k]) {
      pos[k] = a.xyz[k] + sg[k] * h[k];
      if (vel[k] * sg[k] > 0.0) vel[k] *= -bounce;
    } else vel[k] *= fr;
  }
  return true;
}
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
    } else if (uModType[m] >= ${COLLIDER} && life > 0.0) {
      int f = uModType[m] - ${COLLIDER};
      if (collide(f, uModA[m], uModB[m], pos, vel) && (f & 4) != 0) life = -1.0;
    }
  }
  if (age >= life) life = -1.0;
  oPos = vec4(pos, age);
  oVel = vec4(vel, life);
  oAttr = vec4(A.x, rot, temp, A.w);
}
`;

let permTex: THREE.DataTexture | null = null;
function permTexture() {
  if (!permTex) {
    permTex = new THREE.DataTexture(perm, 512, 1, THREE.RedFormat, THREE.UnsignedByteType);
    permTex.minFilter = permTex.magFilter = THREE.NearestFilter;
    permTex.generateMipmaps = false;
    permTex.needsUpdate = true;
  }
  return permTex;
}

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
        tPos: u(null), tVel: u(null), tAttr: u(null), tPerm: u(permTexture()),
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
    left = Math.min(left, 600); // live playback advances ≤ 0.1 s per frame; seeks catch up in one go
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
        case 'collider': {
          const c = colliderOf(ev, id, dt);
          types[m] = COLLIDER + (c.box ? 1 : 0) + (c.inside ? 2 : 0) + (c.kill ? 4 : 0);
          A[m].set(c.cx, c.cy, c.cz, c.bounce);
          B[m].set(c.hx, c.hy, c.hz, c.fr);
          break;
        }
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
