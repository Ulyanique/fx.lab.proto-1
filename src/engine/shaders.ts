import { VOL_LOOKUP } from './volshadow';

export const PARTICLE_VERT = /* glsl */ `
attribute vec3 iPos;
attribute vec3 iVel;
attribute vec4 iData;
attribute float iTemp;
uniform float uOrient;
uniform float uStretch;
uniform vec2 uGrow; // heat-haze pass: size ×, lift (in sizes); (1, 0) otherwise
varying vec2 vUv;
varying vec4 vData;
varying float vTemp;
varying vec3 vWorld;
varying float vDepth;

void main() {
  vec2 c = position.xy;
  float size = iData.x * uGrow.x;
  vec3 P = iPos + vec3(0.0, size * uGrow.y, 0.0);
  float rot = iData.y;
  float cs = cos(rot), sn = sin(rot);
  vec2 rc = vec2(c.x * cs - c.y * sn, c.x * sn + c.y * cs);
  vec3 R = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 U = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 w;
  if (uOrient > 0.5) {
    w = P + vec3(rc.x, 0.0, rc.y) * size;
  } else if (uStretch > 0.0001) {
    vec3 vv = (viewMatrix * vec4(iVel, 0.0)).xyz;
    float spd = length(iVel);
    float sl = length(vv.xy);
    vec2 dir = sl > 1e-5 ? vv.xy / sl : vec2(1.0, 0.0);
    float proj = sl / max(spd, 1e-5);
    float len = size + uStretch * spd * proj * 0.2;
    vec3 dirW = R * dir.x + U * dir.y;
    vec3 perpW = R * (-dir.y) + U * dir.x;
    w = P + dirW * c.x * len + perpW * c.y * size;
  } else {
    w = P + (R * rc.x + U * rc.y) * size;
  }
  vUv = c;
  vData = iData;
  vTemp = iTemp;
  vWorld = w;
  vec3 fwd = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  vDepth = dot(w - cameraPosition, fwd);
  gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
}
`;

/**
 * GPU-simulated variant: per-instance data comes from the simulation state textures (see gpusim.ts),
 * indexed by gl_InstanceID, instead of instanced attributes. Dead slots collapse to a clipped point.
 */
export const PARTICLE_VERT_GPU = PARTICLE_VERT.replace(
  /attribute vec3 iPos;\nattribute vec3 iVel;\nattribute vec4 iData;\nattribute float iTemp;\n/,
  `uniform highp sampler2D tPos;
uniform highp sampler2D tVel;
uniform highp sampler2D tAttr;
uniform highp sampler2D tOrder; // sorted (key, index) when uSortW > 0
uniform int uTexW;
uniform int uSortW;
uniform vec4 uSOL; // size over life: enabled, start, end, curve
`,
).replace(
  'void main() {\n',
  `void main() {
  int idx = gl_InstanceID;
  if (uSortW > 0) idx = int(texelFetch(tOrder, ivec2(gl_InstanceID % uSortW, gl_InstanceID / uSortW), 0).y);
  ivec2 tc = ivec2(idx % uTexW, idx / uTexW);
  vec4 sP = texelFetch(tPos, tc, 0), sV = texelFetch(tVel, tc, 0), sA = texelFetch(tAttr, tc, 0);
  if (sV.w <= 0.0) { gl_Position = vec4(0.0, 0.0, -2.0, 1.0); return; }
  float a01 = clamp(sP.w / sV.w, 0.0, 1.0);
  float sz = sA.x;
  if (uSOL.x > 0.5) sz *= uSOL.y + (uSOL.z - uSOL.y) * pow(a01, uSOL.w);
  vec3 iPos = sP.xyz;
  vec3 iVel = sV.xyz;
  vec4 iData = vec4(sz, sA.y, a01, sA.w);
  float iTemp = sA.z;
`,
);

