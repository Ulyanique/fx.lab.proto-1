import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { INTERPS, MAX_KEY_TIME, copyKeys, moveKeys, pasteKeys, sampleCurve, type Interp, type Key, type KeyClip } from '../engine/anim';
import { DEFS } from '../engine/defs';
import { runtime } from '../engine/stage';
import type { GNode, ParamDef } from '../engine/types';
import { useStore } from '../store';
import { snapTime, toggleKey } from './AnimField';
import { onFrame } from './ticker';

interface Row { node: GNode; p: ParamDef; keys: Key[] }

const RULER = 18, PX = 12, PY = 12;
const LS_OPEN = 'fxlab.timeline';

const liveKeys = (id: string, key: string) => useStore.getState().graph.nodes.find((n) => n.id === id)?.anim?.[key];
const decimals = (step = 0.01) => Math.min(4, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));
const fmtT = (t: number) => t.toFixed(2);

// key clipboard: in memory, mirrored to localStorage so it works across tabs (like the node clipboard)
const LS_CLIP = 'fxlab.keyclip';
function readClip(): KeyClip | null {
  try {
    const c = JSON.parse(localStorage.getItem(LS_CLIP) || 'null');
    return c && Array.isArray(c.keys) && c.keys.length ? c : null;
  } catch { return null; }
}
function writeClip(c: KeyClip) {
  try { localStorage.setItem(LS_CLIP, JSON.stringify(c)); } catch { /* quota: ignore */ }
}

/** Value range shown for a curve: the keys' span plus padding (keys never overshoot with monotone tangents). */
function rangeOf(keys: Key[], p: ParamDef): [number, number] {
  let mn = Infinity, mx = -Infinity;
  for (const k of keys) { mn = Math.min(mn, k.v); mx = Math.max(mx, k.v); }
  const span = mx - mn;
  if (span < 1e-9) {
    const d = Math.max(Math.abs(mx) * 0.25, (p.step ?? 0.01) * 10, 0.1);
    return [mn - d, mx + d];
  }
  return [mn - span * 0.14, mx + span * 0.14];
}

