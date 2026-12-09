import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { SHAPES } from './defs';
import type { Evaluator } from './evaluator';
import { GpuEmitter, texSide } from './gpuemit';
import { SWEEP_STEPS, colliderOf, sizeCurve } from './sim';
import { separationOf, sepTexSize, type Separation } from './sepgrid';
import { SDF_G, type Sdf } from './meshsdf';
import { perlin, perm, seedKey } from './noise';
import { GPU_MAX_PARTICLES, MAX_SUBSTEP, type LayerSpec } from './simcore';
const MAXM = 8;
/** Separation modifier code (outside the collider range 9…24; the collision loop only takes codes below it) */
const SEPARATE = 30;

const MOD_TYPE: Record<string, number> = {
  force: 1, drag: 2, turbulence: 3, buoyancy: 4, vortex: 5, pointforce: 6, wind: 7, ground: 8, collider: 9, separate: SEPARATE,
};
/** collider uniform type = COLLIDER + (box ? 1 : 0) + (inside ? 2 : 0) + (kill ? 4 : 0) + (mesh ? 8 : 0) → 9…24 */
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
precision highp sampler3D;
uniform sampler3D tSdf; // mesh collider SDFs, stacked along z (see GpuSim.syncSdf)
uniform sampler2D tGrid; // separation grid: (momentum xyz, density), z-slices side by side (see SepGrid)
uniform sampler2D tPos, tVel, tAttr;
uniform int uTexW, uCap, uSpawnStart, uSpawnCount, uSpawnRate;
uniform uint uSerial, uSeed;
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
uniform vec4 uModC[${MAXM}]; // collider orientation (quaternion)
uniform vec4 uModD[${MAXM}]; // collider: x = particle radius factor
uniform vec4 uSol; // size over life of this chain (enabled, start, end, curve) — the drawn size, for particle radii
layout(location = 0) out vec4 oPos;   // xyz position, w age
layout(location = 1) out vec4 oVel;   // xyz velocity, w life (<0 = dead)
layout(location = 2) out vec4 oAttr;  // size0, rotation, temperature, seed
${PERLIN_GLSL}
const float TAU = 6.28318530718;
vec3 qrot(vec4 q, vec3 v) { vec3 t = 2.0 * cross(q.xyz, v); return v + q.w * t + cross(q.xyz, t); }
// Collider response — mirror of collide() in sim.ts. a = (center, bounce), b = (half-extents | radius, friction factor), o = orientation
bool collide(int f, vec4 a, vec4 b, vec4 o, float pr, inout vec3 pos, inout vec3 vel) {
  bool box = (f & 1) != 0, inside = (f & 2) != 0;
  vec3 q = pos - a.xyz;
  float bounce = a.w, fr = b.w;
  if (!box) {
    float r = inside ? max(0.0, b.x - pr) : b.x + pr, l = length(q);
    if (inside ? l <= r : l >= r) return false;
    vec3 n = l > 1e-6 ? q / l : vec3(0.0, 1.0, 0.0);
    pos = a.xyz + n * r;
    if (inside) n = -n;
    float vn = dot(vel, n);
    vec3 t = vel - n * vn;
    vel = n * (vn < 0.0 ? -vn * bounce : vn) + t * fr;
    return true;
  }
  // box: local frame
  vec4 oi = vec4(-o.xyz, o.w);
  q = qrot(oi, q);
  vec3 h = max(vec3(0.0), b.xyz + (inside ? -pr : pr)), aq = abs(q), sg = vec3(q.x < 0.0 ? -1.0 : 1.0, q.y < 0.0 ? -1.0 : 1.0, q.z < 0.0 ? -1.0 : 1.0);
  vec3 lv;
  if (!inside) {
    if (aq.x >= h.x || aq.y >= h.y || aq.z >= h.z) return false;
    lv = qrot(oi, vel);
    vec3 e = h - aq;
    int ax = 0; float best = e.x;
    if (e.y < best) { best = e.y; ax = 1; }
    if (e.z < best) { ax = 2; }
    q[ax] = sg[ax] * h[ax];
    if (lv[ax] * sg[ax] < 0.0) lv[ax] *= -bounce;
    for (int k = 0; k < 3; k++) if (k != ax) lv[k] *= fr;
  } else {
    bvec3 hit = greaterThan(aq, h);
    if (!any(hit)) return false;
    lv = qrot(oi, vel);
    for (int k = 0; k < 3; k++) {
      if (hit[k]) {
        q[k] = sg[k] * h[k];
        if (lv[k] * sg[k] > 0.0) lv[k] *= -bounce;
      } else lv[k] *= fr;
    }
  }
  pos = a.xyz + qrot(o, q);
  vel = qrot(o, lv);
  return true;
}
// Mesh SDF — mirror of sdfAt() in meshsdf.ts: trilinear in the res³ slab starting at z0, extended outside the grid.
const float SDF_G = ${SDF_G.toFixed(6)};
float sdfAt(vec3 p, int res, int z0) {
  vec3 c = clamp(p, -SDF_G, SDF_G);
  float extra = length(p - c);
  float h = 2.0 * SDF_G / float(res - 1);
  vec3 u = (c + SDF_G) / h;
  ivec3 i = min(ivec3(floor(u)), ivec3(res - 2));
  vec3 f = u - vec3(i);
  i.z += z0;
  float d000 = texelFetch(tSdf, i, 0).r, d100 = texelFetch(tSdf, i + ivec3(1, 0, 0), 0).r;
  float d010 = texelFetch(tSdf, i + ivec3(0, 1, 0), 0).r, d110 = texelFetch(tSdf, i + ivec3(1, 1, 0), 0).r;
  float d001 = texelFetch(tSdf, i + ivec3(0, 0, 1), 0).r, d101 = texelFetch(tSdf, i + ivec3(1, 0, 1), 0).r;
  float d011 = texelFetch(tSdf, i + ivec3(0, 1, 1), 0).r, d111 = texelFetch(tSdf, i + ivec3(1, 1, 1), 0).r;
  float c00 = d000 + (d100 - d000) * f.x, c10 = d010 + (d110 - d010) * f.x;
  float c01 = d001 + (d101 - d001) * f.x, c11 = d011 + (d111 - d011) * f.x;
  float c0 = c00 + (c10 - c00) * f.y, c1 = c01 + (c11 - c01) * f.y;
  return c0 + (c1 - c0) * f.z + extra;
}
// Mesh collider — mirror of collideMesh() in sim.ts. a = (center, bounce), b = (size, res, z0, friction factor), o = orientation
bool collideMesh(bool inside, vec4 a, vec4 b, vec4 o, float pr, inout vec3 pos, inout vec3 vel) {
  float s = b.x, bounce = a.w, fr = b.w;
  int res = int(b.y + 0.5), z0 = int(b.z + 0.5);
  if (!(s > 0.0) || res < 4) return false;
  vec4 oi = vec4(-o.xyz, o.w);
  vec3 q = qrot(oi, pos - a.xyz) / s;
  float d = sdfAt(q, res, z0) * s + (inside ? pr : -pr);
  if (inside ? d <= 0.0 : d >= 0.0) return false;
  float e = SDF_G / float(res - 1);
  vec3 g = vec3(
    sdfAt(q + vec3(e, 0.0, 0.0), res, z0) - sdfAt(q - vec3(e, 0.0, 0.0), res, z0),
    sdfAt(q + vec3(0.0, e, 0.0), res, z0) - sdfAt(q - vec3(0.0, e, 0.0), res, z0),
    sdfAt(q + vec3(0.0, 0.0, e), res, z0) - sdfAt(q - vec3(0.0, 0.0, e), res, z0));
  float gl = length(g);
  vec3 n = gl > 1e-12 ? g / gl : vec3(0.0, 1.0, 0.0);
  q -= n * (d / s);
  if (inside) n = -n;
  vec3 lv = qrot(oi, vel);
  float vn = dot(lv, n);
  vec3 t = lv - n * vn;
  lv = n * (vn < 0.0 ? -vn * bounce : vn) + t * fr;
  pos = a.xyz + qrot(o, q * s);
  vel = qrot(o, lv);
  return true;
}
// Signed distance in the collider's local frame — mirror of shapeSdf() in sim.ts
float shapeSdf(int f, vec4 b, vec3 q) {
  if ((f & 8) != 0) { int res = int(b.y + 0.5); return res >= 4 && b.x > 0.0 ? sdfAt(q / b.x, res, int(b.z + 0.5)) * b.x : 1e9; }
  if ((f & 1) == 0) return length(q) - b.x;
  vec3 d = abs(q) - b.xyz;
  return length(max(d, 0.0)) + min(max(d.x, max(d.y, d.z)), 0.0);
}
// Swept test for fast particles — mirror of sweep() in sim.ts (rewinds pos to the first point inside)
int sweep(int f, vec4 a, vec4 b, vec4 o, float r, inout vec3 pos, inout vec3 vel) {
  float thin = (f & 8) != 0 ? (b.y >= 4.0 ? b.x * 2.0 * SDF_G / (b.y - 1.0) : 1e9) : (f & 1) != 0 ? min(b.x, min(b.y, b.z)) + r : b.x + r;
  vec3 m = vel * uDt;
  float L = length(m);
  if (!(L > thin)) return 0;
  vec4 oi = vec4(-o.xyz, o.w);
  vec3 s0 = qrot(oi, pos - m - a.xyz), dir = qrot(oi, m) / L;
  float d = shapeSdf(f, b, s0) - r;
  if (d <= thin * 0.01) {
    float e = thin * 0.25;
    vec3 n = vec3(
      shapeSdf(f, b, s0 + vec3(e, 0.0, 0.0)) - shapeSdf(f, b, s0 - vec3(e, 0.0, 0.0)),
      shapeSdf(f, b, s0 + vec3(0.0, e, 0.0)) - shapeSdf(f, b, s0 - vec3(0.0, e, 0.0)),
      shapeSdf(f, b, s0 + vec3(0.0, 0.0, e)) - shapeSdf(f, b, s0 - vec3(0.0, 0.0, e)));
    float nl = length(n);
    if (!(nl > 1e-12)) return 0;
    n /= nl;
    float mn = dot(dir, n) * L;
    if (mn >= 0.0) return 0;
    pos = a.xyz + qrot(o, s0 + dir * L - n * mn);
    vec3 lv = qrot(oi, vel);
    float vn = dot(lv, n);
    vel = qrot(o, n * (vn < 0.0 ? -vn * a.w : vn) + (lv - n * vn) * b.w);
    return 2;
  }
  float minStep = L / float(${SWEEP_STEPS}), t = 0.0;
  for (int k = 0; k < ${SWEEP_STEPS}; k++) {
    float stp = max(d, minStep);
    t += stp;
    if (t >= L) return 0;
    d = shapeSdf(f, b, s0 + dir * t) - r;
    if (d < 0.0) {
      float lo = t - stp, hi = t;
      for (int j = 0; j < 6; j++) { float mid = 0.5 * (lo + hi); if (shapeSdf(f, b, s0 + dir * mid) - r < 0.0) hi = mid; else lo = mid; }
      pos = a.xyz + qrot(o, s0 + dir * min(L, hi + thin * 0.02));
      return 1;
    }
  }
  return 0;
}
// Separation — mirror of sampleGrid()/separate() in sepgrid.ts. a = (domain min corner, cell size), b = (res, strength, ρ₀, viscosity)
vec4 gridAt(vec4 a, int R, vec3 p) {
  vec3 u = (p - a.xyz) / a.w - 0.5;
  vec4 s = vec4(0.0);
  if (!(u.x > -1.0 && u.y > -1.0 && u.z > -1.0 && u.x < float(R) && u.y < float(R) && u.z < float(R))) return s;
  vec3 fl = floor(u), f = u - fl;
  ivec3 i0 = ivec3(fl);
  for (int dz = 0; dz < 2; dz++) for (int dy = 0; dy < 2; dy++) for (int dx = 0; dx < 2; dx++) {
    ivec3 c = i0 + ivec3(dx, dy, dz);
    if (any(lessThan(c, ivec3(0))) || any(greaterThanEqual(c, ivec3(R)))) continue;
    float w = (dx == 1 ? f.x : 1.0 - f.x) * (dy == 1 ? f.y : 1.0 - f.y) * (dz == 1 ? f.z : 1.0 - f.z);
    s += texelFetch(tGrid, ivec2(c.x + c.z * R, c.y), 0) * w;
  }
  return s;
}
float gridQ(vec4 a, int R, float r0, vec3 p) { return max(gridAt(a, R, p).w * r0 - 1.0, 0.0); }
void separate(vec4 a, vec4 b, vec3 pos, inout vec3 vel) {
  int R = int(b.x + 0.5);
  float h = a.w, r0 = 1.0 / b.z;
  if (b.y != 0.0) {
    vec3 g = vec3(
      gridQ(a, R, r0, pos + vec3(h, 0.0, 0.0)) - gridQ(a, R, r0, pos - vec3(h, 0.0, 0.0)),
      gridQ(a, R, r0, pos + vec3(0.0, h, 0.0)) - gridQ(a, R, r0, pos - vec3(0.0, h, 0.0)),
      gridQ(a, R, r0, pos + vec3(0.0, 0.0, h)) - gridQ(a, R, r0, pos - vec3(0.0, 0.0, h)));
    vel += g * (-b.y * uDt * 0.5);
  }
  if (b.w > 0.0) {
    vec4 g = gridAt(a, R, pos);
    if (g.w > 1e-4) vel += (g.xyz / g.w - vel) * (1.0 - exp(-b.w * uDt));
  }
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
  int k = (i - uSpawnStart + uCap) % uCap;
  if (k < uSpawnCount) {
    // per-particle stream keyed by its emission serial — identical to ParticleRng on the CPU (noise.ts)
    rngState = hash((uSerial + uint(k)) * 747796405u ^ uSeed);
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
    float jt = (k < uSpawnRate ? uDt : 0.0) * rnd(); // burst particles aren't time-jittered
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
    } else if (t == ${SEPARATE}) separate(a, b, pos, vel);
  }

  // ---- integrate ----
  pos += vel * uDt;
  age += uDt;
  float spinRate = uSpin * (fract(A.w * 7919.123) * 2.0 - 1.0);
  float rot = A.y + spinRate * uDt;
  temp *= uCool;

  // ---- collisions (post) ----
  float sizeMul = uSol.x > 0.5 ? uSol.y + (uSol.z - uSol.y) * pow(clamp(age / max(life, 1e-6), 0.0, 1.0), uSol.w) : 1.0; // mirror of sizeMul() in sim.ts
  for (int m = 0; m < ${MAXM}; m++) {
    if (m >= uModCount) break;
    if (uModType[m] == 8) {
      vec4 a = uModA[m];
      float gy = a.x + uModD[m].x * A.x * sizeMul;
      if (pos.y < gy) {
        if (a.w > 0.5) { life = -1.0; }
        else {
          pos.y = gy;
          if (vel.y < 0.0) vel.y *= -a.y;
          float fr = 1.0 - a.z * min(1.0, uDt * 8.0);
          vel.xz *= fr;
        }
      }
    } else if (uModType[m] >= ${COLLIDER} && uModType[m] < ${SEPARATE} && life > 0.0) {
      int f = uModType[m] - ${COLLIDER};
      vec4 b = uModB[m];
      if ((f & 8) != 0 && int(b.y + 0.5) < 4) continue; // missing mesh
      float pr = max(0.0, uModD[m].x * A.x * sizeMul);
      int sw = (f & 2) == 0 ? sweep(f, uModA[m], b, uModC[m], pr, pos, vel) : 0;
      bool hit = sw == 2 || ((f & 8) != 0 ? collideMesh((f & 2) != 0, uModA[m], b, uModC[m], pr, pos, vel)
                                          : collide(f, uModA[m], b, uModC[m], pr, pos, vel));
      if (hit && (f & 4) != 0) life = -1.0;
    }
  }
  if (age >= life) life = -1.0;
  oPos = vec4(pos, age);
  oVel = vec4(vel, life);
  oAttr = vec4(A.x, rot, temp, A.w);
}
`;

// Live-particle count: each pass sums 16×16 blocks (first pass: alive flags from vel.w = life > 0).
const COUNT_FRAG = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D tSrc;
uniform int uSrcW, uFirst;
out vec4 oSum;
void main() {
  ivec2 b = ivec2(gl_FragCoord.xy) * 16;
  float s = 0.0;
  for (int y = 0; y < 16; y++) for (int x = 0; x < 16; x++) {
    ivec2 c = b + ivec2(x, y);
    if (c.x >= uSrcW || c.y >= uSrcW) continue;
    vec4 v = texelFetch(tSrc, c, 0);
    s += uFirst == 1 ? (v.w > 0.0 ? 1.0 : 0.0) : v.x;
  }
  oSum = vec4(s, 0.0, 0.0, 1.0);
}
`;

