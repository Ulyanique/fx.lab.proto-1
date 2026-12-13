import { useRef, useState } from 'react';
import type { ParamDef, RampStop } from '../engine/types';
import { BUILTIN_MESHES, isBuiltinMesh } from '../engine/meshsdf';
import { MESH_ACCEPT } from './meshImport';

const decimals = (step: number) => Math.min(4, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));

export type KeyState = 'none' | 'anim' | 'key';

export function NumField({ def, value, onChange, onStart, linked, keyState, onKey }: {
  def: ParamDef; value: number; onChange: (v: number) => void; onStart: () => void; linked: boolean;
  /** keyframe diamond: none = static, anim = animated, key = a key sits at the current time */
  keyState?: KeyState; onKey?: (e: React.MouseEvent) => void;
}) {
  const [edit, setEdit] = useState(false);
  const st = useRef<{ x: number; v: number; moved: boolean } | null>(null);
  const step = def.step ?? 0.01;
  const dec = decimals(step);
  const clamp = (v: number) => {
    if (def.min !== undefined) v = Math.max(def.min, v);
    if (def.max !== undefined) v = Math.min(def.max, v);
    return Number(v.toFixed(dec));
  };
  const range = def.min !== undefined && def.max !== undefined ? def.max - def.min : 0;
  const pct = range > 0 && range <= 400 ? Math.max(0, Math.min(1, (value - def.min!) / range)) * 100 : 0;

  return (
    <div
      className={'fx-row fx-num' + (linked ? ' linked' : '')}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (linked || edit) return;
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        st.current = { x: e.clientX, v: value, moved: false };
      }}
      onPointerMove={(e) => {
        const s = st.current;
        if (!s) return;
        const dx = e.clientX - s.x;
        if (!s.moved && Math.abs(dx) < 3) return;
        if (!s.moved) { s.moved = true; onStart(); }
        let sens = Math.max(step, Math.abs(s.v) * 0.015, range / 1200);
        if (e.shiftKey) sens *= 0.1;
        onChange(clamp(s.v + dx * sens));
      }}
      onPointerUp={() => {
        const s = st.current;
        st.current = null;
        if (s && !s.moved) setEdit(true);
      }}
    >
      {!linked && <div className="fx-fill" style={{ width: pct + '%' }} />}
      {onKey && !linked && (
        <button
          className={'fx-key ' + (keyState ?? 'none')}
          title={keyState === 'key' ? 'Remove the key at the current time' : keyState === 'anim' ? 'Add a key at the current time (shown in the timeline)' : 'Animate: add a key at the current time'}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); onKey(e); }}
        />
      )}
      <span className="fx-lbl">{def.label}</span>
      {edit ? (
        <input
          className="fx-input"
          autoFocus
          defaultValue={value.toFixed(dec)}
          onFocus={(e) => e.currentTarget.select()}
          onPointerDown={(e) => e.stopPropagation()}
          onBlur={(e) => {
            const v = parseFloat(e.currentTarget.value.replace(',', '.'));
            if (Number.isFinite(v)) { onStart(); onChange(clamp(v)); }
            setEdit(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') { e.currentTarget.value = 'x'; setEdit(false); }
          }}
        />
      ) : (
        <span className={'fx-val' + (keyState && keyState !== 'none' && !linked ? ' anim' : '')}>{linked ? 'linked' : value.toFixed(dec)}</span>
      )}
    </div>
  );
}

