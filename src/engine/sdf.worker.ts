/// <reference lib="webworker" />
import { bakeSdf } from './meshsdf';

/** Bakes mesh SDFs off the main thread for the live viewport's GPU layers (see sdfbaker.ts). */
self.onmessage = (e: MessageEvent<{ id: number; pos: Float32Array; idx: Uint32Array; res: number }>) => {
  const { id, pos, idx, res } = e.data;
  const s = bakeSdf(pos, idx, res);
  (self as unknown as DedicatedWorkerGlobalScope).postMessage({ id, res: s.res, data: s.data }, [s.data.buffer]);
};