/** Minimum time between count readbacks (the count is for display; this keeps the GPU work negligible). */
export const COUNT_INTERVAL_MS = 120;

/**
 * Exact live count of a GPU layer: a log₁₆ reduction to 1 texel, read back asynchronously (PBO + fence),
 * so the pipeline never stalls. The value lags the simulation by a frame or two.
 */
class GpuCounter {
  value: number | null = null;
  private targets: THREE.WebGLRenderTarget[] = [];
  private sizes: number[] = [];
  private mat: THREE.RawShaderMaterial;
  private quad: FullScreenQuad;
  private pending = false;
  private failed = false;
  private epoch = 0;
  private last = -Infinity;
  private buf = new Float32Array(4);

  constructor(private renderer: THREE.WebGLRenderer, private side: number) {
    let n = side;
    do {
      n = Math.ceil(n / 16);
      this.sizes.push(n);
      this.targets.push(new THREE.WebGLRenderTarget(n, n, {
        type: THREE.FloatType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
        depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
      }));
    } while (n > 1);
    this.mat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: SIM_VERT, fragmentShader: COUNT_FRAG,
      uniforms: { tSrc: { value: null }, uSrcW: { value: side }, uFirst: { value: 1 } },
      depthTest: false, depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.mat);
  }

  /** Forget the current value (state was reset); a read in flight is discarded. */
  invalidate() {
    this.epoch++;
    this.value = null;
    this.last = -Infinity;
  }

  /** Start a readback of the alive count in `velTex` unless one is in flight or it's too soon. */
  request(velTex: THREE.Texture) {
    const now = performance.now();
    if (this.pending || this.failed || now - this.last < COUNT_INTERVAL_MS) return;
    if (typeof this.renderer.readRenderTargetPixelsAsync !== 'function') { this.failed = true; return; }
    this.last = now;
    const r = this.renderer, prev = r.getRenderTarget(), u = this.mat.uniforms;
    let src = velTex, w = this.side;
    for (let k = 0; k < this.targets.length; k++) {
      u.tSrc.value = src; u.uSrcW.value = w; u.uFirst.value = k === 0 ? 1 : 0;
      r.setRenderTarget(this.targets[k]);
      this.quad.render(r);
      src = this.targets[k].texture; w = this.sizes[k];
    }
    r.setRenderTarget(prev);
    const epoch = this.epoch;
    this.pending = true;
    r.readRenderTargetPixelsAsync(this.targets[this.targets.length - 1], 0, 0, 1, 1, this.buf)
      .then(() => { if (epoch === this.epoch) this.value = Math.round(this.buf[0]); })
      .catch((e) => { this.failed = true; console.warn('[fxlab] GPU particle count unavailable, using an estimate', e); })
      .finally(() => { this.pending = false; });
  }

  get exact(): boolean { return this.value !== null; }

  dispose() {
    this.epoch++;
    this.targets.forEach((t) => t.dispose());
    this.mat.dispose();
    this.quad.dispose();
  }
}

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

