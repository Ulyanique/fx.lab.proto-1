import { SimCore, type FromSim, type PackedLayer, type ToSim, type View } from './simcore';
import type { Graph } from './types';
import SimWorker from './sim.worker?worker&inline';

export interface SimFrame { epoch: number; t: number; ms: number; layers: PackedLayer[] }

/**
 * Runs the particle simulation off the main thread when possible.
 * Usage per rendered frame: `poll()` → render → `request(dt, view, freed)`.
 * Falls back to running SimCore synchronously if Workers are unavailable or the worker crashes.
 */
export class SimClient {
  mode: 'worker' | 'main' = 'worker';
  private worker: Worker | null = null;
  private local: SimCore | null = null;
  private busy = false;
  private pendingDt = 0;
  private latest: SimFrame | null = null;
  private epoch = 0;
  private graph: Graph | null = null;
  private gpuOk = false;

  constructor(useWorker = true) {
    if (!useWorker) { this.useLocal(); return; }
    try {
      this.worker = new SimWorker();
      this.worker.onmessage = (e: MessageEvent<FromSim>) => {
        this.busy = false;
        const f = e.data;
        if (f.epoch !== this.epoch) return; // answered a request from before a restart
        this.latest = f;
        this.seekBusy = false;
        if (this.queuedSeek !== null) { const t = this.queuedSeek; this.queuedSeek = null; this.seek(t); }
      };
      this.worker.onerror = (e) => {
        console.warn('[fxlab] sim worker failed, falling back to main thread', e.message);
        this.useLocal();
      };
    } catch (e) {
      console.warn('[fxlab] Web Workers unavailable, simulating on the main thread', e);
      this.useLocal();
    }
  }

  private useLocal() {
    this.worker?.terminate();
    this.worker = null;
    this.mode = 'main';
    this.busy = false;
    this.local = new SimCore();
    this.local.setGpu(this.gpuOk);
    if (this.graph) this.local.setGraph(this.graph);
  }

  private post(m: ToSim, transfer: Transferable[] = []) {
    this.worker!.postMessage(m, transfer);
  }

  /** Tell the sim which layers the renderer simulates on the GPU itself. */
  setGpu(ok: boolean) {
    this.gpuOk = ok;
    if (this.worker) this.post({ type: 'gpu', ok });
    else this.local!.setGpu(ok);
  }

  setGraph(g: Graph) {
    this.graph = g;
    if (this.worker) this.post({ type: 'graph', graph: g });
    else this.local!.setGraph(g);
  }

  restart() {
    this.queuedSeek = null;
    this.reset(0);
  }

  private reset(t: number) {
    this.epoch++;
    this.pendingDt = 0;
    this.latest = null;
    if (this.worker) this.post({ type: 'restart', epoch: this.epoch, t });
    else if (t > 0) this.local!.seek(t);
    else this.local!.restart();
  }

  /**
   * Jump to time t (re-simulates from 0). While the worker is still busy with a previous seek, only the
   * newest target is kept, so scrubbing never builds up a queue.
   */
  seek(t: number) {
    if (this.worker && this.seekBusy) { this.queuedSeek = t; return; }
    this.seekBusy = !!this.worker;
    this.reset(t);
  }
  private seekBusy = false;
  private queuedSeek: number | null = null;

  /** Newest finished frame, if any arrived since the last poll. */
  poll(): SimFrame | null {
    const f = this.latest;
    this.latest = null;
    return f;
  }

  /**
   * Ask for the next frame, advancing by `dt` (0 while paused — still re-sorts for the camera).
   * `freed` are packed buffers the renderer no longer references; they're handed back for reuse.
   */
  request(dt: number, view: View, freed: { id: string; sig: string; buf: Float32Array }[]) {
    this.pendingDt += dt;
    if (this.local) {
      for (const r of freed) this.local.recycle(r.id, r.sig, r.buf);
      const t0 = performance.now();
      this.local.advance(this.pendingDt);
      this.pendingDt = 0;
      const layers = this.local.pack(view);
      this.latest = { epoch: this.epoch, t: this.local.t, ms: performance.now() - t0, layers };
      return;
    }
    if (this.busy) {
      // worker still crunching: keep buffers for the next request so the pool doesn't drain
      this.carry.push(...freed);
      return;
    }
    const recycle = [...this.carry, ...freed];
    this.carry = [];
    this.busy = true;
    const dtSend = this.pendingDt;
    this.pendingDt = 0;
    this.post({ type: 'step', epoch: this.epoch, dt: dtSend, view, recycle }, recycle.map((r) => r.buf.buffer));
  }
  private carry: { id: string; sig: string; buf: Float32Array }[] = [];

  dispose() {
    this.worker?.terminate();
    this.worker = null;
    this.local = null;
  }
}
