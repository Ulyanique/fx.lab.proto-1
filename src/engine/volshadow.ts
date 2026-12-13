import * as THREE from 'three';

/**
 * Volumetric self-shadowing for smoke and dust: opacity shadow maps ("Opacity Shadow Maps", Kim & Neumann 2001).
 *
 * The shadow-casting particle layers are splatted from a light's point of view into a 256² map with SLABS depth
 * slices (two RGBA half-float attachments). Slice k holds the optical depth τ accumulated in front of its far
 * boundary, so a lookup is one fetch per attachment plus a linear blend between two slices. A particle adds
 * τ = −ln(1 − α) (its own opacity seen as an absorber), spread over its depth extent, which makes the shadow agree
 * with what you see. Depth is linear view depth, so the same code serves:
 *  - the sun: an orthographic map fitted around the casters and the ground their shadow falls on;
 *  - point lights (Light nodes, Emit Light): a perspective map from the light towards the casters, so a fire inside
 *    its smoke lights the underside and leaves the top in shade.
 * Smoke and debris read the maps; the ground and solid colliders read them on their sun and point lights.
 */
export const SLABS = 8;
export const VOL_RES = 256;
/** point lights that get a volume shadow map (the brightest ones) */
export const POINT_MAPS = 2;

/** uniforms the splat pass reads (set by whichever map is being rendered) */
export const makeSplatUniforms = () => ({
  uSplatMat: { value: new THREE.Matrix4() },
  uSplatView: { value: new THREE.Matrix4() },
  uSplatNear: { value: 0 },
  uSplatRange: { value: 1 },
});
export type SplatUniforms = ReturnType<typeof makeSplatUniforms>;

/** GLSL for the lookup of map `p` (uniform prefix): `float volTau_<p>(vec3 w)` = optical depth in front of w. */
function lookupGlsl(p: string): string {
  return /* glsl */ `
uniform sampler2D ${p}A;
uniform sampler2D ${p}B;
uniform mat4 ${p}Mat;
uniform mat4 ${p}View;
uniform float ${p}Near, ${p}Range, ${p}On;
float volTau_${p}(vec3 w) {
  if (${p}On < 0.5) return 0.0;
  vec4 c4 = ${p}Mat * vec4(w, 1.0);
  if (c4.w <= 1e-4) return 0.0;
  vec2 uv = c4.xy / c4.w * 0.5 + 0.5;
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0;
  vec2 eb = min(uv, 1.0 - uv);
  float edge = smoothstep(0.0, 0.04, min(eb.x, eb.y)); // fade out at the map border instead of cutting off
  float d = clamp((-(${p}View * vec4(w, 1.0)).z - ${p}Near) / ${p}Range, 0.0, 1.0) * ${SLABS.toFixed(1)};
  vec4 a = texture2D(${p}A, uv), b = texture2D(${p}B, uv);
  float c[${SLABS + 1}];
  c[0] = 0.0; c[1] = a.r; c[2] = a.g; c[3] = a.b; c[4] = a.a; c[5] = b.r; c[6] = b.g; c[7] = b.b; c[8] = b.a;
  int i = int(min(floor(d), ${(SLABS - 1).toFixed(1)}));
  return max(mix(c[i], c[i + 1], d - float(i)), 0.0) * edge;
}
`;
}

/**
 * GLSL for all receivers: `volTau(w)` (sun) and `pointT(slot, w)` — the transmittance towards point-light slot
 * `slot` (1 when that light has no map).
 */
export const VOL_LOOKUP = [
  lookupGlsl('uVs'),
  ...Array.from({ length: POINT_MAPS }, (_, k) => lookupGlsl('uVp' + k)),
  /* glsl */ `
uniform float uVpSlot[${POINT_MAPS}];
float volTau(vec3 w) { return volTau_uVs(w); }
float pointT(float slot, vec3 w) {
  ${Array.from({ length: POINT_MAPS }, (_, k) => `if (abs(slot - uVpSlot[${k}]) < 0.5) return exp(-volTau_uVp${k}(w));`).join('\n  ')}
  return 1.0;
}
`,
].join('\n');

/** Fragment shader of the splat pass: optical depth into SLABS cumulative slices. */
export const VOL_SPLAT_FRAG = /* glsl */ `
layout(location = 0) out highp vec4 o0;
layout(location = 1) out highp vec4 o1;
uniform sampler2D uNoise;
uniform mat4 uSplatView;
uniform float uSplatNear, uSplatRange;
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
  float dc = clamp((-(uSplatView * vec4(vWorld, 1.0)).z - uSplatNear) / uSplatRange, 0.0, 1.0) * ${SLABS.toFixed(1)};
  float ht = max(vData.x / max(uSplatRange, 1e-3) * ${SLABS.toFixed(1)} * sqrt(1.0 - r2), 0.05);
  vec4 k0 = vec4(1.0, 2.0, 3.0, 4.0), k1 = k0 + 4.0;
  o0 = tau * clamp((k0 - dc + ht) / (2.0 * ht), 0.0, 1.0);
  o1 = tau * clamp((k1 - dc + ht) / (2.0 * ht), 0.0, 1.0);
}
`;

