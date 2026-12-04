import { useEffect, useRef, useState } from 'react';
import { supportedFormats, type OfflineFormat, type Stage } from '../engine/stage';
import { useStore } from '../store';

const RESOLUTIONS: { id: string; label: string; w: number; h: number }[] = [
  { id: 'view', label: 'Viewport', w: 0, h: 0 },
  { id: '720', label: '1280 × 720', w: 1280, h: 720 },
  { id: '1080', label: '1920 × 1080', w: 1920, h: 1080 },
  { id: '1440', label: '2560 × 1440', w: 2560, h: 1440 },
  { id: '2160', label: '3840 × 2160 (4K)', w: 3840, h: 2160 },
  { id: 'sq', label: '1080 × 1080', w: 1080, h: 1080 },
  { id: 'vert', label: '1080 × 1920 (vertical)', w: 1080, h: 1920 },
];
const FORMAT_LABEL: Record<OfflineFormat, string> = { webm: 'WebM video', mp4: 'MP4 video', png: 'PNG sequence (.zip)' };

function download(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function RenderDialog({ stage, onClose }: { stage: Stage; onClose: () => void }) {
  const graph = useStore((s) => s.graph);
  const loop = Number(graph.nodes.find((n) => n.type === 'output')?.params.loop) || 0;
  const [format, setFormat] = useState<OfflineFormat>('webm');
  const [res, setRes] = useState('1080');
  const [fps, setFps] = useState(60);
  const [duration, setDuration] = useState(loop > 0 ? loop : 5);
  const [quality, setQuality] = useState<'medium' | 'high' | 'very-high'>('high');
  const [support, setSupport] = useState<Record<OfflineFormat, string | null> | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [err, setErr] = useState('');
  const abort = useRef<AbortController | null>(null);

  const canvas = stage.renderer.domElement;
  const r = RESOLUTIONS.find((x) => x.id === res)!;
  const w = r.w || canvas.width, h = r.h || canvas.height;
  const frames = Math.max(1, Math.round(duration * fps));

  useEffect(() => {
    let live = true;
    setSupport(null);
    supportedFormats(w, h).then((s) => {
      if (!live) return;
      setSupport(s);
      if (!s[format]) setFormat(s.webm ? 'webm' : s.mp4 ? 'mp4' : 'png');
    });
    return () => { live = false; };
  }, [w, h]);

  const start = async () => {
    setErr('');
    const ac = new AbortController();
    abort.current = ac;
    setProgress({ done: 0, total: frames });
    try {
      const out = await stage.renderOffline({
        width: w, height: h, fps, duration, format, quality, signal: ac.signal,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      const name = (graph.name || 'fx').replace(/[\\/:*?"<>|]+/g, '_');
      download(`${name}_${w}x${h}_${fps}fps.${out.ext}`, out.blob);
      onClose();
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setErr((e as Error).message);
    } finally {
      abort.current = null;
      setProgress(null);
    }
  };

  const busy = !!progress;
  return (
    <div className="fx-modal" onPointerDown={() => { if (!busy) onClose(); }}>
      <div className="fx-modal-box fx-render" onPointerDown={(e) => e.stopPropagation()}>
        <div className="fx-modal-head">
          <span>RENDER</span>
          <span className="fx-err">{err}</span>
          {!busy && <button onClick={onClose}>✕</button>}
        </div>
        <div className="fx-form">
          <label>Format
            <select value={format} disabled={busy} onChange={(e) => setFormat(e.target.value as OfflineFormat)}>
              {(['webm', 'mp4', 'png'] as OfflineFormat[]).map((f) => (
                <option key={f} value={f} disabled={!!support && !support[f]}>
                  {FORMAT_LABEL[f]}{support && support[f] && f !== 'png' ? ` · ${support[f]!.toUpperCase()}` : ''}{support && !support[f] ? ' — not supported' : ''}
                </option>
              ))}
            </select>
          </label>
          <label>Resolution
            <select value={res} disabled={busy} onChange={(e) => setRes(e.target.value)}>
              {RESOLUTIONS.map((x) => <option key={x.id} value={x.id}>{x.id === 'view' ? `Viewport (${canvas.width} × ${canvas.height})` : x.label}</option>)}
            </select>
          </label>
          <label>Frame rate
            <select value={fps} disabled={busy} onChange={(e) => setFps(Number(e.target.value))}>
              {[24, 25, 30, 50, 60].map((f) => <option key={f} value={f}>{f} fps</option>)}
            </select>
          </label>
          <label>Duration, s
            <input type="number" min={0.1} max={120} step={0.1} value={duration} disabled={busy}
              onChange={(e) => setDuration(Math.max(0.1, Math.min(120, Number(e.target.value) || 0.1)))} />
          </label>
          {format !== 'png' && (
            <label>Quality
              <select value={quality} disabled={busy} onChange={(e) => setQuality(e.target.value as typeof quality)}>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="very-high">Very high</option>
              </select>
            </label>
          )}
          <div className="fx-note">
            {frames} frames · fixed step 1/{fps} s{loop > 0 ? ` · loop ${loop}s` : ''}. The effect restarts from t = 0, and the live viewport
            pauses while rendering. Output is the same however fast your machine is.
          </div>
          {busy ? (
            <div className="fx-progress">
              <div className="fx-progress-bar"><i style={{ width: `${(progress.done / progress.total) * 100}%` }} /></div>
              <span>{progress.done} / {progress.total}</span>
              <button onClick={() => abort.current?.abort()}>CANCEL</button>
            </div>
          ) : (
            <button className="fx-primary" disabled={!support} onClick={start}>{support ? 'RENDER' : 'CHECKING CODECS…'}</button>
          )}
        </div>
      </div>
    </div>
  );
}
