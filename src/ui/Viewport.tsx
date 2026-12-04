import { useEffect, useRef, useState } from 'react';
import { Stage, runtime } from '../engine/stage';
import { useStore } from '../store';

export function Viewport() {
  const host = useRef<HTMLDivElement>(null);
  const stage = useRef<Stage | null>(null);
  const graph = useStore((s) => s.graph);
  const playing = useStore((s) => s.playing);
  const restartTick = useStore((s) => s.restartTick);
  const [stats, setStats] = useState({ fps: 0, total: 0, time: 0, simMs: 0, simMode: 'worker' });
  const [orbit, setOrbit] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    let s: Stage;
    try {
      s = new Stage(host.current!);
    } catch (e) {
      setErr('WebGL unavailable');
      return;
    }
    stage.current = s;
    s.setGraph(useStore.getState().graph);
    s.playing = useStore.getState().playing;
    const t = setInterval(() => setStats({ fps: runtime.fps, total: runtime.total, time: runtime.time, simMs: runtime.simMs, simMode: runtime.simMode }), 300);
    return () => {
      clearInterval(t);
      s.dispose();
      stage.current = null;
    };
  }, []);

  useEffect(() => { stage.current?.setGraph(graph); }, [graph]);
  useEffect(() => { if (stage.current) stage.current.playing = playing; }, [playing]);
  useEffect(() => { stage.current?.restart(); }, [restartTick]);
  useEffect(() => { stage.current?.setAutoRotate(orbit); }, [orbit]);

  return (
    <div className="relative h-full w-full bg-black">
      <div ref={host} className="absolute inset-0" />
      {err && <div className="absolute inset-0 flex items-center justify-center text-[11px] tracking-widest text-neutral-500">{err}</div>}
      <div className="fx-stats">
        <span>{stats.fps.toFixed(0)} FPS</span>
        <span>{stats.total.toLocaleString('en-US')} PARTICLES</span>
        <span>T {stats.time.toFixed(2)}s</span>
        <span title={stats.simMode === 'worker' ? 'Particle simulation runs in a Web Worker' : 'Web Worker unavailable — simulating on the main thread'}>
          SIM {stats.simMs.toFixed(1)}ms {stats.simMode === 'worker' ? '· WORKER' : '· MAIN'}
        </span>
      </div>
      <div className="fx-vbtns">
        <button onClick={() => stage.current?.frameCamera()}>FRAME</button>
        <button className={orbit ? 'on' : ''} onClick={() => setOrbit(!orbit)}>ORBIT</button>
        <button
          onClick={() => {
            const url = stage.current?.capture();
            if (!url) return;
            const a = document.createElement('a');
            a.href = url;
            a.download = (graph.name || 'fx') + '.png';
            a.click();
          }}
        >PNG</button>
      </div>
    </div>
  );
}
