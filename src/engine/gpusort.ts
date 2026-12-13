import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

const VERT = /* glsl */ `
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

// key = -view depth (far first → back-to-front when sorted ascending); dead/padding slots go last
const KEY_FRAG = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D tPos, tVel;
uniform int uSide, uStateW, uCap;
uniform vec3 uCam, uFwd;
out vec4 oKey;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  int i = c.y * uSide + c.x;
  float key = 3.0e38;
  if (i < uCap) {
    ivec2 s = ivec2(i % uStateW, i / uStateW);
    vec4 P = texelFetch(tPos, s, 0);
    if (texelFetch(tVel, s, 0).w > 0.0) key = -dot(P.xyz - uCam, uFwd);
  }
  oKey = vec4(key, float(i), 0.0, 0.0);
}
`;

// one bitonic compare-exchange step (block size uK, distance uJ); ties broken by index → deterministic
const SORT_FRAG = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D tKeys;
uniform int uSide, uK, uJ;
out vec4 oKey;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  int i = c.y * uSide + c.x;
  int p = i ^ uJ;
  vec4 a = texelFetch(tKeys, c, 0);
  vec4 b = texelFetch(tKeys, ivec2(p % uSide, p / uSide), 0);
  bool takeMin = ((i & uK) == 0) == (i < p);
  bool bLess = b.x < a.x || (b.x == a.x && b.y < a.y);
  oKey = takeMin == bLess ? b : a;
}
`;

const nextPow2 = (x: number) => 1 << Math.ceil(Math.log2(Math.max(1, x)));

/** Number of draw passes a sort of `cap` elements takes (key pass + bitonic network). */
export function sortPasses(cap: number): number {
  const side = nextPow2(Math.ceil(Math.sqrt(cap)));
  const lg = Math.log2(side * side);
  return 1 + (lg * (lg + 1)) / 2;
}

/**
 * Back-to-front ordering of a GPU particle layer, fully on the GPU (bitonic sort over a power-of-two
 * texture). Output texel i = (key, particle index) of the i-th particle to draw.
 */
export class GpuSorter {
  readonly side: number;
  private rt: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private keyMat: THREE.RawShaderMaterial;
  private sortMat: THREE.RawShaderMaterial;
  private quad: FullScreenQuad;
  private cur = 0;

  constructor(private cap: number, stateW: number) {
    this.side = nextPow2(Math.ceil(Math.sqrt(cap)));
    const mk = () => new THREE.WebGLRenderTarget(this.side, this.side, {
      type: THREE.FloatType, format: THREE.RGFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
    });
    this.rt = [mk(), mk()];
    const u = (v: unknown) => ({ value: v });
    this.keyMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: VERT, fragmentShader: KEY_FRAG, depthTest: false, depthWrite: false,
      uniforms: { tPos: u(null), tVel: u(null), uSide: u(this.side), uStateW: u(stateW), uCap: u(cap), uCam: u(new THREE.Vector3()), uFwd: u(new THREE.Vector3()) },
    });
    this.sortMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: VERT, fragmentShader: SORT_FRAG, depthTest: false, depthWrite: false,
      uniforms: { tKeys: u(null), uSide: u(this.side), uK: u(2), uJ: u(1) },
    });
    this.quad = new FullScreenQuad(this.keyMat);
  }

  /** The sorted (key, index) texture from the last `sort()`. */
  get texture(): THREE.Texture {
    return this.rt[this.cur].texture;
  }

  sort(renderer: THREE.WebGLRenderer, tPos: THREE.Texture, tVel: THREE.Texture, cam: THREE.Vector3, fwd: THREE.Vector3) {
    const prev = renderer.getRenderTarget();
    const ku = this.keyMat.uniforms;
    ku.tPos.value = tPos; ku.tVel.value = tVel;
    (ku.uCam.value as THREE.Vector3).copy(cam);
    (ku.uFwd.value as THREE.Vector3).copy(fwd);
    this.quad.material = this.keyMat;
    this.cur = 0;
    renderer.setRenderTarget(this.rt[0]);
    this.quad.render(renderer);

    const n = this.side * this.side, su = this.sortMat.uniforms;
    this.quad.material = this.sortMat;
    for (let k = 2; k <= n; k <<= 1) {
      for (let j = k >> 1; j > 0; j >>= 1) {
        su.tKeys.value = this.rt[this.cur].texture;
        su.uK.value = k;
        su.uJ.value = j;
        renderer.setRenderTarget(this.rt[1 - this.cur]);
        this.quad.render(renderer);
        this.cur = 1 - this.cur;
      }
    }
    renderer.setRenderTarget(prev);
  }

  get capacity() { return this.cap; }

  dispose() {
    this.rt.forEach((t) => t.dispose());
    this.keyMat.dispose();
    this.sortMat.dispose();
    this.quad.dispose();
  }
}
