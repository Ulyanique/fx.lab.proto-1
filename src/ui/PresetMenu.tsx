import { useEffect, useRef, useState } from 'react';
import type { Graph } from '../engine/types';
import { requestThumbs, useThumb } from './thumbs';

function Card({ name, g, onPick }: { name: string; g: Graph; onPick: () => void }) {
  const src = useThumb(g);
  return (
    <button className="fx-pm-card" title={name} onClick={onPick}>
      <span className="fx-pm-img">{src ? <img src={src} alt="" draggable={false} /> : <i />}</span>
      <span className="fx-pm-name">{name}</span>
    </button>
  );
}

/** PRESETS dropdown: built-in examples and the saved library as thumbnail cards. */
export function PresetMenu({ presets, library, onPick }: {
  presets: Record<string, Graph>;
  library: Record<string, Graph>;
  onPick: (g: Graph) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const saved = Object.keys(library);

  useEffect(() => {
    if (!open) return;
    requestThumbs([...Object.values(presets), ...Object.values(library)]);
    const down = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('pointerdown', down, true); window.removeEventListener('keydown', key); };
  }, [open, presets, library]);

  const pick = (g: Graph) => { setOpen(false); onPick(g); };

  return (
    <div className="fx-pm" ref={root}>
      <button className={open ? 'on' : ''} aria-expanded={open} onClick={() => setOpen((v) => !v)}>PRESETS ▾</button>
      {open && (
        <div className="fx-pm-panel" role="menu">
          <div className="fx-pm-sec">Built-in</div>
          <div className="fx-pm-grid">
            {Object.entries(presets).map(([k, g]) => <Card key={k} name={k} g={g} onPick={() => pick(g)} />)}
          </div>
          <div className="fx-pm-sec">Saved</div>
          {saved.length ? (
            <div className="fx-pm-grid">
              {saved.map((k) => <Card key={k} name={k} g={library[k]} onPick={() => pick(library[k])} />)}
            </div>
          ) : (
            <div className="fx-pm-empty">Nothing yet — SAVE or Ctrl/⌘+S stores the current effect here.</div>
          )}
        </div>
      )}
    </div>
  );
}
