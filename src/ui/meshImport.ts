import { encodeMesh, type MeshAsset } from '../engine/meshsdf';

export const MESH_ACCEPT = '.obj,.stl,.glb,.gltf';
const MAX_FILE = 64 * 1024 * 1024;

/**
 * Read an .obj / .stl / .glb (or self-contained .gltf) file into a mesh asset: all meshes in the file are
 * merged with their transforms baked in, then normalized and simplified (see encodeMesh). The three.js
 * loaders are loaded on demand, so they cost nothing until someone imports a mesh.
 */
export async function importMeshFile(file: File): Promise<MeshAsset> {
  if (file.size > MAX_FILE) throw new Error(`the file is too big (${(file.size / 1048576).toFixed(0)} MB, limit 64 MB)`);
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  const name = file.name.replace(/\.[^.]+$/, '');
  const THREE = await import('three');
  let root: import('three').Object3D;
  if (ext === 'obj') {
    const { OBJLoader } = await import('three/examples/jsm/loaders/OBJLoader.js');
    root = new OBJLoader().parse(await file.text());
  } else if (ext === 'stl') {
    const { STLLoader } = await import('three/examples/jsm/loaders/STLLoader.js');
    root = new THREE.Mesh(new STLLoader().parse(await file.arrayBuffer()));
  } else if (ext === 'glb' || ext === 'gltf') {
    const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
    const data = ext === 'glb' ? await file.arrayBuffer() : await file.text();
    const gltf = await new GLTFLoader().parseAsync(data, '');
    root = gltf.scene;
  } else {
    throw new Error('unsupported format — use .obj, .stl, .glb or .gltf');
  }
  root.updateMatrixWorld(true);
  const pos: number[] = [], idx: number[] = [];
  const v = new THREE.Vector3();
  root.traverse((o) => {
    const m = o as import('three').Mesh;
    if (!m.isMesh || !m.geometry?.attributes.position) return;
    const p = m.geometry.attributes.position, base = pos.length / 3;
    for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i).applyMatrix4(m.matrixWorld); pos.push(v.x, v.y, v.z); }
    const ix = m.geometry.index;
    if (ix) for (let i = 0; i < ix.count; i++) idx.push(base + ix.getX(i));
    else for (let i = 0; i < p.count; i++) idx.push(base + i);
  });
  if (!idx.length) throw new Error('no triangles found in the file');
  return encodeMesh(name, pos, idx);
}