/** World-space box the map must cover. */
export interface VolBounds { min: THREE.Vector3; max: THREE.Vector3 }

const corners = (mn: THREE.Vector3, mx: THREE.Vector3) =>
  Array.from({ length: 8 }, (_, i) => new THREE.Vector3(i & 1 ? mx.x : mn.x, i & 2 ? mx.y : mn.y, i & 4 ? mx.z : mn.z));

/** One opacity shadow map (sun or point light), with its receiver uniforms under prefix `p` (see lookupGlsl). */
export class VolumeMap {
  readonly rt: THREE.WebGLRenderTarget;
  readonly ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  readonly persp = new THREE.PerspectiveCamera(90, 1, 0.05, 10);
  readonly uniforms: Record<string, THREE.IUniform>;
  private clear = new THREE.Color(0, 0, 0);
  private tmpC = new THREE.Color();

  constructor(readonly prefix: string) {
    this.rt = new THREE.WebGLRenderTarget(VOL_RES, VOL_RES, {
      count: 2, type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
    });
    const p = prefix;
    this.uniforms = {
      [p + 'A']: { value: this.rt.textures[0] },
      [p + 'B']: { value: this.rt.textures[1] },
      [p + 'Mat']: { value: new THREE.Matrix4() },
      [p + 'View']: { value: new THREE.Matrix4() },
      [p + 'Near']: { value: 0 },
      [p + 'Range']: { value: 1 },
      [p + 'On']: { value: 0 },
    };
  }

  off() { this.uniforms[this.prefix + 'On'].value = 0; }

  /** Sun: orthographic, fitted around `b` (snapped to 0.5 m so the slices don't swim as particles move). */
  fitSun(sunDir: THREE.Vector3, b: VolBounds): THREE.Camera {
    const q = 0.5, mn = b.min.clone().divideScalar(q).floor().multiplyScalar(q), mx = b.max.clone().divideScalar(q).ceil().multiplyScalar(q);
    const center = mn.clone().add(mx).multiplyScalar(0.5);
    const L = sunDir.clone().normalize(), cam = this.ortho;
    cam.position.copy(center).addScaledVector(L, mx.distanceTo(mn) * 0.5 + 1);
    cam.up.set(0, 1, 0);
    if (Math.abs(L.y) > 0.99) cam.up.set(0, 0, 1);
    cam.lookAt(center);
    cam.updateMatrixWorld();
    const inv = cam.matrixWorldInverse;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const c of corners(mn, mx)) {
      c.applyMatrix4(inv);
      x0 = Math.min(x0, c.x); x1 = Math.max(x1, c.x); y0 = Math.min(y0, c.y); y1 = Math.max(y1, c.y); z0 = Math.min(z0, c.z); z1 = Math.max(z1, c.z);
    }
    Object.assign(cam, { left: x0, right: x1, bottom: y0, top: y1, near: -z1, far: -z0 });
    cam.updateProjectionMatrix();
    return cam;
  }

  /**
   * Point light at `pos`: perspective, aimed at the middle of `b` (straight up when the light sits inside the
   * casters), wide enough for the whole box up to 150°, depth from 5 cm to the farthest corner.
   */
  fitPoint(pos: THREE.Vector3, b: VolBounds): THREE.Camera {
    const cam = this.persp, center = b.min.clone().add(b.max).multiplyScalar(0.5);
    const dir = center.clone().sub(pos);
    const inside = pos.x > b.min.x && pos.x < b.max.x && pos.y > b.min.y && pos.y < b.max.y && pos.z > b.min.z && pos.z < b.max.z;
    if (inside || dir.lengthSq() < 1e-6) dir.set(0, 1, 0);
    dir.normalize();
    let ang = 0, far = 0.5;
    for (const c of corners(b.min, b.max)) {
      const v = c.sub(pos), l = v.length();
      far = Math.max(far, l);
      if (l > 1e-4) ang = Math.max(ang, Math.acos(Math.min(1, Math.max(-1, v.dot(dir) / l))));
    }
    cam.fov = Math.min(150, (ang * 180) / Math.PI * 2 + 8);
    cam.near = 0.05;
    cam.far = far + 0.5;
    cam.position.copy(pos);
    cam.up.set(0, 1, 0);
    if (Math.abs(dir.y) > 0.99) cam.up.set(0, 0, 1);
    cam.lookAt(pos.clone().add(dir));
    cam.updateMatrixWorld();
    cam.updateProjectionMatrix();
    return cam;
  }

  /** Splat `scene` (the casters) from `cam`, publishing the receiver uniforms. */
  render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, cam: THREE.OrthographicCamera | THREE.PerspectiveCamera, splat: SplatUniforms) {
    const p = this.prefix, u = this.uniforms;
    const near = cam.near, range = Math.max(cam.far - cam.near, 1e-3);
    (u[p + 'Mat'].value as THREE.Matrix4).multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    (u[p + 'View'].value as THREE.Matrix4).copy(cam.matrixWorldInverse);
    u[p + 'Near'].value = near;
    u[p + 'Range'].value = range;
    splat.uSplatMat.value.copy(u[p + 'Mat'].value);
    splat.uSplatView.value.copy(cam.matrixWorldInverse);
    splat.uSplatNear.value = near;
    splat.uSplatRange.value = range;

    const prevRT = renderer.getRenderTarget();
    renderer.getClearColor(this.tmpC);
    const prevA = renderer.getClearAlpha(), prevAuto = renderer.autoClear;
    renderer.setRenderTarget(this.rt);
    renderer.setClearColor(this.clear, 0);
    renderer.autoClear = true;
    renderer.render(scene, cam);
    renderer.setRenderTarget(prevRT);
    renderer.setClearColor(this.tmpC, prevA);
    renderer.autoClear = prevAuto;
    u[p + 'On'].value = 1;
  }

  dispose() { this.rt.dispose(); }
}

