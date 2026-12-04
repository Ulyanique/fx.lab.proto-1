import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { DEFS, RENDER_TYPES, defaultParams } from './defs';
import { Evaluator } from './evaluator';
import { getNoiseTile } from './noise';
import { PARTICLE_FRAG, PARTICLE_VERT, FILM_FRAG, FILM_VERT } from './shaders';
import { ParticleSystem, type ChainItem } from './sim';
import type { Graph, RampStop } from './types';

export const runtime = {
  values: new Map<string, number>(),
  counts: new Map<string, number>(),
  fps: 0,
  total: 0,
  time: 0,
};

function buildRamp(stops: RampStop[]): Uint16Array {
  const s = [...stops].sort((a, b) => a.p - b.p).map((x) => ({ p: x.p, c: new THREE.Color(x.c) }));
  if (!s.length) s.push({ p: 0, c: new THREE.Color(0xffffff) });
  const out = new Uint16Array(256 * 4);
  const tmp = new THREE.Color();
  for (let i = 0; i < 256; i++) {
    const u = i / 255;
    let k = 0;
    while (k < s.length - 1 && s[k + 1].p < u) k++;
    const a = s[k], b = s[Math.min(k + 1, s.length - 1)];
    const t = b.p > a.p ? Math.min(1, Math.max(0, (u - a.p) / (b.p - a.p))) : 0;
    tmp.copy(a.c).lerp(b.c, t);
    out[i * 4] = THREE.DataUtils.toHalfFloat(tmp.r);
    out[i * 4 + 1] = THREE.DataUtils.toHalfFloat(tmp.g);
    out[i * 4 + 2] = THREE.DataUtils.toHalfFloat(tmp.b);
    out[i * 4 + 3] = THREE.DataUtils.toHalfFloat(1);
  }
  return out;
}

type Shared = Record<string, THREE.IUniform>;

class Layer {
  mesh: THREE.Mesh;
  geo: THREE.InstancedBufferGeometry;
  mat: THREE.ShaderMaterial;
  sys: ParticleSystem;
  rampTex: THREE.DataTexture;
  rampKey = '';
  private aPos: THREE.InstancedBufferAttribute;
  private aVel: THREE.InstancedBufferAttribute;
  private aData: THREE.InstancedBufferAttribute;
  private aTemp: THREE.InstancedBufferAttribute;
  private keys: Float64Array;

