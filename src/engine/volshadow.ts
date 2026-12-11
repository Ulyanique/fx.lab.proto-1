import * as THREE from 'three';

/**
 * Volumetric self-shadowing for smoke and dust: an opacity shadow map ("Opacity Shadow Maps", Kim & Neumann 2001).
 *
 * Every frame the shadow-casting particle layers are splatted from the sun's point of view into a 256² map with
 * SLABS depth slices (two RGBA half-float attachments). Slice k holds the optical depth τ accumulated in front of
 * its far boundary, so a lookup is one fetch per attachment plus a linear blend between two slices. A particle adds
 * τ = −ln(1 − α) (its own opacity seen as an absorber), spread over its depth extent, which makes the shadow agree
 * with what you see. Smoke and debris read the map (sun light × e^−τ), and so do the ground and solid colliders:
 * clouds cast soft, coloured-by-density shadows.
 */
export const SLABS = 8;
export const VOL_RES = 256;

/** GLSL: optical depth in front of world point `w` (0 outside the map). Needs the uniforms of `VolumeShadow.uniforms`. */
export const VOL_LOOKUP = /* glsl */ `
uniform sampler2D tVol0;
uniform sampler2D tVol1;
uniform mat4 uVolMat;
uniform float uVolOn;
float volTau(vec3 w) {
  if (uVolOn < 0.5) return 0.0;
  vec4 p = uVolMat * vec4(w, 1.0);
  vec2 uv = p.xy * 0.5 + 0.5;
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0;
  // fade out towards the map border instead of cutting the shadow off hard
  vec2 eb = min(uv, 1.0 - uv);
  float edge = smoothstep(0.0, 0.04, min(eb.x, eb.y));
  float d = clamp(p.z * 0.5 + 0.5, 0.0, 1.0) * ${SLABS.toFixed(1)};
  vec4 a = texture2D(tVol0, uv), b = texture2D(tVol1, uv);
  float c[${SLABS + 1}];
  c[0] = 0.0; c[1] = a.r; c[2] = a.g; c[3] = a.b; c[4] = a.a; c[5] = b.r; c[6] = b.g; c[7] = b.b; c[8] = b.a;
  int i = int(min(floor(d), ${(SLABS - 1).toFixed(1)}));
  return max(mix(c[i], c[i + 1], d - float(i)), 0.0) * edge;
}
`;

/** Fragment shader of the splat pass: optical depth into SLABS cumulative slices. */
export const VOL_SPLAT_FRAG = /* glsl */ `
layout(location = 0) out highp vec4 o0;
layout(location = 1) out highp vec4 o1;
uniform sampler2D uNoise;
uniform mat4 uVolMat;
uniform float uVolRange;
uniform float uType, uOpacity, uFadeIn, uFadeOut, uErode, uDetail, uScale, uSoft, uShadow;
varying vec2 vUv;
varying vec4 vData;
varying float vTemp;
varying vec3 vWorld;
varying float vDepth;
void main() {
  vec2 p = vUv;
  float r2 = dot(p, p);
  if (r2 > 1.0) discard;
  float r = sqrt(r2);
  float age = vData.z, seed = vData.w;
  float fade = smoothstep(0.0, max(uFadeIn, 0.001), age) * (1.0 - smoothstep(1.0 - uFadeOut, 1.0, age));
  float gf = uSoft > 0.001 ? smoothstep(0.0, uSoft, vWorld.y) : 1.0;
  vec2 so = vec2(fract(seed * 13.17), fract(seed * 7.77 + 0.3));
  vec2 uv = p * 0.5 * uScale;
  vec4 n1 = texture2D(uNoise, uv * 0.8 + so + vec2(age * 0.12, age * 0.07));
  float h = n1.b;
  float d;
  if (uType > 5.5) {
    d = 1.0 - smoothstep(0.43, 0.57, r + (0.5 - h) * 0.45);
  } else {
    float f = smoothstep(0.0, 0.95, 1.0 - r) * 1.15 + (h - 0.5) * uDetail;
    float th = uErode * (0.06 + 0.94 * age);
    d = smoothstep(th, th + 0.55, f);
    d = d * d * (1.0 - smoothstep(0.6, 1.0, r));
  }
  float a = clamp(d * fade * gf * uOpacity, 0.0, 0.985);
  float tau = -log(1.0 - a) * uShadow;
  if (tau < 1e-4) discard;
  // spread over the particle's depth extent (its size, in slice units) so slices blend smoothly
  float dc = clamp((uVolMat * vec4(vWorld, 1.0)).z * 0.5 + 0.5, 0.0, 1.0) * ${SLABS.toFixed(1)};
  float ht = max(vData.x / max(uVolRange, 1e-3) * ${SLABS.toFixed(1)} * sqrt(1.0 - r2), 0.05);
  vec4 k0 = vec4(1.0, 2.0, 3.0, 4.0), k1 = k0 + 4.0;
  o0 = tau * clamp((k0 - dc + ht) / (2.0 * ht), 0.0, 1.0);
  o1 = tau * clamp((k1 - dc + ht) / (2.0 * ht), 0.0, 1.0);
}
`;