export const PARTICLE_FRAG = /* glsl */ `
uniform sampler2D uNoise;
uniform sampler2D uRamp;
uniform float uType, uRampSrc, uOpacity, uIntensity, uHdr, uAdditive;
uniform float uFadeIn, uFadeOut, uErode, uDetail, uWarp, uScale, uLit, uEmissive, uSoft, uTime, uOrient, uScatter;
uniform vec3 uSunDir, uSunColor, uAmb;
uniform sampler2D tSceneDepth; // depth of the opaque scene (ground, colliders), for soft intersections
uniform vec2 uInvRes;
uniform float uDepthOn, uNear, uFar;
${VOL_LOOKUP}
uniform vec3 uLP[5];
uniform vec3 uLC[5];
varying vec2 vUv;
varying vec4 vData;
varying float vTemp;
varying vec3 vWorld;
varying float vDepth;

vec3 rampAt(float u) {
  return texture2D(uRamp, vec2(clamp(u, 0.0, 1.0) * 0.99 + 0.005, 0.5)).rgb;
}

vec3 heatColor(float t) {
  t = max(t, 1e-4);
  return vec3(1.0 - exp(-t * 5.0), 1.0 - exp(-pow(t, 3.0) * 3.0), 1.0 - exp(-pow(t, 5.0) * 2.0));
}

vec2 rot2(vec2 v, float a) {
  float c = cos(a), s = sin(a);
  return vec2(v.x * c - v.y * s, v.x * s + v.y * c);
}

// Henyey-Greenstein phase × 4π (1 for g = 0): forward scattering makes backlit smoke glow at its rim
float phaseHG(float c, float g) {
  float g2 = g * g;
  return (1.0 - g2) / pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5);
}

vec3 shade(vec3 nW, vec3 ps) {
  vec3 L = normalize(uSunDir);
  float wr = clamp((dot(nW, L) + 0.5) / 1.5, 0.0, 1.0);
  // sun light reaching this point through the volume (opacity shadow map); a softer second term stands in for
  // multiple scattering, so the shadowed core stays deep but never pitch black
  float T = exp(-volTau(ps));
  float Tms = mix(T, pow(T, 0.25), 0.45);
  float ph = phaseHG(dot(normalize(vWorld - cameraPosition), L), uScatter);
  vec3 light = uAmb * (0.6 + 0.4 * sqrt(T)) + uSunColor * Tms * mix(wr, ph, 0.5);
  for (int i = 0; i < 5; i++) {
    vec3 tl = uLP[i] - vWorld;
    float d2 = dot(tl, tl);
    vec3 ld = tl * inversesqrt(d2 + 1e-4);
    float w = clamp(dot(nW, ld) * 0.5 + 0.55, 0.0, 1.0);
    // through the smoke between this point and the light (point-light opacity map; 1 for lights without one),
    // with the same soft multiple-scattering floor as the sun
    float Tp = pointT(float(i), ps);
    light += uLC[i] * w / (1.0 + d2 * 0.5) * mix(Tp, pow(Tp, 0.25), 0.45);
  }
  return light;
}

void main() {
  vec2 p = vUv;
  float r2 = dot(p, p);
  float age = vData.z;
  float seed = vData.w;
  float fade = smoothstep(0.0, max(uFadeIn, 0.001), age) * (1.0 - smoothstep(1.0 - uFadeOut, 1.0, age));
  // soft particles, over uSoft metres: the ground plane analytically (exact at any angle), solid colliders through
  // their depth buffer (view-depth gap between the billboard and the surface behind it)
  float gf = 1.0;
  if (uSoft > 0.001) {
    gf = smoothstep(0.0, uSoft, vWorld.y);
    if (uDepthOn > 0.5) {
      float zd = texture2D(tSceneDepth, gl_FragCoord.xy * uInvRes).x;
      float sceneDist = uNear * uFar / (uFar - zd * (uFar - uNear));
      gf *= smoothstep(0.0, uSoft, sceneDist - vDepth);
    }
  }
  float nf = smoothstep(0.1, 0.9, vDepth);
  float vis = fade * gf * nf * uOpacity;
  float ty = floor(uType + 0.5);
  vec3 rgb = vec3(0.0);
  float a = 0.0;
  vec2 so = vec2(fract(seed * 13.17), fract(seed * 7.77 + 0.3));
  bool blob = ty < 1.5 || ty > 5.5;

  if (blob) {
    if (r2 > 1.0) discard;
    float r = sqrt(r2);
    bool fire = ty > 0.5 && ty < 1.5;
    vec2 drift = fire ? vec2(seed * 3.0, -uTime * 0.45 - age * 0.5) : vec2(age * 0.12, age * 0.07);
    vec2 uv = p * 0.5 * uScale;
    vec2 uv1 = uv * 0.8 + so + drift;
    vec4 n1 = texture2D(uNoise, uv1);
    vec2 wv = (n1.rg - 0.5) * uWarp;
    vec4 n2 = texture2D(uNoise, uv * 1.9 + wv + so.yx + drift * 1.7);
    float h = mix(n1.b, n2.b, 0.4);
    if (fire) h = mix(h, n2.a, 0.5);
    float base = smoothstep(0.0, 0.95, 1.0 - r);
    float f = base * 1.15 + (h - 0.5) * uDetail;
    float th = uErode * (0.06 + 0.94 * age);
    float d = smoothstep(th, th + (fire ? 0.9 : 0.55), f);
    d = d * d * (fire ? 1.0 : 1.0) * (1.0 - smoothstep(0.6, 1.0, r));
    if (ty > 5.5) {
      float rr = 0.5 + (h - 0.5) * 0.9;
      d = 1.0 - smoothstep(rr - 0.07, rr + 0.07, r);
    }
    if (fire) {
      float core = d * d;
      float heat = vTemp * (0.25 + 0.75 * core) * (1.0 - 0.45 * age);
      vec3 col = rampAt(uRampSrc > 0.5 ? heat : age) * uIntensity * (1.0 + uHdr * heat);
      a = d * vis;
      rgb = col * a;
    } else {
      float e = 0.012;
      float hx = texture2D(uNoise, uv1 + vec2(e, 0.0)).b - n1.b;
      float hy = texture2D(uNoise, uv1 + vec2(0.0, e)).b - n1.b;
      vec2 gp = vec2(hx, hy) / e;
      vec2 nxy = p * 0.85 - gp * 0.04 * uDetail * uScale;
      float nz = sqrt(max(1.0 - dot(p, p) * 0.72, 0.05));
      vec3 nl = normalize(vec3(rot2(nxy, vData.y), nz));
      vec3 nW = uOrient > 0.5 ? normalize(vec3(nl.x, nl.z, nl.y)) : nl * mat3(viewMatrix);
      // shadow lookup on the visible surface of the puff (a sphere impostor), not its centre plane
      vec3 ps = vWorld + (uOrient > 0.5 ? vec3(0.0, 1.0, 0.0) : normalize(cameraPosition - vWorld)) * vData.x * sqrt(max(1.0 - r2, 0.0)) * 0.75;
      vec3 light = mix(vec3(1.0), shade(nW, ps), uLit);
      float occ = mix(0.62, 1.0, h);
      vec3 alb = rampAt(uRampSrc > 0.5 ? vTemp : age) * uIntensity * occ;
      vec3 emit = heatColor(vTemp) * vTemp * vTemp * vTemp * uEmissive * (0.4 + 0.6 * h);
      a = d * vis;
      rgb = (alb * light + emit) * a;
    }
  } else if (ty < 2.5) {
    // spark: streak
    float sx = max(1.0 - abs(p.x), 0.0);
    float shp = max(pow(sx, 1.6) * exp(-p.y * p.y * 12.0), exp(-r2 * 7.0) * 0.9);
    float heat = vTemp * (1.0 - age * 0.6);
    float fl = 0.75 + 0.25 * sin(uTime * 47.0 + seed * 91.0);
    vec3 col = rampAt(uRampSrc > 0.5 ? heat : age) * uIntensity * (1.0 + uHdr * heat) * fl;
    a = shp * vis;
    rgb = col * a;
  } else if (ty < 3.5) {
    // flash: core + halo + rays + anamorphic streak
    float r = sqrt(r2);
    float core = exp(-r2 * 14.0);
    float halo = 0.1 / (r2 * 7.0 + 0.1) * (1.0 - smoothstep(0.55, 1.0, r));
    float ang = atan(p.y, p.x + 1e-4);
    float rn = texture2D(uNoise, vec2(ang * 0.15915 + seed, 0.37)).a;
    float rays = pow(rn, 2.5) * exp(-r * 3.0) * (1.0 - smoothstep(0.5, 1.0, r)) * 1.6;
    float streak = exp(-abs(p.y) * 28.0) * exp(-abs(p.x) * 2.4) * (1.0 - smoothstep(0.6, 1.0, abs(p.x)));
    float b = core * 1.6 + halo * 0.7 + rays * 0.8 + streak * 0.4;
    vec3 col = rampAt(age) * uIntensity * (1.0 + uHdr * core);
    a = min(b, 1.0) * vis;
    rgb = col * b * vis;
  } else if (ty < 4.5) {
    // shockwave ring
    float r = sqrt(r2);
    float rr = mix(0.1, 0.9, 1.0 - pow(1.0 - age, 3.0));
    float wd = mix(0.16, 0.045, age);
    float q = (r - rr) / wd;
    float ring = exp(-q * q);
    float ang = atan(p.y, p.x + 1e-4);
    float bn = texture2D(uNoise, vec2(ang * 0.15915 + seed, r * 1.3 + seed)).g;
    ring *= 0.45 + bn * 1.1;
    float haze = (1.0 - smoothstep(0.0, max(rr, 0.01), r)) * 0.12 * (1.0 - age);
    float shp = (ring + haze) * (1.0 - smoothstep(0.82, 1.0, r));
    vec3 col = rampAt(age) * uIntensity * (1.0 + uHdr * ring);
    a = shp * vis;
    rgb = col * a;
  } else {
    // soft glow
    float r = sqrt(r2);
    float shp = exp(-r2 * 5.0) * (1.0 - smoothstep(0.6, 1.0, r));
    float heat = vTemp * (1.0 - age * 0.5);
    vec3 col = rampAt(uRampSrc > 0.5 ? heat : age) * uIntensity * (1.0 + uHdr * heat);
    a = shp * vis;
    rgb = col * a;
  }

  rgb = min(rgb, vec3(80.0));
  gl_FragColor = vec4(rgb, a * (1.0 - uAdditive));
}
`;

