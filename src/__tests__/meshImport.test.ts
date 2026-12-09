import { describe, expect, it } from 'vitest';
import { parseGLB, parseGLTF, parseMeshFile, parseOBJ, parseSTL } from '../ui/meshImport';

const enc = (s: string) => new TextEncoder().encode(s);

describe('mesh file parsers', () => {
  it('OBJ: quads fan-triangulated, slashes, negative indices, junk ignored', () => {
    const m = parseOBJ(['# cube-ish', 'o thing', 'v 0 0 0', 'v 1 0 0', 'v 1 1 0', 'v 0 1 0', 'vn 0 0 1', 'f 1/1/1 2/2/1 3//1 4', 'f -4 -2 -1', 'f 1 2 99', 'usemtl x'].join('\n'));
    expect(m.pos.length).toBe(12);
    expect(m.idx).toEqual([0, 1, 2, 0, 2, 3, 0, 2, 3]); // 'f 1 2 99' has only 2 valid corners → no triangle
  });

  it('STL: binary and ASCII', () => {
    const b = new ArrayBuffer(84 + 50 * 2), dv = new DataView(b);
    dv.setUint32(80, 2, true);
    for (let t = 0; t < 2; t++) for (let k = 0; k < 9; k++) dv.setFloat32(84 + t * 50 + 12 + k * 4, t * 10 + k, true);
    const bin = parseSTL(b);
    expect(bin.pos).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
    expect(bin.idx).toEqual([0, 1, 2, 3, 4, 5]);
    const ascii = parseSTL(enc('solid s\nfacet normal 0 0 1\n outer loop\n  vertex 0 0 0\n  vertex 1 0 0\n  vertex 0 1e0 0\n endloop\nendfacet\nendsolid s\n').buffer as ArrayBuffer);
    expect(ascii.pos).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  });

  // one triangle; uint16 indices; a parent node with translation and a child with a 2× scale matrix
  const gltfParts = () => {
    const f = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), ix = new Uint16Array([0, 1, 2, 0]);
    const bin = new Uint8Array(36 + 8);
    bin.set(new Uint8Array(f.buffer), 0); bin.set(new Uint8Array(ix.buffer), 36);
    const json = {
      asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
      nodes: [{ translation: [5, 0, 0], children: [1] }, { matrix: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1], mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }, { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 6 }],
      buffers: [{ byteLength: 44 } as { byteLength: number; uri?: string }],
    };
    return { json, bin };
  };
  const WANT = [5, 0, 0, 7, 0, 0, 5, 2, 0];

  it('glTF with an embedded base64 buffer, node hierarchy transforms', () => {
    const { json, bin } = gltfParts();
    json.buffers[0].uri = 'data:application/octet-stream;base64,' + btoa(String.fromCharCode(...bin));
    const m = parseMeshFile('gltf', enc(JSON.stringify(json)).buffer as ArrayBuffer);
    expect(m.pos).toEqual(WANT);
    expect(m.idx).toEqual([0, 1, 2]);
  });

  it('GLB container', () => {
    const { json, bin } = gltfParts();
    let js = enc(JSON.stringify(json));
    const pad = (4 - (js.length % 4)) % 4;
    js = enc(JSON.stringify(json) + ' '.repeat(pad));
    const total = 12 + 8 + js.length + 8 + bin.length;
    const out = new Uint8Array(total), dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
    dv.setUint32(12, js.length, true); dv.setUint32(16, 0x4e4f534a, true); out.set(js, 20);
    const o = 20 + js.length;
    dv.setUint32(o, bin.length, true); dv.setUint32(o + 4, 0x004e4942, true); out.set(bin, o + 8);
    const m = parseGLB(out.buffer);
    expect(m.pos).toEqual(WANT);
    expect(m.idx).toEqual([0, 1, 2]);
  });

  it('glTF: strips, normalized ints, and clear errors for unsupported files', () => {
    const q = new Int16Array([0, 0, 0, 0, 32767, 0, 0, 0, 0, 32767, 0, 0, 32767, 32767, 0, 0]); // VEC3 padded to 8-byte stride
    const json = {
      asset: { version: '2.0' },
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 5 }] }],
      accessors: [{ bufferView: 0, componentType: 5122, normalized: true, count: 4, type: 'VEC3' }],
      bufferViews: [{ buffer: 0, byteLength: 32, byteStride: 8 }],
      buffers: [{ byteLength: 32 }],
    };
    const m = parseGLTF(json, new Uint8Array(q.buffer));
    expect(m.pos).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]);
    expect(m.idx).toEqual([0, 1, 2, 2, 1, 3]);
    expect(() => parseGLTF({ extensionsRequired: ['KHR_draco_mesh_compression'] }, null)).toThrow(/compress/);
    expect(() => parseGLTF({ buffers: [{ uri: 'scene.bin' }] }, null)).toThrow(/external/);
    expect(() => parseMeshFile('fbx', new ArrayBuffer(0))).toThrow(/unsupported/);
    expect(() => parseGLB(new ArrayBuffer(24))).toThrow(/GLB/);
  });
});
