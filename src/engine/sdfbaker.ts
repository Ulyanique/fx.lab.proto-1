import { setSdfBaker, type MeshData, type Sdf } from './meshsdf';
import SdfWorker from './sdf.worker?worker&inline';

let installed = false;

/**
 * Install a Web Worker SDF baker (once per page). Afterwards Evaluators with `asyncSdf` get mesh SDFs
 * without blocking the main thread. No-op where Workers are unavailable (bakes stay synchronous).
 */
export function installSdfWorker() {
  if (installed || typeof Worker === 'undefined') return;
  installed = true;
  let worker: Worker | null = null;
  let seq = 0;
  const waiting = new Map<number, { ok: (s: Sdf) => void; fail: (e: unknown) => void }>();
  const failAll = (e: unknown) => { waiting.forEach((w) => w.fail(e)); waiting.clear(); worker?.terminate(); worker = null; };
  setSdfBaker((m: MeshData, res: number) => new Promise<Sdf>((ok, fail) => {
    try {
      if (!worker) {
        worker = new SdfWorker();
        worker.onmessage = (e: MessageEvent<{ id: number; res: number; data: Float32Array }>) => {
          const w = waiting.get(e.data.id);
          waiting.delete(e.data.id);
          w?.ok({ res: e.data.res, data: e.data.data });
        };
        worker.onerror = (e) => { e.preventDefault(); failAll(new Error(e.message)); };
      }
      const id = ++seq;
      waiting.set(id, { ok, fail });
      const pos = m.pos.slice(), idx = m.idx.slice(); // the cached mesh stays here
      worker.postMessage({ id, pos, idx, res }, [pos.buffer, idx.buffer]);
    } catch (e) { fail(e); }
  }));
}