/**
 * Heat haze, pass 1: hot particles splat a refraction *strength* into a half-res buffer — a soft blob, grown and
 * lifted like the hot air above a flame, weaker with distance. The ripple itself comes from one coherent noise
 * field in the composite, so overlapping particles never add up to a smear.
 */
export const HAZE_FRAG = /* glsl */ `
uniform float uFadeIn, uFadeOut, uHaze, uOpacity;
varying vec2 vUv;
varying vec4 vData;
varying float vTemp;
varying vec3 vWorld;
varying float vDepth;
void main() {
  float r2 = dot(vUv, vUv);
  if (r2 > 1.0) discard;
  float age = vData.z;
  float fade = smoothstep(0.0, max(uFadeIn, 0.001), age) * (1.0 - smoothstep(1.0 - uFadeOut, 1.0, age));
  float shape = (1.0 - r2) * (1.0 - r2) * fade * uOpacity * clamp(vTemp * 1.5, 0.0, 1.0);
  gl_FragColor = vec4(shape * uHaze * 0.35, 0.0, 0.0, 1.0);
}
`;

/**
 * Heat haze, pass 2: displace the frame along a zero-mean noise gradient that rises over time, scaled by the
 * saturated strength (1 − e^−s), at most ~0.6% of the frame height.
 */
