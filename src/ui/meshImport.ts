/**
 * Mesh file import for the Collider: .obj, .stl (binary/ASCII), .glb and self-contained .gltf.
 * Only triangle positions (with node transforms) are needed, so these are small purpose-built parsers rather
 * than the three.js loaders (which pull ~280 KB of materials/animation/texture code into the single-file build).
 */
import { Matrix4, Quaternion, Vector3 } from 'three';
import { encodeMesh, type MeshAsset } from '../engine/meshsdf';

export const MESH_ACCEPT = '.obj,.stl,.glb,.gltf';
const MAX_FILE = 64 * 1024 * 1024;

export interface RawMesh { pos: number[]; idx: number[] }

/** Read a mesh file into a stored asset (normalized, welded, simplified — see encodeMesh). */
export async function importMeshFile(file: File): Promise<MeshAsset> {
  if (file.size > MAX_FILE) throw new Error(`the file is too big (${(file.size / 1048576).toFixed(0)} MB, limit 64 MB)`);
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  const name = file.name.replace(/\.[^.]+$/, '');
  const m = parseMeshFile(ext, await file.arrayBuffer());
  if (!m.idx.length) throw new Error('no triangles found in the file');
  return encodeMesh(name, m.pos, m.idx);
}

export function parseMeshFile(ext: string, buf: ArrayBuffer): RawMesh {
  switch (ext) {
    case 'obj': return parseOBJ(new TextDecoder().decode(buf));
    case 'stl': return parseSTL(buf);
    case 'glb': return parseGLB(buf);
    case 'gltf': return parseGLTF(JSON.parse(new TextDecoder().decode(buf)), null);
    default: throw new Error('unsupported format — use .obj, .stl, .glb or .gltf');
  }
}

// ---------------------------------------------------------------------------------------------- OBJ

/** Wavefront OBJ: `v` and `f` (polygons fan-triangulated; v, v/vt, v//vn, v/vt/vn; negative = relative). */
export function parseOBJ(text: string): RawMesh {
  const pos: number[] = [], idx: number[] = [];
  let nv = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('v ') || line.startsWith('v\t')) {
      const p = line.slice(2).trim().split(/\s+/);
      pos.push(+p[0] || 0, +p[1] || 0, +p[2] || 0);
      nv++;
    } else if (line.startsWith('f ') || line.startsWith('f\t')) {
      const f: number[] = [];
      for (const tok of line.slice(2).trim().split(/\s+/)) {
        const k = parseInt(tok, 10);
        if (!Number.isFinite(k) || k === 0) continue;
        const i = k > 0 ? k - 1 : nv + k;
        if (i >= 0 && i < nv) f.push(i);
      }
      for (let j = 1; j + 1 < f.length; j++) idx.push(f[0], f[j], f[j + 1]);
    }
  }
  return { pos, idx };
}

// ---------------------------------------------------------------------------------------------- STL

export function parseSTL(buf: ArrayBuffer): RawMesh {
  const dv = new DataView(buf);
  const n = buf.byteLength >= 84 ? dv.getUint32(80, true) : -1;
  if (n >= 0 && 84 + n * 50 === buf.byteLength) {
    const pos = new Array<number>(n * 9);
    for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) pos[t * 9 + k] = dv.getFloat32(84 + t * 50 + 12 + k * 4, true);
    return { pos, idx: Array.from({ length: n * 3 }, (_, i) => i) };
  }
  // ASCII: every `vertex x y z`, three per facet
  const pos: number[] = [];
  const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g;
  const text = new TextDecoder().decode(buf);
  for (let m = re.exec(text); m; m = re.exec(text)) pos.push(+m[1] || 0, +m[2] || 0, +m[3] || 0);
  const nt = Math.floor(pos.length / 9);
  return { pos: pos.slice(0, nt * 9), idx: Array.from({ length: nt * 3 }, (_, i) => i) };
}

// ---------------------------------------------------------------------------------------------- glTF 2.0

/* eslint-disable @typescript-eslint/no-explicit-any */
export function parseGLB(buf: ArrayBuffer): RawMesh {
  const dv = new DataView(buf);
  if (buf.byteLength < 20 || dv.getUint32(0, true) !== 0x46546c67) throw new Error('not a GLB file');
  if (dv.getUint32(4, true) !== 2) throw new Error('only glTF 2.0 is supported');
  let json: any = null, bin: Uint8Array | null = null;
  for (let o = 12; o + 8 <= buf.byteLength;) {
    const len = dv.getUint32(o, true), type = dv.getUint32(o + 4, true);
    const body = new Uint8Array(buf, o + 8, Math.min(len, buf.byteLength - o - 8));
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(body));
    else if (type === 0x004e4942 && !bin) bin = body;
    o += 8 + len + ((4 - (len % 4)) % 4);
  }
  if (!json) throw new Error('GLB has no JSON chunk');
  return parseGLTF(json, bin);
}

const COMP: Record<number, [number, (dv: DataView, o: number) => number, number]> = {
  // componentType: bytes, reader, normalization divisor
  5120: [1, (d, o) => d.getInt8(o), 127], 5121: [1, (d, o) => d.getUint8(o), 255],
  5122: [2, (d, o) => d.getInt16(o, true), 32767], 5123: [2, (d, o) => d.getUint16(o, true), 65535],
  5125: [4, (d, o) => d.getUint32(o, true), 4294967295], 5126: [4, (d, o) => d.getFloat32(o, true), 1],
};
const NCOMP: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