/** Keyframe timeline: animated params, curve editor for the focused one, ruler scrubbing. */
export function Timeline() {
  const graph = useStore((s) => s.graph);
  const selected = useStore((s) => s.selected);
  const focus = useStore((s) => s.animFocus);
  const [open, setOpen] = useState(() => localStorage.getItem(LS_OPEN) !== '0');
  useEffect(() => { localStorage.setItem(LS_OPEN, open ? '1' : '0'); }, [open]);

  const rows = useMemo(() => {
    const sel = new Set(selected);
    const nodes = [...graph.nodes].sort((a, b) => Number(sel.has(b.id)) - Number(sel.has(a.id)));
    const r: Row[] = [];
    for (const n of nodes) {
      if (!n.anim) continue;
      for (const p of DEFS[n.type].params) { const k = n.anim[p.key]; if (k?.length) r.push({ node: n, p, keys: k }); }
    }
    return r;
  }, [graph.nodes, selected]);
  const active = rows.find((r) => focus && r.node.id === focus.id && r.p.key === focus.key) ?? rows[0];
  const activeId = active ? active.node.id + '|' + active.p.key : '';

  const out = graph.nodes.find((n) => n.type === 'output');
  const loop = Number(out?.params.loop ?? 0);
  const lastKey = rows.reduce((m, r) => Math.max(m, r.keys[r.keys.length - 1].t), 0);
  const dur = loop > 0 ? loop : Math.max(5, Math.ceil(lastKey + 1));

  // selected key indices on the active curve (sorted)
  const [selRaw, setSelRaw] = useState<number[]>([]);
  useEffect(() => setSelRaw([]), [activeId]);
  const nKeys = active?.keys.length ?? 0;
  const sel = selRaw.filter((i) => i < nKeys); // undo may have removed keys
  const selSet = new Set(sel);
  const setSel = (list: number[]) => setSelRaw([...new Set(list)].sort((a, b) => a - b));
  const selKey = active && sel.length === 1 ? active.keys[sel[0]] : undefined;
  const selInterp = active && sel.length ? (() => {
    const set = new Set(sel.map((i) => active.keys[i].i ?? 'smooth'));
    return set.size === 1 ? [...set][0] : '';
  })() : '';

  // ----- geometry -----
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 400, h: 130 });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [open]);
  const { w, h } = size;
  const drag = useRef<{ i: number; x0: number; y0: number; moved: boolean; range: [number, number]; orig: Key[]; sel: Set<number> } | null>(null);
  const [box2, setBox2] = useState<{ x0: number; y0: number; x1: number; y1: number; base: number[] } | null>(null);
  const range = drag.current?.range ?? (active ? rangeOf(active.keys, active.p) : [0, 1] as [number, number]);
  const X = (t: number) => PX + (t / dur) * (w - 2 * PX);
  const T = (x: number) => ((x - PX) / Math.max(1, w - 2 * PX)) * dur;
  const Y = (v: number) => RULER + PY + (1 - (v - range[0]) / (range[1] - range[0])) * (h - RULER - 2 * PY);
  const V = (y: number) => range[0] + (1 - (y - RULER - PY) / Math.max(1, h - RULER - 2 * PY)) * (range[1] - range[0]);

  // ----- playhead (DOM-updated every frame, no React renders) -----
  const head = useRef<SVGLineElement>(null);
  const clock = useRef<HTMLSpanElement>(null);
  const geo = useRef({ X });
  geo.current.X = X;
  useEffect(() => onFrame(() => {
    const t = runtime.time;
    if (clock.current) clock.current.textContent = fmtT(t) + ' s';
    if (head.current) { const x = String(geo.current.X(t)); head.current.setAttribute('x1', x); head.current.setAttribute('x2', x); }
  }), []);

  const { setAnim, snapshot, seek, setAnimFocus } = useStore.getState();

  // rAF-throttled scrubbing (the sim client also coalesces seeks)
  const seekRaf = useRef(0), seekT = useRef(0);
  const scrub = (t: number) => {
    seekT.current = Math.max(0, Math.min(dur - 1e-3, t));
    if (!seekRaf.current) seekRaf.current = requestAnimationFrame(() => { seekRaf.current = 0; seek(seekT.current); });
  };

  const clampV = (p: ParamDef, v: number) => {
    if (p.min !== undefined) v = Math.max(p.min, v);
    if (p.max !== undefined) v = Math.min(p.max, v);
    return Number(v.toFixed(decimals(p.step)));
  };
  const editKey = (i: number, patch: Partial<Key>) => {
    if (!active) return;
    const keys = liveKeys(active.node.id, active.p.key);
    if (!keys || !keys[i]) return;
    setAnim(active.node.id, active.p.key, keys.map((k, j) => (j === i ? { ...k, ...patch } : k)));
  };
  const allKeyTimes = () => [...new Set(rows.flatMap((r) => r.keys.map((k) => k.t)))].sort((a, b) => a - b);
  const jump = (dir: 1 | -1) => {
    const t = runtime.time, ts = allKeyTimes();
    const next = dir > 0 ? ts.find((k) => k > t + 1e-3) : [...ts].reverse().find((k) => k < t - 1e-3);
    if (next !== undefined) seek(next);
  };
  const toggleActive = () => { if (active) toggleKey(active.node.id, active.p.key, runtime.time); };

  const deleteSelected = () => {
    if (!active || !sel.length) return;
    snapshot();
    const keys = liveKeys(active.node.id, active.p.key) ?? [];
    setAnim(active.node.id, active.p.key, keys.filter((_, j) => !selSet.has(j)));
    setSel([]);
  };
  /** Copy the selected keys (or the whole curve when none are selected). */
  const copySelected = () => {
    if (!active) return false;
    const clip = copyKeys(active.keys, sel.length ? selSet : new Set(active.keys.map((_, i) => i)));
    if (clip) writeClip(clip);
    return !!clip;
  };
  /** Paste the key clipboard onto the active curve, first key at the playhead. */
  const paste = () => {
    const clip = readClip();
    if (!active || !clip) return;
    snapshot();
    const r = pasteKeys(liveKeys(active.node.id, active.p.key), clip, snapTime(runtime.time), (v) => clampV(active.p, v));
    setAnim(active.node.id, active.p.key, r.keys);
    setSel(r.pasted);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if ((e.key === 'Delete' || e.key === 'Backspace') && sel.length) { e.preventDefault(); deleteSelected(); }
    else if (mod && k === 'c') { e.preventDefault(); copySelected(); }
    else if (mod && k === 'x') { e.preventDefault(); if (copySelected()) deleteSelected(); }
    else if (mod && k === 'v') { e.preventDefault(); paste(); }
    else if (mod && k === 'a') { e.preventDefault(); if (active) setSel(active.keys.map((_, i) => i)); }
    else if (e.key === 'Escape') setSel([]);
    else if (!mod && k === 'k') { e.preventDefault(); toggleActive(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); jump(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); jump(1); }
    else if (e.key === 'Home') { e.preventDefault(); seek(0); }
  };

  const local = (e: React.PointerEvent | React.MouseEvent) => {
    const r = box.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const scrubbing = useRef(false);
  const onDown = (e: React.PointerEvent) => {
    box.current?.focus();
    const { x, y } = local(e);
    if (y < RULER) {
      scrubbing.current = true;
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
      scrub(T(x));
      return;
    }
    // empty curve area: box-select (Shift adds to the selection); a plain click clears it
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    setBox2({ x0: x, y0: y, x1: x, y1: y, base: e.shiftKey ? sel : [] });
  };
  const onKeyPointerDown = (e: React.PointerEvent, i: number) => {
    e.stopPropagation();
    box.current?.focus();
    let next = sel;
    if (e.shiftKey) next = selSet.has(i) ? sel.filter((j) => j !== i) : [...sel, i];
    else if (!selSet.has(i)) next = [i];
    setSel(next);
    if (!next.includes(i) || !active) return; // shift-click deselected it: nothing to drag
    const { x, y } = local(e);
    drag.current = { i, x0: x, y0: y, moved: false, range: rangeOf(active.keys, active.p), orig: active.keys, sel: new Set(next) };
    box.current!.setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    const { x, y } = local(e);
    if (scrubbing.current) { scrub(T(x)); return; }
    if (box2) {
      const b = { ...box2, x1: x, y1: y };
      setBox2(b);
      if (active) {
        const xa = Math.min(b.x0, x), xb = Math.max(b.x0, x), ya = Math.min(b.y0, y), yb = Math.max(b.y0, y);
        const hit = active.keys.map((k, i) => (X(k.t) >= xa && X(k.t) <= xb && Y(k.v) >= ya && Y(k.v) <= yb ? i : -1)).filter((i) => i >= 0);
        setSel([...b.base, ...hit]);
      }
      return;
    }
    const d = drag.current;
    if (!d || !active) return;
    if (!d.moved && Math.hypot(x - d.x0, y - d.y0) < 3) return;
    if (!d.moved) { d.moved = true; snapshot(); }
    // the grabbed key snaps (10 ms grid, ⌥ off); the others follow by the same offset. ⇧ = value only
    const g = d.orig[d.i];
    const tg = e.altKey ? g.t + T(x) - T(d.x0) : snapTime(g.t + T(x) - T(d.x0));
    const dt = e.shiftKey ? 0 : tg - g.t;
    const dv = V(y) - V(d.y0);
    setAnim(active.node.id, active.p.key, moveKeys(d.orig, d.sel, dt, dv, (v) => clampV(active.p, v)));
  };
  const onUp = () => {
    scrubbing.current = false;
    if (box2) {
      if (Math.hypot(box2.x1 - box2.x0, box2.y1 - box2.y0) < 3 && !box2.base.length) setSel([]);
      setBox2(null);
    }
    if (drag.current) { drag.current = null; setSize((s) => ({ ...s })); } // re-fit the value range
  };
  const onDouble = (e: React.MouseEvent) => {
    if (!active) return;
    const { x, y } = local(e);
    if (y < RULER) return;
    snapshot();
    const keys = liveKeys(active.node.id, active.p.key) ?? [];
    const t = Math.max(0, Math.min(MAX_KEY_TIME, e.altKey ? T(x) : snapTime(T(x))));
    const v = clampV(active.p, V(y));
    const list = [...keys.filter((k) => Math.abs(k.t - t) > 1e-3), { t, v }].sort((a, b) => a.t - b.t);
    setAnim(active.node.id, active.p.key, list);
    setSel([list.findIndex((k) => k.t === t)]);
  };

  // ----- drawing -----
  const curve = useMemo(() => {
    if (!active) return '';
    const n = Math.max(32, Math.round(w / 2));
    let d = '';
    for (let k = 0; k <= n; k++) {
      const t = (k / n) * dur;
      d += (k ? 'L' : 'M') + X(t).toFixed(1) + ' ' + Y(sampleCurve(active.keys, t)).toFixed(1);
    }
    return d;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, w, h, dur, range[0], range[1]]);
  const step = dur <= 2 ? 0.25 : dur <= 6 ? 0.5 : dur <= 20 ? 1 : 5;
  const ticks: number[] = [];
  for (let t = 0; t <= dur + 1e-6; t += step) ticks.push(t);
  const dec = active ? decimals(active.p.step) : 2;

  return (
    <div className={'fx-timeline' + (open ? '' : ' closed')}>
      <div className="fx-tl-head">
        <button className="fx-tl-toggle" onClick={() => setOpen(!open)} title="Show / hide the timeline">{open ? '▾' : '▸'} TIMELINE</button>
        <span ref={clock} className="fx-tl-clock">0.00 s</span>
        <button title="Go to start (Home)" onClick={() => seek(0)}>|◀</button>
        <button title="Previous key (←)" onClick={() => jump(-1)}>◀◆</button>
        <button title="Add / remove a key on the focused curve at the playhead (K)" disabled={!active} onClick={toggleActive}>◆</button>
        <button title="Next key (→)" onClick={() => jump(1)}>◆▶</button>
        {active && <span className="fx-tl-name">{DEFS[active.node.type].title} · {active.p.label}</span>}
        {active && sel.length > 0 && (
          <span className="fx-tl-key">
            {selKey ? (<>
              <label>T<input key={'t' + sel[0] + selKey.t} defaultValue={fmtT(selKey.t)} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                onBlur={(e) => {
                  const t = parseFloat(e.currentTarget.value.replace(',', '.'));
                  const i = sel[0], keys = liveKeys(active.node.id, active.p.key) ?? [];
                  const lo = i > 0 ? keys[i - 1].t + 0.01 : 0, hi = i < keys.length - 1 ? keys[i + 1].t - 0.01 : MAX_KEY_TIME;
                  if (Number.isFinite(t) && Math.abs(t - keys[i].t) > 1e-6) { snapshot(); editKey(i, { t: Math.max(lo, Math.min(hi, t)) }); }
                }} /></label>
              <label>V<input key={'v' + sel[0] + selKey.v} defaultValue={selKey.v.toFixed(dec)} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                onBlur={(e) => {
                  const v = parseFloat(e.currentTarget.value.replace(',', '.'));
                  if (Number.isFinite(v) && clampV(active.p, v) !== selKey.v) { snapshot(); editKey(sel[0], { v: clampV(active.p, v) }); }
                }} /></label>
            </>) : <span className="fx-tl-count">{sel.length} keys</span>}
            <select title="Interpolation from the selected key(s) to the next key" value={selInterp} onChange={(e) => {
              const i = e.target.value as Interp;
              const keys = liveKeys(active.node.id, active.p.key);
              if (!keys) return;
              snapshot();
              setAnim(active.node.id, active.p.key, keys.map((k, j) => {
                if (!selSet.has(j)) return k;
                const { i: _old, ...rest } = k;
                return i === 'smooth' ? rest : { ...rest, i };
              }));
            }}>
              {selInterp === '' && <option value="">mixed</option>}
              {INTERPS.map((i) => <option key={i} value={i}>{i}</option>)}
            </select>
          </span>
        )}
        <span className="flex-1" />
        {open && !sel.length && <span className="fx-tl-hint" title={'Double-click: add a key · drag keys: move them (⇧ value only, ⌥ no snapping)\nClick / ⇧-click / drag a box: select keys · Ctrl/⌘+A: all · Esc: none · ⌫: delete\nCtrl/⌘+C / X / V: copy / cut / paste keys at the playhead (onto any curve, any tab)\nK: key at playhead · ←/→: jump between keys · drag the ruler: scrub'}>dbl-click add · drag · ⌘C/⌘V · K</span>}
      </div>
      {open && (
        <div className="fx-tl-body">
          <div className="fx-tl-rows">
            {rows.length === 0 && <div className="fx-tl-empty">No animated params yet. Hover a number on a node and click ◆ to key it at the playhead.</div>}
            {rows.map((r) => {
              const id = r.node.id + '|' + r.p.key;
              return (
                <div key={id} className={'fx-tl-row' + (id === activeId ? ' on' : '') + (selected.includes(r.node.id) ? ' sel' : '')}
                  title={`${r.node.id}.${r.p.key} · ${r.keys.length} keys`}
                  onClick={() => setAnimFocus({ id: r.node.id, key: r.p.key })}>
                  <span className="fx-tl-row-name">{DEFS[r.node.type].title} · {r.p.label}</span>
                  <span className="fx-tl-row-n">{r.keys.length}</span>
                  <button title="Remove the animation (keeps the static value)" onClick={(e) => { e.stopPropagation(); snapshot(); setAnim(r.node.id, r.p.key, null); }}>✕</button>
                </div>
              );
            })}
          </div>
          <div ref={box} className="fx-tl-curve" tabIndex={0} onKeyDown={onKeyDown}
            onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onDoubleClick={onDouble}>
            <svg width={w} height={h}>
              <rect x={0} y={0} width={w} height={RULER} className="fx-tl-ruler" />
              {ticks.map((t) => (
                <g key={t}>
                  <line x1={X(t)} x2={X(t)} y1={RULER - 5} y2={h} className="fx-tl-grid" />
                  <text x={X(t) + 3} y={11} className="fx-tl-tick">{t % 1 === 0 ? t + 's' : t.toFixed(2).replace(/0$/, '')}</text>
                </g>
              ))}
              {active && (
                <>
                  <line x1={PX} x2={w - PX} y1={Y(range[0] + (range[1] - range[0]) / 2)} y2={Y(range[0] + (range[1] - range[0]) / 2)} className="fx-tl-mid" />
                  <text x={4} y={RULER + PY + 3} className="fx-tl-range">{(range[1]).toFixed(dec)}</text>
                  <text x={4} y={h - PY + 3} className="fx-tl-range">{(range[0]).toFixed(dec)}</text>
                  <path d={curve} className="fx-tl-path" />
                  {active.keys.map((k, i) => (
                    <rect key={i} x={X(k.t) - 4} y={Y(k.v) - 4} width={8} height={8}
                      transform={`rotate(45 ${X(k.t)} ${Y(k.v)})`}
                      className={'fx-tl-keypt' + (selSet.has(i) ? ' on' : '')}
                      onPointerDown={(e) => onKeyPointerDown(e, i)} />
                  ))}
                </>
              )}
              {rows.filter((r) => r !== active).flatMap((r) => r.keys.map((k, i) => (
                <rect key={r.node.id + r.p.key + i} x={X(k.t) - 2} y={RULER - 6} width={4} height={4} className="fx-tl-ghost" transform={`rotate(45 ${X(k.t)} ${RULER - 4})`} />
              )))}
              {box2 && (
                <rect className="fx-tl-box" x={Math.min(box2.x0, box2.x1)} y={Math.min(box2.y0, box2.y1)}
                  width={Math.abs(box2.x1 - box2.x0)} height={Math.abs(box2.y1 - box2.y0)} />
              )}
              <line ref={head} x1={PX} x2={PX} y1={0} y2={h} className="fx-tl-head-line" />
            </svg>
          </div>
        </div>
      )}
    </div>
  );
}