export const HAZE_COMPOSITE_FRAG = /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tHaze;
uniform sampler2D uNoise;
uniform float uTime, uAspect;
varying vec2 vUv;
void main() {
  float s = 1.0 - exp(-texture2D(tHaze, vUv).r);
  vec2 q = vec2(vUv.x * uAspect, vUv.y) * 2.2 - vec2(0.0, uTime * 0.35);
  vec2 n = (texture2D(uNoise, q).rg - 0.5) + (texture2D(uNoise, q * 2.7 + vec2(0.31, -uTime * 0.4)).rg - 0.5) * 0.5;
  gl_FragColor = texture2D(tDiffuse, clamp(vUv + n * s * 0.012, vec2(0.0), vec2(1.0)));
}
`;

export const FILM_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const FILM_FRAG = /* glsl */ `
uniform sampler2D tDiffuse;
uniform float uTime, uGrain, uVig, uAb;
uniform vec2 uRes;
varying vec2 vUv;
float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
void main() {
  vec2 cc = vUv - 0.5;
  float ab = uAb * 0.012 * dot(cc, cc);
  vec3 c;
  c.r = texture2D(tDiffuse, vUv + cc * ab * 8.0).r;
  c.g = texture2D(tDiffuse, vUv).g;
  c.b = texture2D(tDiffuse, vUv - cc * ab * 8.0).b;
  c *= 1.0 - uVig * dot(cc, cc) * 1.5;
  float g = hash(vUv * uRes + fract(uTime) * 61.0) - 0.5;
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  c += g * uGrain * (0.35 + 0.65 * (1.0 - l));
  c += (hash(vUv * uRes * 1.37) - 0.5) / 255.0;
  gl_FragColor = vec4(max(c, 0.0), 1.0);
}
`;
