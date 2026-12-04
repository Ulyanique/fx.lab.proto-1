import { useEffect, useRef, useState } from 'react';
import { assertGraphLike, defaultParams } from './engine/defs';
import { PRESETS, clone } from './engine/presets';
import type { Graph } from './engine/types';
import { hasHistory, useStore } from './store';
import { exportPlayerHtml } from './utils/htmlExport';
import { NodeEditor } from './ui/NodeEditor';
import { Timeline } from './ui/Timeline';
import { Viewport } from './ui/Viewport';

function download(name: string, data: string | Blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(typeof data === 'string' ? new Blob([data], { type: 'application/json' }) : data);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Parse user-supplied text into a graph, with a readable error. */
function parseGraph(text: string): Graph {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error('Invalid JSON'); }
  assertGraphLike(raw);
  return raw as Graph;
}

function JsonModal({ onClose }: { onClose: () => void }) {
  const graph = useStore((s) => s.graph);
  const [text, setText] = useState(() => JSON.stringify(graph, null, 1));
  const [err, setErr] = useState('');
  return (
    <div className="fx-modal" onPointerDown={onClose}>
      <div className="fx-modal-box" onPointerDown={(e) => e.stopPropagation()}>
        <div className="fx-modal-head">
          <span>EFFECT JSON</span>
          <span className="fx-err">{err}</span>
          <button onClick={() => navigator.clipboard?.writeText(text)}>COPY</button>
          <button
            onClick={() => {
              try {
                useStore.getState().loadGraph(parseGraph(text));
                onClose();
              } catch (e) {
                setErr((e as Error).message);
              }
            }}
          >APPLY</button>
          <button onClick={onClose}>✕</button>
        </div>
        <textarea value={text} spellCheck={false} onChange={(e) => { setText(e.target.value); setErr(''); }} />
      </div>
    </div>
  );
}

export default function App() {
  const graph = useStore((s) => s.graph);
  const playing = useStore((s) => s.playing);
  const library = useStore((s) => s.library);
  const [json, setJson] = useState(false);
  const [split, setSplit] = useState(46);
  const file = useRef<HTMLInputElement>(null);
  const main = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); useStore.getState().saveToLibrary(); return; }
      if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(t.tagName)) return;
      if (e.code === 'Space') { e.preventDefault(); const s = useStore.getState(); s.setPlaying(!s.playing); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const load = (g: Graph) => useStore.getState().loadGraph(clone(g));

  const startSplit = (e: React.PointerEvent) => {
    e.preventDefault();
    const mv = (ev: PointerEvent) => {
      const r = main.current!.getBoundingClientRect();
      setSplit(Math.max(18, Math.min(80, ((ev.clientX - r.left) / r.width) * 100)));
    };
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
  };

  const saved = Object.keys(library);
  const libKey = graph.name.trim() || 'Untitled';
  const canUndo = useStore((s) => hasHistory(s.past, s.graph));
  const canRedo = useStore((s) => hasHistory(s.future, s.graph));

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#070707] text-[#bdbdbd]">
      <header className="fx-top">
        <span className="fx-logo">FXLAB</span>
        <input
          className="fx-name" value={graph.name} spellCheck={false}
          onFocus={() => useStore.getState().snapshot()}
          onChange={(e) => useStore.getState().rename(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur(); }}
        />
        <select
          className="fx-presets"
          value=""
          onChange={(e) => {
            const v = e.target.value;
            if (PRESETS[v]) load(PRESETS[v]);
            else if (library[v]) load(library[v]);
          }}
        >
          <option value="">PRESETS</option>
          <optgroup label="Built-in">
            {Object.keys(PRESETS).map((k) => <option key={k} value={k}>{k}</option>)}
          </optgroup>
          {saved.length > 0 && (
            <optgroup label="Saved">
              {saved.map((k) => <option key={k} value={k}>{k}</option>)}
            </optgroup>
          )}
        </select>
        <button onClick={() => load({ version: 1, name: 'Untitled', links: [], nodes: [{ id: 'out', type: 'output', x: 0, y: 0, params: defaultParams('output') }] })}>NEW</button>
        <button title="Save to library (Ctrl/⌘+S)" onClick={() => useStore.getState().saveToLibrary()}>SAVE</button>
        {library[libKey] && (
          <button onClick={() => { if (confirm(`Delete "${libKey}" from library?`)) useStore.getState().deleteFromLibrary(libKey); }}>DEL</button>
        )}
        <button onClick={() => download((graph.name || 'effect') + '.fx.json', JSON.stringify(graph, null, 1))}>EXPORT</button>
        <button
          title="Standalone HTML page: player + this effect in one file, opens from disk (see README › Player)"
          onClick={async () => {
            try { download((graph.name || 'effect') + '.html', await exportPlayerHtml(graph)); }
            catch (err) { alert('HTML export failed: ' + (err as Error).message); }
          }}
        >HTML</button>
        <button onClick={() => file.current?.click()}>IMPORT</button>
        <button onClick={() => setJson(true)}>JSON</button>
        <input
          ref={file} type="file" accept=".json,application/json" hidden
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            try { useStore.getState().loadGraph(parseGraph(await f.text())); } catch (err) { alert('Invalid effect file: ' + (err as Error).message); }
          }}
        />
        <span className="flex-1" />
        <button title="Undo (Ctrl/⌘+Z)" disabled={!canUndo} onClick={() => useStore.getState().undo()}>UNDO</button>
        <button title="Redo (Ctrl/⌘+Shift+Z)" disabled={!canRedo} onClick={() => useStore.getState().redo()}>REDO</button>
        <button onClick={() => useStore.getState().setPlaying(!playing)}>{playing ? 'PAUSE' : 'PLAY'}</button>
        <button onClick={() => useStore.getState().restart()}>RESTART</button>
      </header>
      <div ref={main} className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="fx-vp flex h-[55%] w-full flex-col md:h-full md:w-[var(--vw)]" style={{ ['--vw' as string]: split + '%' }}>
          <div className="relative min-h-0 flex-1"><Viewport /></div>
          <Timeline />
        </div>
        <div className="fx-split hidden md:block" onPointerDown={startSplit} />
        <div className="relative flex min-h-0 min-w-0 flex-1">
          <NodeEditor />
        </div>
      </div>
      {json && <JsonModal onClose={() => setJson(false)} />}
    </div>
  );
}
