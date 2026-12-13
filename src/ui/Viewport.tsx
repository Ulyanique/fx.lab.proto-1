import { useEffect, useRef, useState } from 'react';
import { Stage, pickVideoMime, runtime, type Recording } from '../engine/stage';
import { useStore } from '../store';
import { RenderDialog } from './RenderDialog';

export function Viewport() {
  const host = useRef<HTMLDivElement>(null);
  const stage = useRef<Stage | null>(null);
  const graph = useStore((s) => s.graph);
  const playing = useStore((s) => s.playing);
  const restartTick = useStore((s) => s.restartTick);
  const [stats, setStats] = useState({ fps: 0, total: 0, time: 0, simMs: 0, simMode: 'worker', gpuTotal: 0, gpuExact: true, gpuSim: false });
  const [orbit, setOrbit] = useState(false);
  const [err, setErr] = useState('');
  const [rec, setRec] = useState<Recording | null>(null);
  const [renderOpen, setRenderOpen] = useState(false);
  const [recTime, setRecTime] = useState(0);
  const [canRecord] = useState(() => !!pickVideoMime());

  const save = (name: string, url: string) => {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
  };

  const toggleRecord = () => {
    const s = stage.current;
    if (!s) return;
    if (s.recording) { s.stopRecording(); return; }
    let r: Recording;
    try {
      useStore.getState().setPlaying(true);
      r = s.startRecording();
    } catch (e) {
      alert((e as Error).message);
      return;
    }
    setRec(r);
    const name = (useStore.getState().graph.name || 'fx').replace(/[\\/:*?"<>|]+/g, '_');
    r.done
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        save(name + (r.mime.includes('mp4') ? '.mp4' : '.webm'), url);
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      })
      .catch((e) => alert('Recording failed: ' + (e as Error).message))
      .finally(() => setRec(null));
  };

  useEffect(() => {
    if (!rec) return;
    const t = setInterval(() => setRecTime((performance.now() - rec.startedAt) / 1000), 100);
    return () => { clearInterval(t); setRecTime(0); };
  }, [rec]);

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
    const t = setInterval(() => setStats({ fps: runtime.fps, total: runtime.total, time: runtime.time, simMs: runtime.simMs, simMode: runtime.simMode, gpuTotal: runtime.gpuTotal, gpuExact: runtime.gpuExact, gpuSim: runtime.gpuSim }), 300);
    return () => {
      clearInterval(t);
      s.dispose();
      stage.current = null;
    };
  }, []);

  useEffect(() => { stage.current?.setGraph(graph); }, [graph]);
  useEffect(() => { if (stage.current) stage.current.playing = playing; }, [playing]);
  useEffect(() => { stage.current?.restart(); }, [restartTick]);
  const seekReq = useStore((s) => s.seekReq);
  useEffect(() => { if (seekReq) stage.current?.seek(seekReq.t); }, [seekReq]);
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
        {stats.gpuTotal > 0 && (
          <span title={'Particles simulated on the GPU (Emitter › Simulation = GPU)' + (stats.gpuExact ? '' : ' — estimated count')}>
            GPU {stats.gpuExact ? '' : '~'}{stats.gpuTotal.toLocaleString('en-US')}
          </span>
        )}
      </div>
      <div className="fx-vbtns">
        <button onClick={() => stage.current?.frameCamera()}>FRAME</button>
        <button className={orbit ? 'on' : ''} onClick={() => setOrbit(!orbit)}>ORBIT</button>
        <button title="Offline render: video or PNG sequence at any resolution, frame-exact" onClick={() => setRenderOpen(true)}>RENDER</button>
        {canRecord && (
          <button
            className={'fx-rec' + (rec ? ' on' : '')}
            title={rec ? 'Stop recording' : 'Record video (one full loop if Output › Loop is set, otherwise until stopped)'}
            onClick={toggleRecord}
          >
            {rec ? `■ ${recTime.toFixed(1)}s${rec.mode === 'loop' ? ' LOOP' : ''}` : '● REC'}
          </button>
        )}
        <button
          onClick={() => {
            const url = stage.current?.capture();
            if (url) save((graph.name || 'fx') + '.png', url);
          }}
        >PNG</button>
      </div>
      {renderOpen && stage.current && <RenderDialog stage={stage.current} onClose={() => setRenderOpen(false)} />}
    </div>
  );
}