/** The sun map plus POINT_MAPS point-light maps, sharing one caster scene. */
export class VolumeShadow {
  readonly scene = new THREE.Scene();
  readonly sun = new VolumeMap('uVs');
  readonly points = Array.from({ length: POINT_MAPS }, (_, k) => new VolumeMap('uVp' + k));
  readonly splat = makeSplatUniforms();
  /** light slot each point map serves (−1 = none) */
  readonly slots = { uVpSlot: { value: new Array<number>(POINT_MAPS).fill(-1) } };
  /** every receiver uniform (particles, ground, colliders) */
  readonly uniforms: Record<string, THREE.IUniform> = Object.assign({}, this.sun.uniforms, ...this.points.map((m) => m.uniforms), this.slots);

  get casting() { return this.scene.children.some((c) => c.visible); }

  renderSun(renderer: THREE.WebGLRenderer, sunDir: THREE.Vector3, b: VolBounds | null) {
    if (!b || !this.casting) { this.sun.off(); return; }
    this.sun.render(renderer, this.scene, this.sun.fitSun(sunDir, b) as THREE.OrthographicCamera, this.splat);
  }

  /** `lights`: [slot, position] of the brightest point lights (at most POINT_MAPS used). */
  renderPoints(renderer: THREE.WebGLRenderer, lights: [number, THREE.Vector3][], b: VolBounds | null) {
    const on = !!b && this.casting;
    this.points.forEach((m, k) => {
      const l = on ? lights[k] : undefined;
      this.slots.uVpSlot.value[k] = l ? l[0] : -1;
      if (!l) { m.off(); return; }
      m.render(renderer, this.scene, m.fitPoint(l[1], b!) as THREE.PerspectiveCamera, this.splat);
    });
  }

  dispose() {
    this.sun.dispose();
    this.points.forEach((m) => m.dispose());
  }
}

/**
 * Let a built-in lit material (ground, colliders) receive the volume shadows on its sun (directional) light and
 * its point lights (point light i = light slot i). Safe to call once per material.
 */
export function receiveVolumeShadow(mat: THREE.Material, uniforms: Record<string, THREE.IUniform>) {
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vVolW;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvVolW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vVolW;\n' + VOL_LOOKUP)
      .replace('#include <lights_fragment_begin>', THREE.ShaderChunk.lights_fragment_begin
        .replace(
          'getDirectionalLightInfo( directionalLight, directLight );',
          'getDirectionalLightInfo( directionalLight, directLight );\n\t\tdirectLight.color *= exp( -volTau( vVolW ) );',
        )
        .replace(
          'getPointLightInfo( pointLight, geometryPosition, directLight );',
          'getPointLightInfo( pointLight, geometryPosition, directLight );\n\t\tdirectLight.color *= pointT( float( UNROLLED_LOOP_INDEX ), vVolW );',
        ));
  };
  mat.customProgramCacheKey = () => 'volshadow2';
  mat.needsUpdate = true;
}