let emptySdf: THREE.Data3DTexture | null = null;
/** 1×1×1 placeholder so the sampler always has a valid 3D texture bound. */
function emptySdfTexture() {
  if (!emptySdf) {
    emptySdf = new THREE.Data3DTexture(new Float32Array([1]), 1, 1, 1);
    emptySdf.format = THREE.RedFormat; emptySdf.type = THREE.FloatType;
    emptySdf.minFilter = emptySdf.magFilter = THREE.NearestFilter;
    emptySdf.generateMipmaps = false; emptySdf.unpackAlignment = 1;
    emptySdf.needsUpdate = true;
  }
  return emptySdf;
}

// Separation splat: one instanced point per (particle, cell corner); additive float blending sums the trilinear
// weights into the grid texel of each corner (mirror of splatGrid() in sepgrid.ts).
const SPLAT_VERT = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
in vec3 position; // corner offset (0/1 per axis)
uniform sampler2D tPos, tVel;
uniform int uTexW, uR;
uniform vec4 uDom; // domain min corner, cell size
uniform float uW;
flat out vec4 vVal;
void main() {
  gl_PointSize = 1.0;
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0); // clipped unless it lands
  vVal = vec4(0.0);
  ivec2 c = ivec2(gl_InstanceID % uTexW, gl_InstanceID / uTexW);
  vec4 P = texelFetch(tPos, c, 0), V = texelFetch(tVel, c, 0);
  if (V.w <= 0.0 || P.w >= V.w) return;
  vec3 u = (P.xyz - uDom.xyz) / uDom.w - 0.5;
  if (!(u.x > -1.0 && u.y > -1.0 && u.z > -1.0 && u.x < float(uR) && u.y < float(uR) && u.z < float(uR))) return;
  vec3 fl = floor(u), f = u - fl;
  ivec3 cell = ivec3(fl) + ivec3(position + 0.5);
  if (any(lessThan(cell, ivec3(0))) || any(greaterThanEqual(cell, ivec3(uR)))) return;
  vec3 w3 = mix(1.0 - f, f, position);
  float w = w3.x * w3.y * w3.z * uW;
  vVal = vec4(V.xyz * w, w);
  vec2 px = (vec2(float(cell.x + cell.z * uR), float(cell.y)) + 0.5) / vec2(float(uR * uR), float(uR));
  gl_Position = vec4(px * 2.0 - 1.0, 0.0, 1.0);
}
`;
const SPLAT_FRAG = /* glsl */ `
precision highp float;
flat in vec4 vVal;
out vec4 oVal;
void main() { oVal = vVal; }
`;

/** Separation grid of one GPU layer (render target re-created when the resolution changes). */
class SepGrid {
  private rt: THREE.WebGLRenderTarget | null = null;
  private res = 0;
  private scene = new THREE.Scene();
  private cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private mat: THREE.RawShaderMaterial;
  private geo: THREE.InstancedBufferGeometry;
  /** 32-bit float blending needs EXT_float_blend; otherwise the grid is half-float (blendable everywhere) */
  private type: THREE.TextureDataType;

  constructor(private renderer: THREE.WebGLRenderer, side: number, cap: number) {
    this.type = renderer.extensions.has('EXT_float_blend') ? THREE.FloatType : THREE.HalfFloatType;
    const g = (this.geo = new THREE.InstancedBufferGeometry());
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 1, 1, 1, 1]), 3));
    g.instanceCount = cap;
    this.mat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: SPLAT_VERT, fragmentShader: SPLAT_FRAG,
      uniforms: { tPos: { value: null }, tVel: { value: null }, uTexW: { value: side }, uR: { value: 1 }, uDom: { value: new THREE.Vector4() }, uW: { value: 1 } },
      depthTest: false, depthWrite: false, transparent: true,
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
      blendEquationAlpha: THREE.AddEquation, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor,
    });
    const pts = new THREE.Points(g, this.mat);
    pts.frustumCulled = false;
    this.scene.add(pts);
  }

  /** Splat live particles into the grid; returns the grid texture. */
  splat(s: Separation, pos: THREE.Texture, vel: THREE.Texture, w: number): THREE.Texture {
    if (!this.rt || this.res !== s.res) {
      this.rt?.dispose();
      const [W, H] = sepTexSize(s.res);
      this.rt = new THREE.WebGLRenderTarget(W, H, {
        type: this.type, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
        depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
      });
      this.res = s.res;
    }
    const u = this.mat.uniforms;
    u.tPos.value = pos; u.tVel.value = vel; u.uR.value = s.res; u.uW.value = w;
    (u.uDom.value as THREE.Vector4).set(s.ox, s.oy, s.oz, s.h);
    const r = this.renderer, prev = r.getRenderTarget(), auto = r.autoClear, cc = new THREE.Color();
    r.getClearColor(cc);
    const ca = r.getClearAlpha();
    r.autoClear = false;
    r.setRenderTarget(this.rt);
    r.setClearColor(0x000000, 0);
    r.clear(true, false, false);
    r.render(this.scene, this.cam);
    r.setClearColor(cc, ca);
    r.setRenderTarget(prev);
    r.autoClear = auto;
    return this.rt.texture;
  }

  dispose() {
    this.rt?.dispose();
    this.geo.dispose();
    this.mat.dispose();
  }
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
  private counter: GpuCounter;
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
        tPos: u(null), tVel: u(null), tAttr: u(null), tPerm: u(permTexture()), tSdf: u(emptySdfTexture()), tGrid: u(permTexture()),
        uTexW: u(this.side), uCap: u(this.cap), uSpawnStart: u(0), uSpawnCount: u(0), uSpawnRate: u(0),
        uSerial: u(0), uSeed: u(seedKey(spec.seed)), uDt: u(0), uTime: u(0),
        uShape: u(1), uRadial: u(0), uEPos: u(new THREE.Vector3()),
        uSize: u(0), uSurface: u(0), uLife: u(1), uLifeVar: u(0), uSpeed: u(0), uSpeedVar: u(0), uSpread: u(0),
        uPSize: u(1), uPSizeVar: u(0), uTemp: u(1), uTempVar: u(0), uCool: u(1), uSpin: u(0), uRandRot: u(1),
        uModCount: u(0),
        uModType: u(new Array(MAXM).fill(0)),
        uModA: u(Array.from({ length: MAXM }, () => new THREE.Vector4())),
        uModB: u(Array.from({ length: MAXM }, () => new THREE.Vector4())),
        uModC: u(Array.from({ length: MAXM }, () => new THREE.Vector4(0, 0, 0, 1))),
        uModD: u(Array.from({ length: MAXM }, () => new THREE.Vector4())),
        uSol: u(new THREE.Vector4(0, 1, 1, 1)),
      },
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.mat);
    this.counter = new GpuCounter(renderer, this.side);
    this.reset();
  }

  /** Current state textures: [pos+age, vel+life, size0/rot/temp/seed]. */
  get textures(): THREE.Texture[] {
    return this.rt[this.cur].textures;
  }

  /** Live particles: exact (GPU readback, a frame or two behind) once available, else the emitter's estimate. */
  get alive(): number {
    return this.counter.value ?? this.emitter.alive();
  }

  /** Is `alive` an exact count? */
  get exact(): boolean {
    return this.counter.exact;
  }

  /** Kick off a (throttled, asynchronous) exact count of the current state. */
  updateCount() {
    this.counter.request(this.textures[1]);
  }

  reset() {
    this.time = 0;
    this.emitter.reset();
    this.counter?.invalidate();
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
    u.uSpawnRate.value = range.rate;
    u.uSerial.value = range.serial;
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
    const Cq = u.uModC.value as THREE.Vector4[], Dm = u.uModD.value as THREE.Vector4[];
    const sdfs: Sdf[] = [], slot: (Sdf | null)[] = new Array(MAXM).fill(null);
    const sep = separationOf(ev, this.spec.chain);
    let m = 0, sepDone = false;
    for (let k = 1; k < this.spec.chain.length && m < MAXM; k++) {
      const { id, type } = this.spec.chain[k];
      const t = MOD_TYPE[type];
      if (!t) continue; // size-over-life is applied at render time
      if (type === 'separate') { if (!sep || sepDone) continue; sepDone = true; } // only the first Separation acts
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
        case 'separate': A[m].set(sep!.ox, sep!.oy, sep!.oz, sep!.h); B[m].set(sep!.res, sep!.strength, sep!.rho0, sep!.visc); break;
        case 'ground': A[m].set(M('height'), M('bounce'), M('friction'), ev.param(id, 'kill') ? 1 : 0); Dm[m].set(M('pradius'), 0, 0, 0); break;
        case 'collider': {
          const c = colliderOf(ev, id, dt);
          types[m] = COLLIDER + (c.box ? 1 : 0) + (c.inside ? 2 : 0) + (c.kill ? 4 : 0) + (c.mesh ? 8 : 0);
          A[m].set(c.cx, c.cy, c.cz, c.bounce);
          if (c.mesh) {
            // res 0 = missing mesh → the shader skips it
            if (c.sdf) { if (!sdfs.includes(c.sdf)) sdfs.push(c.sdf); slot[m] = c.sdf; B[m].set(c.hx, c.sdf.res, 0, c.fr); }
            else B[m].set(c.hx, 0, 0, c.fr);
          } else B[m].set(c.hx, c.hy, c.hz, c.fr);
          Cq[m].set(c.ox, c.oy, c.oz, c.ow);
          Dm[m].set(c.pr ?? 0, 0, 0, 0);
          break;
        }
      }
      m++;
    }
    u.uModCount.value = m;
    const sc = sizeCurve(ev, this.spec.chain);
    (u.uSol.value as THREE.Vector4).set(sc ? 1 : 0, sc?.[0] ?? 1, sc?.[1] ?? 1, sc?.[2] ?? 1);
    if (sdfs.length || this.sdfList.length) {
      const z0 = this.syncSdf(sdfs);
      for (let k = 0; k < m; k++) if (slot[k]) B[k].z = z0.get(slot[k]!)!;
    }

    const src = this.rt[this.cur], dst = this.rt[1 - this.cur];
    if (sep) {
      // splat this step's starting state (before spawning, like the CPU) — Density × particles weigh 1/×
      this.grid ??= new SepGrid(this.renderer, this.side, this.cap);
      u.tGrid.value = this.grid.splat(sep, src.textures[0], src.textures[1], 1 / Math.max(1e-3, mul));
    }
    u.tPos.value = src.textures[0]; u.tVel.value = src.textures[1]; u.tAttr.value = src.textures[2];
    const prev = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(dst);
    this.quad.render(this.renderer);
    this.renderer.setRenderTarget(prev);
    this.cur = 1 - this.cur;
  }

  private grid: SepGrid | null = null;
  private sdfList: Sdf[] = [];
  private sdfZ = new Map<Sdf, number>();
  private sdfTex: THREE.Data3DTexture | null = null;
  /**
   * Keep the SDF atlas in sync with the mesh colliders of this step: every SDF gets a z-slab of a
   * maxRes × maxRes × Σres float texture (rebuilt only when the set changes). Returns slab offsets.
   */
  private syncSdf(want: Sdf[]): Map<Sdf, number> {
    const same = want.length === this.sdfList.length && want.every((x) => this.sdfList.includes(x));
    if (same) return this.sdfZ;
    this.sdfTex?.dispose();
    this.sdfTex = null;
    this.sdfList = want.slice();
    this.sdfZ = new Map();
    const u = this.mat.uniforms;
    if (!want.length) { u.tSdf.value = emptySdfTexture(); return this.sdfZ; }
    const W = Math.max(...want.map((x) => x.res)), D = want.reduce((a, x) => a + x.res, 0);
    const data = new Float32Array(W * W * D);
    let z0 = 0;
    for (const sd of want) {
      const R = sd.res;
      for (let z = 0; z < R; z++) for (let y = 0; y < R; y++) data.set(sd.data.subarray(R * (y + R * z), R * (y + R * z) + R), W * (y + W * (z + z0)));
      this.sdfZ.set(sd, z0);
      z0 += R;
    }
    const t = new THREE.Data3DTexture(data, W, W, D);
    t.format = THREE.RedFormat; t.type = THREE.FloatType;
    t.minFilter = t.magFilter = THREE.NearestFilter;
    t.generateMipmaps = false; t.unpackAlignment = 1;
    t.needsUpdate = true;
    this.sdfTex = t;
    u.tSdf.value = t;
    return this.sdfZ;
  }

  /** Size-over-life uniform for the render shader: (enabled, start, end, curve). Last Size node wins, like the CPU path. */
  sizeOverLife(ev: Evaluator, out: THREE.Vector4) {
    const s = sizeCurve(ev, this.spec.chain);
    if (s) out.set(1, s[0], s[1], s[2]); else out.set(0, 1, 1, 1);
  }

  dispose() {
    this.grid?.dispose();
    this.sdfTex?.dispose();
    this.counter.dispose();
    this.rt.forEach((t) => t.dispose());
    this.mat.dispose();
    this.quad.dispose();
  }
}