export function SelectField({ def, value, onChange, onStart }: { def: ParamDef; value: string; onChange: (v: string) => void; onStart: () => void }) {
  return (
    <label className="fx-row" onPointerDown={(e) => e.stopPropagation()}>
      <span className="fx-lbl">{def.label}</span>
      <select className="fx-sel" value={value} onChange={(e) => { onStart(); onChange(e.target.value); }}>
        {def.options!.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    </label>
  );
}

export function BoolField({ def, value, onChange, onStart }: { def: ParamDef; value: boolean; onChange: (v: boolean) => void; onStart: () => void }) {
  return (
    <div className="fx-row fx-click" onPointerDown={(e) => { e.stopPropagation(); onStart(); onChange(!value); }}>
      <span className="fx-lbl">{def.label}</span>
      <span className={'fx-val' + (value ? ' on' : '')}>{value ? 'ON' : 'OFF'}</span>
    </div>
  );
}

export function ColorField({ def, value, onChange, onStart }: { def: ParamDef; value: string; onChange: (v: string) => void; onStart: () => void }) {
  return (
    <label className="fx-row fx-click" onPointerDown={(e) => e.stopPropagation()}>
      <span className="fx-lbl">{def.label}</span>
      <span className="fx-val"><i className="fx-swatch" style={{ background: value }} />{value}</span>
      <input type="color" className="fx-color" value={value} onFocus={onStart} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

const hex2 = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0');
function sample(stops: RampStop[], p: number): string {
  const s = [...stops].sort((a, b) => a.p - b.p);
  if (!s.length) return '#ffffff';
  if (p <= s[0].p) return s[0].c;
  for (let i = 0; i < s.length - 1; i++) {
    if (p <= s[i + 1].p) {
      const t = (p - s[i].p) / Math.max(1e-6, s[i + 1].p - s[i].p);
      const a = s[i].c, b = s[i + 1].c;
      const ch = (o: number) => parseInt(a.slice(o, o + 2), 16) * (1 - t) + parseInt(b.slice(o, o + 2), 16) * t;
      return '#' + hex2(ch(1)) + hex2(ch(3)) + hex2(ch(5));
    }
  }
  return s[s.length - 1].c;
}

export function RampField({ def, stops, onChange, onStart }: { def: ParamDef; stops: RampStop[]; onChange: (v: RampStop[]) => void; onStart: () => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const [sel, setSel] = useState(0);
  const cur = Math.min(sel, stops.length - 1);
  const sorted = [...stops].sort((a, b) => a.p - b.p);
  const grad = sorted.length ? `linear-gradient(90deg, ${sorted.map((s) => `${s.c} ${(s.p * 100).toFixed(1)}%`).join(',')})` : 'none';
  const pAt = (cx: number) => {
    const r = bar.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (cx - r.left) / r.width));
  };
  const drag = useRef<number | null>(null);

  return (
    <div className="fx-ramp" onPointerDown={(e) => e.stopPropagation()}>
      <div className="fx-lbl">{def.label}</div>
      <div
        ref={bar}
        className="fx-bar"
        style={{ background: grad }}
        onDoubleClick={(e) => {
          onStart();
          const p = pAt(e.clientX);
          onChange([...stops, { p: Number(p.toFixed(3)), c: sample(stops, p) }]);
          setSel(stops.length);
        }}
      >
        {stops.map((s, i) => (
          <div
            key={i}
            className={'fx-stop' + (i === cur ? ' sel' : '')}
            style={{ left: s.p * 100 + '%' }}
            onPointerDown={(e) => {
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              setSel(i);
              onStart();
              drag.current = i;
            }}
            onPointerMove={(e) => {
              if (drag.current !== i) return;
              const p = Number(pAt(e.clientX).toFixed(3));
              onChange(stops.map((q, j) => (j === i ? { ...q, p } : q)));
            }}
            onPointerUp={() => { drag.current = null; }}
          />
        ))}
      </div>
      {stops[cur] && (
        <div className="fx-ramp-ctl">
          <label className="fx-swatch-btn" style={{ background: stops[cur].c }}>
            <input type="color" value={stops[cur].c} onFocus={onStart} onChange={(e) => onChange(stops.map((q, j) => (j === cur ? { ...q, c: e.target.value } : q)))} />
          </label>
          <span className="fx-val">{stops[cur].c} · {stops[cur].p.toFixed(2)}</span>
          <button
            className="fx-mini"
            disabled={stops.length <= 2}
            onClick={() => { onStart(); onChange(stops.filter((_, j) => j !== cur)); setSel(0); }}
          >×</button>
        </div>
      )}
    </div>
  );
}

/** Collider mesh picker: built-ins + meshes imported into this effect, and an import button. */
export function MeshField({ def, value, meshes, onChange, onStart, onImport }: {
  def: ParamDef; value: string; meshes: { id: string; name: string }[];
  onChange: (v: string) => void; onStart: () => void; onImport: (f: File) => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  const known = isBuiltinMesh(value) || meshes.some((m) => m.id === value);
  return (
    <div className="fx-row" onPointerDown={(e) => e.stopPropagation()}>
      <span className="fx-lbl">{def.label}</span>
      <span className="fx-meshrow">
        <select className="fx-sel" value={value} onChange={(e) => { onStart(); onChange(e.target.value); }} title="Collision mesh">
          <optgroup label="Built-in">
            {Object.entries(BUILTIN_MESHES).map(([k, n]) => <option key={k} value={k}>{n}</option>)}
          </optgroup>
          {meshes.length > 0 && (
            <optgroup label="Imported">
              {meshes.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </optgroup>
          )}
          {!known && <option value={value}>(missing)</option>}
        </select>
        <button className="fx-meshbtn" title="Import a mesh (.obj, .stl, .glb, .gltf) — simplified to 20k triangles" onClick={() => file.current?.click()}>⤒</button>
        <input ref={file} type="file" accept={MESH_ACCEPT} hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onImport(f); }} />
      </span>
    </div>
  );
}