export function parseGLTF(json: any, bin: Uint8Array | null): RawMesh {
  const req: string[] = json.extensionsRequired ?? [];
  const bad = req.find((e) => /draco|meshopt/i.test(e)); // KHR_mesh_quantization is fine: normalized ints are read
  if (bad) throw new Error(`compressed glTF (${bad}) is not supported — re-export without compression`);
  const buffers: (Uint8Array | null)[] = (json.buffers ?? []).map((b: any, i: number) => {
    if (b.uri === undefined) return i === 0 ? bin : null;
    const m = /^data:[^,]*;base64,(.*)$/.exec(b.uri);
    if (!m) throw new Error('external .bin files are not supported — export a .glb or an embedded .gltf');
    const s = atob(m[1]), u = new Uint8Array(s.length);
    for (let k = 0; k < s.length; k++) u[k] = s.charCodeAt(k);
    return u;
  });
  /** Accessor → flat number array (count × components), honouring byteStride and `normalized`. */
  const read = (ai: number): { data: number[]; n: number; count: number } => {
    const a = json.accessors?.[ai];
    if (!a) throw new Error('bad accessor ' + ai);
    const n = NCOMP[a.type] ?? 1, [size, get, div] = COMP[a.componentType] ?? COMP[5126];
    const data = new Array<number>(a.count * n).fill(0);
    if (a.bufferView !== undefined) {
      const bv = json.bufferViews[a.bufferView], b = buffers[bv.buffer];
      if (!b) throw new Error('missing buffer data');
      const dv = new DataView(b.buffer, b.byteOffset + (bv.byteOffset ?? 0), bv.byteLength);
      const stride = bv.byteStride || size * n, off = a.byteOffset ?? 0;
      for (let i = 0; i < a.count; i++) for (let k = 0; k < n; k++) {
        const v = get(dv, off + i * stride + k * size);
        data[i * n + k] = a.normalized ? Math.max(-1, v / div) : v;
      }
    }
    return { data, n, count: a.count };
  };
  const pos: number[] = [], idx: number[] = [];
  const v = new Vector3();
  const addMesh = (mi: number, world: Matrix4) => {
    for (const prim of json.meshes?.[mi]?.primitives ?? []) {
      const mode = prim.mode ?? 4;
      if (mode < 4 || prim.attributes?.POSITION === undefined) continue; // points / lines
      const p = read(prim.attributes.POSITION), base = pos.length / 3;
      for (let i = 0; i < p.count; i++) { v.set(p.data[i * p.n], p.data[i * p.n + 1], p.data[i * p.n + 2]).applyMatrix4(world); pos.push(v.x, v.y, v.z); }
      const ix = prim.indices !== undefined ? read(prim.indices).data : Array.from({ length: p.count }, (_, i) => i);
      const ok = (i: number) => i >= 0 && i < p.count;
      if (mode === 4) {
        for (let i = 0; i + 2 < ix.length; i += 3) if (ok(ix[i]) && ok(ix[i + 1]) && ok(ix[i + 2])) idx.push(base + ix[i], base + ix[i + 1], base + ix[i + 2]);
      } else for (let i = 2; i < ix.length; i++) {
        const [a, b, c] = mode === 5 ? (i % 2 ? [ix[i - 1], ix[i - 2], ix[i]] : [ix[i - 2], ix[i - 1], ix[i]]) : [ix[0], ix[i - 1], ix[i]];
        if (ok(a) && ok(b) && ok(c)) idx.push(base + a, base + b, base + c);
      }
    }
  };
  const nodes: any[] = json.nodes ?? [];
  const local = (nd: any) => {
    const m = new Matrix4();
    if (Array.isArray(nd.matrix) && nd.matrix.length === 16) return m.fromArray(nd.matrix);
    const t = nd.translation ?? [0, 0, 0], r = nd.rotation ?? [0, 0, 0, 1], s = nd.scale ?? [1, 1, 1];
    return m.compose(new Vector3(t[0], t[1], t[2]), new Quaternion(r[0], r[1], r[2], r[3]), new Vector3(s[0], s[1], s[2]));
  };
  const seen = new Set<number>();
  const visit = (ni: number, parent: Matrix4) => {
    if (seen.has(ni) || !nodes[ni]) return; // guards against cycles in malformed files
    seen.add(ni);
    const world = parent.clone().multiply(local(nodes[ni]));
    if (nodes[ni].mesh !== undefined) addMesh(nodes[ni].mesh, world);
    for (const c of nodes[ni].children ?? []) visit(c, world);
  };
  const scene = json.scenes?.[json.scene ?? 0];
  if (scene?.nodes) for (const ni of scene.nodes) visit(ni, new Matrix4());
  else if (nodes.length) {
    const child = new Set(nodes.flatMap((n) => n.children ?? []));
    nodes.forEach((_, i) => { if (!child.has(i)) visit(i, new Matrix4()); });
  } else (json.meshes ?? []).forEach((_: any, i: number) => addMesh(i, new Matrix4()));
  return { pos, idx };
}