  constructor(public id: string, public chain: ChainItem[], cap: number, seed: number, public sig: string, shared: Shared) {
    this.sys = new ParticleSystem(cap, seed);
    this.keys = new Float64Array(cap);
    const g = (this.geo = new THREE.InstancedBufferGeometry());
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const mk = (n: number, name: string) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(cap * n), n);
      a.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute(name, a);
      return a;
    };
    this.aPos = mk(3, 'iPos');
    this.aVel = mk(3, 'iVel');
    this.aData = mk(4, 'iData');
    this.aTemp = mk(1, 'iTemp');
    g.instanceCount = 0;

    this.rampTex = new THREE.DataTexture(new Uint16Array(256 * 4), 256, 1, THREE.RGBAFormat, THREE.HalfFloatType);
    this.rampTex.minFilter = this.rampTex.magFilter = THREE.LinearFilter;
    this.rampTex.generateMipmaps = false;

    const f = (v: number) => ({ value: v });
    this.mat = new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      uniforms: {
        ...shared,
        uRamp: { value: this.rampTex },
        uType: f(0), uRampSrc: f(0), uOpacity: f(1), uIntensity: f(1), uHdr: f(0), uAdditive: f(0),
        uFadeIn: f(0.1), uFadeOut: f(0.5), uErode: f(0.5), uDetail: f(1), uWarp: f(0.5), uScale: f(1),
        uLit: f(1), uEmissive: f(0), uSoft: f(0), uOrient: f(0), uStretch: f(0),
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
  }

  updateParams(ev: Evaluator) {
    const id = this.id, u = this.mat.uniforms;
    const N = (k: string) => ev.num(id, k);
    u.uType.value = Math.max(0, RENDER_TYPES.indexOf(ev.str(id, 'type')));
    u.uOrient.value = ev.str(id, 'orient') === 'Ground' ? 1 : 0;
    u.uRampSrc.value = ev.str(id, 'rampSrc') === 'Heat' ? 1 : 0;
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
    this.mesh.renderOrder = 10 + N('order');
    const ramp = ev.param(id, 'ramp') as RampStop[];
    const key = JSON.stringify(ramp);
    if (key !== this.rampKey) {
      this.rampKey = key;
      this.rampTex.image.data = buildRamp(Array.isArray(ramp) ? ramp : []) as any;
      this.rampTex.needsUpdate = true;
    }
  }

  sync(cam: THREE.Camera, fwd: THREE.Vector3) {
    const s = this.sys, n = s.n;
    const sorted = this.mat.uniforms.uAdditive.value < 0.99 && n > 1;
    const P = this.aPos.array as Float32Array, V = this.aVel.array as Float32Array;
    const D = this.aData.array as Float32Array, T = this.aTemp.array as Float32Array;
    let keys: Float64Array | null = null;
    if (sorted) {
      keys = this.keys.subarray(0, n);
      const cx = cam.position.x, cy = cam.position.y, cz = cam.position.z;
      for (let i = 0; i < n; i++) {
        const d = (s.pos[i * 3] - cx) * fwd.x + (s.pos[i * 3 + 1] - cy) * fwd.y + (s.pos[i * 3 + 2] - cz) * fwd.z;
        const q = Math.max(0, Math.min(999999, (d * 1000) | 0));
        keys[i] = (1e6 - q) * 65536 + i;
      }
      keys.sort();
    }
    for (let k = 0; k < n; k++) {
      const i = keys ? keys[k] % 65536 : k;
      P[k * 3] = s.pos[i * 3]; P[k * 3 + 1] = s.pos[i * 3 + 1]; P[k * 3 + 2] = s.pos[i * 3 + 2];
      V[k * 3] = s.vel[i * 3]; V[k * 3 + 1] = s.vel[i * 3 + 1]; V[k * 3 + 2] = s.vel[i * 3 + 2];
      D[k * 4] = s.data[i * 4]; D[k * 4 + 1] = s.data[i * 4 + 1]; D[k * 4 + 2] = s.data[i * 4 + 2]; D[k * 4 + 3] = s.data[i * 4 + 3];
      T[k] = s.temp[i];
    }
    if (n > 0) {
      for (const a of [this.aPos, this.aVel, this.aData, this.aTemp]) {
        a.clearUpdateRanges();
        a.addUpdateRange(0, n * a.itemSize);
        a.needsUpdate = true;
      }
    }
    this.geo.instanceCount = n;
  }

  dispose() {
    this.geo.dispose();
    this.mat.dispose();
    this.rampTex.dispose();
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
  private groundMat: THREE.MeshStandardMaterial;
  private groundKind = '';
  private groundTex = new Map<string, THREE.CanvasTexture>();
  private shared: Shared;
  private ro: ResizeObserver;
  private fwd = new THREE.Vector3();
  private outDefaults = defaultParams('output');

  constructor(private container: HTMLElement) {
    const w = container.clientWidth || 800, h = container.clientHeight || 600;
    this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(w, h);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.display = 'block';

    this.camera = new THREE.PerspectiveCamera(42, w / h, 0.05, 400);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.01;
    this.controls.minDistance = 0.5;
    this.controls.maxDistance = 80;
    this.frameCamera();

    this.scene.background = new THREE.Color('#05070b');
    this.scene.fog = new THREE.FogExp2('#05070b', 0.03);

    this.hemi = new THREE.HemisphereLight('#8fa6d0', '#202020', 0.5);
    this.sunL = new THREE.DirectionalLight('#a9bcff', 1);
    this.scene.add(this.hemi, this.sunL);
    for (let i = 0; i < 3; i++) {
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
      uLP: { value: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] },
      uLC: { value: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] },
    };

    const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: 4 });
    this.composer = new EffectComposer(this.renderer, rt);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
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
    this.ro.observe(container);
    this.resize();
    this.loop = this.loop.bind(this);
    this.raf = requestAnimationFrame(this.loop);
  }

  frameCamera() {
    this.camera.position.set(6.2, 2.9, 8.6);
    this.controls.target.set(0, 1.4, 0);
    this.controls.update();
  }

  setAutoRotate(v: boolean) {
    this.controls.autoRotate = v;
    this.controls.autoRotateSpeed = 0.8;
  }

  resize() {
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
    const sig =
      g.nodes.map((n) => n.id + ':' + n.type + (n.type === 'emitter' ? ':' + n.params.max + ':' + n.params.seed : '')).join(',') +
      '|' + g.links.map((l) => l.from + '>' + l.to + ':' + l.port).join(',');
    if (sig !== this.sig) {
      this.sig = sig;
      this.dirty = true;
    }
  }

  restart() {
    this.t = 0;
    this.layers.forEach((l) => l.sys.reset());
  }

  capture(): string {
    this.composer.render();
    return this.renderer.domElement.toDataURL('image/png');
  }

  private chainOf(renderId: string): ChainItem[] | null {
    const items: ChainItem[] = [];
    let cur = this.ev.upstream(renderId, 'in');
    for (let guard = 0; cur && guard < 64; guard++) {
      const n = this.ev.node(cur);
      const d = n && DEFS[n.type];
      if (!n || !d) return null;
      items.push({ id: n.id, type: n.type });
      if (d.cat === 'Emitter') return items.reverse();
      if (d.cat !== 'Modifier') return null;
      cur = this.ev.upstream(cur, 'in');
    }
    return null;
  }

  private compile() {
    const ev = this.ev, g = ev.graph;
    const out = g.nodes.find((n) => n.type === 'output');
    this.outId = out?.id;
    const srcs = out ? g.links.filter((l) => l.to === out.id && l.port === 'in').map((l) => l.from) : [];
    const keep = new Set<string>();
    const lights: string[] = [];
    for (const sid of srcs) {
      const n = ev.node(sid);
      if (!n) continue;
      if (n.type === 'light') { lights.push(sid); continue; }
      if (n.type !== 'render') continue;
      const chain = this.chainOf(sid);
      if (!chain) continue;
      const cap = Math.max(1, Math.min(40000, Math.round(ev.num(chain[0].id, 'max'))));
      const seed = Math.round(ev.num(chain[0].id, 'seed'));
      const sig = chain.map((c) => c.id + ':' + c.type).join('>') + '|' + cap + '|' + seed;
      let L = this.layers.get(sid);
      if (!L || L.sig !== sig) {
        if (L) { this.scene.remove(L.mesh); L.dispose(); }
        L = new Layer(sid, chain, cap, seed, sig, this.shared);
        L.sys.time = this.t;
        this.layers.set(sid, L);
        this.scene.add(L.mesh);
      }
      keep.add(sid);
    }
    for (const [id, L] of this.layers) {
      if (!keep.has(id)) { this.scene.remove(L.mesh); L.dispose(); this.layers.delete(id); }
    }
    this.lightIds = lights.slice(0, 3);
    this.dirty = false;
  }

  private O(k: string): number {
    return this.outId ? this.ev.num(this.outId, k) : Number(this.outDefaults[k]);
  }
  private OS(k: string): string {
    return this.outId ? this.ev.str(this.outId, k) : String(this.outDefaults[k]);
  }

  private applyScene() {
    this.renderer.toneMappingExposure = this.O('exposure');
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
    for (let i = 0; i < 3; i++) {
      const id = this.lightIds[i];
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
    this.film.uniforms.uGrain.value = this.O('grain');
    this.film.uniforms.uVig.value = this.O('vignette');
    this.film.uniforms.uAb.value = this.O('aberration');
  }

  private loop() {
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    const rawDt = (now - this.last) / 1000;
    this.last = now;
    const dt = Math.min(rawDt, 1 / 20);
    this.fpsAcc += rawDt; this.fpsN++;
    if (this.fpsAcc > 0.5) { runtime.fps = this.fpsN / this.fpsAcc; this.fpsAcc = 0; this.fpsN = 0; }

    const ev = this.ev;
    ev.frame(this.t);
    if (this.dirty) this.compile();

    const loop = this.O('loop');
    if (this.playing) {
      this.t += dt;
      if (loop > 0 && this.t >= loop) { this.restart(); }
      ev.frame(this.t);
    }
    runtime.time = this.t;
    this.shared.uTime.value = this.t;
    this.applyScene();

    this.camera.getWorldDirection(this.fwd);
    let total = 0;
    for (const L of this.layers.values()) {
      if (this.playing && dt > 0) L.sys.step(dt, L.chain, ev);
      L.updateParams(ev);
      L.sync(this.camera, this.fwd);
      runtime.counts.set(L.id, L.sys.n);
      total += L.sys.n;
    }
    runtime.total = total;
    for (const n of ev.graph.nodes) if (DEFS[n.type]?.cat === 'Value') runtime.values.set(n.id, ev.value(n.id));

    this.film.uniforms.uTime.value = now * 0.001;
    this.controls.update();
    this.composer.render();
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.layers.forEach((l) => l.dispose());
    this.controls.dispose();
    this.composer.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }
}