/** World-space box the map must cover. */
export interface VolBounds { min: THREE.Vector3; max: THREE.Vector3 }

export class VolumeShadow {
  readonly rt: THREE.WebGLRenderTarget;
  readonly scene = new THREE.Scene();
  readonly cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  /** shared with every receiver material (particles, ground, colliders) */
  readonly uniforms = {
    tVol0: { value: null as THREE.Texture | null },
    tVol1: { value: null as THREE.Texture | null },
    uVolMat: { value: new THREE.Matrix4() },
    uVolOn: { value: 0 },
    uVolRange: { value: 1 },
  };
  private clear = new THREE.Color(0, 0, 0);
  private tmpC = new THREE.Color();
  private v = new THREE.Vector3();

  constructor() {
    this.rt = new THREE.WebGLRenderTarget(VOL_RES, VOL_RES, {
      count: 2, type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
    });
    this.uniforms.tVol0.value = this.rt.textures[0];
    this.uniforms.tVol1.value = this.rt.textures[1];
    this.scene.matrixWorldAutoUpdate = true;
  }

  /**
   * Fit the light's orthographic frustum around `b` (snapped to 0.5 m so the slices don't swim as particles
   * move) and splat every visible mesh of `scene`. Returns false (map off) when there's nothing to cast.
   */
  render(renderer: THREE.WebGLRenderer, sunDir: THREE.Vector3, b: VolBounds | null): boolean {
    const u = this.uniforms;
    if (!b || !this.scene.children.some((c) => c.visible)) { u.uVolOn.value = 0; return false; }
    const q = 0.5, mn = b.min.clone().divideScalar(q).floor().multiplyScalar(q), mx = b.max.clone().divideScalar(q).ceil().multiplyScalar(q);
    const center = mn.clone().add(mx).multiplyScalar(0.5);
    const L = this.v.copy(sunDir).normalize();
    const radius = mx.distanceTo(mn) * 0.5 + 1;
    this.cam.position.copy(center).addScaledVector(L, radius);
    this.cam.up.set(0, 1, 0);
    if (Math.abs(L.y) > 0.99) this.cam.up.set(0, 0, 1);
    this.cam.lookAt(center);
    this.cam.updateMatrixWorld();
    const inv = this.cam.matrixWorldInverse;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    const c = new THREE.Vector3();
    for (let i = 0; i < 8; i++) {
      c.set(i & 1 ? mx.x : mn.x, i & 2 ? mx.y : mn.y, i & 4 ? mx.z : mn.z).applyMatrix4(inv);
      x0 = Math.min(x0, c.x); x1 = Math.max(x1, c.x); y0 = Math.min(y0, c.y); y1 = Math.max(y1, c.y); z0 = Math.min(z0, c.z); z1 = Math.max(z1, c.z);
    }
    // the camera looks down −z: near/far are distances in front of it
    Object.assign(this.cam, { left: x0, right: x1, bottom: y0, top: y1, near: -z1, far: -z0 });
    this.cam.updateProjectionMatrix();
    u.uVolMat.value.multiplyMatrices(this.cam.projectionMatrix, inv);
    u.uVolRange.value = z1 - z0;

    const prevRT = renderer.getRenderTarget();
    renderer.getClearColor(this.tmpC);
    const prevA = renderer.getClearAlpha(), prevAuto = renderer.autoClear;
    renderer.setRenderTarget(this.rt);
    renderer.setClearColor(this.clear, 0);
    renderer.autoClear = true;
    renderer.render(this.scene, this.cam);
    renderer.setRenderTarget(prevRT);
    renderer.setClearColor(this.tmpC, prevA);
    renderer.autoClear = prevAuto;
    u.uVolOn.value = 1;
    return true;
  }

  dispose() {
    this.rt.dispose();
  }
}

/**
 * Let a built-in lit material (ground, colliders) receive the volume shadow on its directional (sun) light.
 * Safe to call once per material.
 */
export function receiveVolumeShadow(mat: THREE.Material, uniforms: VolumeShadow['uniforms']) {
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vVolW;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvVolW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vVolW;\n' + VOL_LOOKUP)
      .replace('#include <lights_fragment_begin>', THREE.ShaderChunk.lights_fragment_begin.replace(
        'getDirectionalLightInfo( directionalLight, directLight );',
        'getDirectionalLightInfo( directionalLight, directLight );\n\t\tdirectLight.color *= exp( -volTau( vVolW ) );',
      ));
  };
  mat.customProgramCacheKey = () => 'volshadow';
  mat.needsUpdate = true;
}
