/// <reference lib="webworker" />
import { SimCore, type FromSim, type ToSim } from './simcore';

const core = new SimCore();
let epoch = 0;

self.onmessage = (e: MessageEvent<ToSim>) => {
  const m = e.data;
  switch (m.type) {
    case 'graph':
      core.setGraph(m.graph);
      break;
    case 'gpu':
      core.setGpu(m.ok);
      break;
    case 'restart':
      epoch = m.epoch;
      if (m.t) core.seek(m.t);
      else core.restart();
      break;
    case 'step': {
      for (const r of m.recycle) core.recycle(r.id, r.sig, r.buf);
      if (m.epoch !== epoch) {
        // stale request from before a restart: answer so the client isn't stuck waiting
        const msg: FromSim = { type: 'frame', epoch: m.epoch, t: core.t, ms: 0, layers: [] };
        self.postMessage(msg);
        break;
      }
      const t0 = performance.now();
      core.advance(m.dt);
      const layers = core.pack(m.view);
      const msg: FromSim = { type: 'frame', epoch, t: core.t, ms: performance.now() - t0, layers };
      (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, layers.map((l) => l.buf.buffer));
      break;
    }
  }
};
