import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DEFS, DEF_LIST } from '../engine/defs';
import { runtime } from '../engine/stage';
import { probeGpuSim } from '../engine/gpuemit';
import type { GNode, PortType, RampStop } from '../engine/types';
import { useStore } from '../store';
import { useShallow } from 'zustand/react/shallow';
import { BoolField, ColorField, MeshField, NumField, RampField, SelectField } from './controls';
import { importMeshFile } from './meshImport';
import { AnimNum } from './AnimField';
import { CAT_COLOR, HEAD, TYPE_COLOR, W, graphBounds, layoutNode, nodesInFrames, type Layout } from './layout';
import { FrameView } from './Frames';
import { Minimap } from './Minimap';
import { onFrame } from './ticker';
import { MAX_LIGHTS, inactiveLights } from '../engine/simcore';

interface Conn { id: string; port: string; dir: 'in' | 'out'; type: PortType; x: number; y: number }

const SPARK_N = 160;

/** Live sparkline of a Value node. All sparks share one rAF loop; the history is a ring buffer. */
function Spark({ id }: { id: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [val, setVal] = useState(0);
  useEffect(() => {
    const hist = new Float32Array(SPARK_N);
    let len = 0, head = 0, n = 0;
    return onFrame(() => {
      const v = runtime.values.get(id) ?? 0;
      hist[head] = v;
      head = (head + 1) % SPARK_N;
      len = Math.min(SPARK_N, len + 1);
      if (++n % 8 === 0) setVal(v);
      const c = ref.current;
      if (!c) return;
      let mn = Infinity, mx = -Infinity;
      for (let i = 0; i < len; i++) { const h = hist[i]; if (h < mn) mn = h; if (h > mx) mx = h; }
      if (mx - mn < 1e-6) { mn -= 1; mx += 1; }
      const ctx = c.getContext('2d')!;
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.strokeStyle = '#6e9bff';
      ctx.lineWidth = 1;
      ctx.beginPath();
      const start = (head - len + SPARK_N) % SPARK_N;
      for (let k = 0; k < len; k++) {
        const h = hist[(start + k) % SPARK_N];
        const x = (k / (SPARK_N - 1)) * c.width, y = c.height - 3 - ((h - mn) / (mx - mn)) * (c.height - 6);
        if (k) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      }
      ctx.stroke();
    });
  }, [id]);
  return (
    <div className="fx-spark">
      <canvas ref={ref} width={120} height={26} />
      <span className="fx-val">{val.toFixed(2)}</span>
    </div>
  );
}

function Count({ id }: { id: string }) {
  const [n, setN] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setN(runtime.counts.get(id) ?? 0), 250);
    return () => clearInterval(t);
  }, [id]);
  return <span className="fx-sub">{n}</span>;
}

function subtitle(n: GNode): string {
  if (n.type === 'emitter') {
    const shape = String(n.params.shape ?? 'Sphere');
    if (n.params.sim !== 'GPU') return shape;
    return shape + (probeGpuSim() ? ' · GPU' : ' · GPU→CPU');
  }
  if (n.type === 'math') return String(n.params.op);
  return '';
}

function Sock({ nodeId, port, dir, type, x, y, onDown, linked }: {
  nodeId: string; port: string; dir: 'in' | 'out'; type: PortType; x: number; y: number;
  onDown: (e: React.PointerEvent, id: string, port: string, dir: 'in' | 'out', type: PortType) => void; linked: boolean;
}) {
  return (
    <div
      className="fx-sock"
      data-sock={`${nodeId}|${port}|${dir}|${type}`}
      style={{ left: x - 7, top: y - 7 }}
      onPointerDown={(e) => onDown(e, nodeId, port, dir, type)}
    >
      <i style={{ background: linked ? TYPE_COLOR[type] : '#0a0a0a', borderColor: TYPE_COLOR[type] }} />
    </div>
  );
}

const NodeView = memo(function NodeView({ node, lay, selected, linkedPorts, outLinked, warn, onHeadDown, onSockDown }: {
  node: GNode; lay: Layout; selected: boolean; linkedPorts: Set<string>; outLinked: boolean; warn?: string;
  onHeadDown: (e: React.PointerEvent, id: string) => void;
  onSockDown: (e: React.PointerEvent, id: string, port: string, dir: 'in' | 'out', type: PortType) => void;
}) {
  const def = DEFS[node.type];
  const { setParam, snapshot, toggleCollapse } = useStore.getState();
  const sub = subtitle(node);
  const meshList = useStore(useShallow((s) => (node.type === 'collider' ? Object.entries(s.graph.meshes ?? {}).map(([id, m]) => id + '\u0000' + m.name) : [])))
    .map((x) => { const [id, name] = x.split('\u0000'); return { id, name }; });
  return (
    <div className={'fx-node' + (selected ? ' sel' : '')} style={{ left: node.x, top: node.y, width: W, height: lay.h }}>
      <div className="fx-head" onPointerDown={(e) => onHeadDown(e, node.id)} onDoubleClick={() => toggleCollapse(node.id)}>
        <i className="fx-cat" style={{ background: CAT_COLOR[def.cat] }} />
        <button className="fx-chev" onPointerDown={(e) => e.stopPropagation()} onClick={() => toggleCollapse(node.id)}>{node.collapsed ? '▸' : '▾'}</button>
        <span className="fx-title">{def.title}</span>
        {warn ? <span className="fx-sub fx-warn" title={warn}>OFF</span> : sub && <span className="fx-sub">{sub}</span>}
        {node.type === 'render' && <Count id={node.id} />}
      </div>
      {lay.rows.map((r, i) => {
        if (r.kind === 'port')
          return (
            <div key={i} className="fx-row fx-port" style={{ height: r.h }} onPointerDown={(e) => onHeadDown(e, node.id)}>
              {def.in && <span className="fx-lbl">{def.in.label}</span>}
              {def.cat === 'Value' && <Spark id={node.id} />}
              {def.out && !def.in && def.cat !== 'Value' && <span className="fx-lbl dim">{def.out}</span>}
              {def.out && def.in && <span className="fx-lbl dim right">{def.out}</span>}
            </div>
          );
        const p = r.p!;
        const v = node.params[p.key] ?? p.def;
        const linked = linkedPorts.has(p.key);
        const start = () => snapshot();
        switch (p.type) {
          case 'float':
            if (p.socket === false) return <NumField key={p.key} def={p} value={Number(v)} linked={linked} onStart={start} onChange={(x) => setParam(node.id, p.key, x)} />;
            return <AnimNum key={p.key} node={node} p={p} linked={linked} />;
          case 'select':
            return <SelectField key={p.key} def={p} value={String(v)} onStart={start} onChange={(x) => setParam(node.id, p.key, x)} />;
          case 'bool':
            return <BoolField key={p.key} def={p} value={!!v} onStart={start} onChange={(x) => setParam(node.id, p.key, x)} />;
          case 'color':
            return <ColorField key={p.key} def={p} value={String(v)} onStart={start} onChange={(x) => setParam(node.id, p.key, x)} />;
          case 'ramp':
            return <RampField key={p.key} def={p} stops={v as RampStop[]} onStart={start} onChange={(x) => setParam(node.id, p.key, x)} />;
          case 'mesh':
            return <MeshField key={p.key} def={p} value={String(v)} meshes={meshList} onStart={start} onChange={(x) => setParam(node.id, p.key, x)} onImport={(f) => importInto(node.id, f)} />;
        }
      })}
      {def.in && <Sock nodeId={node.id} port="in" dir="in" type={def.in.type} x={0} y={lay.sock.in.y} onDown={onSockDown} linked={linkedPorts.has('in')} />}
      {def.out && <Sock nodeId={node.id} port="out" dir="out" type={def.out} x={W} y={lay.sock.out.y} onDown={onSockDown} linked={outLinked} />}
      {!node.collapsed && lay.rows.map((r) =>
        r.kind === 'param' && lay.sock[r.p!.key] ? (
          <Sock key={r.p!.key} nodeId={node.id} port={r.p!.key} dir="in" type="float" x={0} y={lay.sock[r.p!.key].y} onDown={onSockDown} linked={linkedPorts.has(r.p!.key)} />
        ) : null,
      )}
    </div>
  );
});

/** Import a mesh file into a Collider (errors are reported, never thrown into React). */
async function importInto(nodeId: string, f: File) {
  try {
    const asset = await importMeshFile(f);
    useStore.getState().useMesh(nodeId, asset);
  } catch (e) {
    alert('Could not import ' + f.name + ': ' + (e instanceof Error ? e.message : String(e)));
  }
}

function AddMenu({ x, y, onPick, onClose }: { x: number; y: number; onPick: (type: string) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const hasOutput = useStore((s) => s.graph.nodes.some((n) => n.type === 'output'));
  const ql = q.trim().toLowerCase();
  const items = DEF_LIST.filter((d) => !(d.type === 'output' && hasOutput))
    .filter((d) => d.title.toLowerCase().includes(ql) || d.cat.toLowerCase().includes(ql));
  const cats = ['Emitter', 'Modifier', 'Render', 'Value', 'Output'];
  const showFrame = !ql || 'frame comment group layout note'.includes(ql) || ql.split(' ').some((w) => w && 'frame comment group layout note'.includes(w));
  return (
    <div className="fx-menu" style={{ left: x, top: y }} onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
      <input
        autoFocus placeholder="add node…" value={q} onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
          if (e.key === 'Enter') { if (items[0]) onPick(items[0].type); else if (showFrame) onPick('__frame'); }
        }}
      />
      <div className="fx-menu-list">
        {cats.map((c) => {
          const list = items.filter((d) => d.cat === c);
          if (!list.length) return null;
          return (
            <div key={c}>
              <div className="fx-menu-cat"><i style={{ background: CAT_COLOR[c] }} />{c}</div>
              {list.map((d) => <button key={d.type} onClick={() => onPick(d.type)}>{d.title}</button>)}
            </div>
          );
        })}
        {showFrame && (
          <div>
            <div className="fx-menu-cat"><i style={{ background: '#5b4a2e' }} />Layout</div>
            <button onClick={() => onPick('__frame')}>Frame / Comment</button>
          </div>
        )}
      </div>
    </div>
  );
}

export function NodeEditor() {
  const graph = useStore((s) => s.graph);
  const selected = useStore((s) => s.selected);
  const fitTick = useStore((s) => s.fitTick);
  const wrap = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ x: 30, y: 30, k: 0.8 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [conn, setConn] = useState<Conn | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; gx: number; gy: number } | null>(null);
  /** box selection rectangle in graph coordinates */
  const [box, setBox] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [showMap, setShowMap] = useState(() => { try { return localStorage.getItem('fxlab.minimap') !== '0'; } catch { return true; } });
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = wrap.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => { try { localStorage.setItem('fxlab.minimap', showMap ? '1' : '0'); } catch { /* ignore */ } }, [showMap]);
  const mouse = useRef({ x: 0, y: 0 });

  const layouts = useMemo(() => new Map(graph.nodes.map((n) => [n.id, layoutNode(n)])), [graph.nodes]);
  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);

  const toGraph = useCallback((cx: number, cy: number) => {
    const r = wrap.current!.getBoundingClientRect();
    const v = viewRef.current;
    return { x: (cx - r.left - v.x) / v.k, y: (cy - r.top - v.y) / v.k };
  }, []);

  /** graph-space point under the mouse if it's over the editor, else the visible center */
  const pastePoint = useCallback(() => {
    const el = wrap.current!, r = el.getBoundingClientRect();
    const { x, y } = mouse.current;
    const inside = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    return toGraph(inside ? x : r.left + r.width / 2, inside ? y : r.top + r.height / 2);
  }, [toGraph]);

  // fit to content
  useLayoutEffect(() => {
    const g = useStore.getState().graph;
    const el = wrap.current;
    const b = graphBounds(g);
    if (!el || !b) return;
    const { x0, y0, x1, y1 } = b;
    const w = el.clientWidth, h = el.clientHeight, pad = 50;
    const k = Math.max(0.2, Math.min(1, (w - pad * 2) / (x1 - x0), (h - pad * 2) / (y1 - y0)));
    setView({ k, x: (w - (x1 - x0) * k) / 2 - x0 * k, y: Math.max(pad * 0.6, (h - (y1 - y0) * k) / 2) - y0 * k });
  }, [fitTick]);

  // wheel zoom
  useEffect(() => {
    const el = wrap.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const mx = e.clientX - r.left, my = e.clientY - r.top;
      setView((v) => {
        const k = Math.max(0.15, Math.min(2, v.k * Math.exp(-e.deltaY * 0.0015)));
        return { k, x: mx - (mx - v.x) * (k / v.k), y: my - (my - v.y) * (k / v.k) };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName)) return;
      const s = useStore.getState();
      const mod = e.ctrlKey || e.metaKey;
      if (t.closest?.('.fx-timeline')) {
        // the timeline handles its own keys (Delete = remove key, Home = go to start…); undo/redo stay global
        if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? s.redo() : s.undo(); }
        else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); s.redo(); }
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        s.removeNodes(s.selected); // store keeps the Output node
      } else if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); s.duplicate(s.selected); }
      else if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); s.select(s.graph.nodes.map((n) => n.id)); }
      else if (mod && e.key.toLowerCase() === 'c') { if (s.copy(s.selected)) e.preventDefault(); }
      else if (mod && e.key.toLowerCase() === 'x') {
        if (s.copy(s.selected)) { e.preventDefault(); s.removeNodes(s.selected); }
      }
      else if (mod && e.key.toLowerCase() === 'v') { e.preventDefault(); s.paste(pastePoint()); }
      else if (mod && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        const nodes = s.selected.filter((id) => s.graph.nodes.some((n) => n.id === id));
        if (nodes.length) s.addFrame({ around: nodes });
        else { const p = pastePoint(); s.addFrame({ x: p.x, y: p.y }); }
      }
      else if (!mod && e.key.toLowerCase() === 'm') setShowMap((v) => !v);
      else if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? s.redo() : s.undo(); }
      else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); s.redo(); }
      else if (e.key === 'Home' || (!mod && e.key.toLowerCase() === 'f')) s.fit();
      else if (e.shiftKey && e.key.toLowerCase() === 'a') {
        const r = wrap.current!.getBoundingClientRect();
        const g = toGraph(mouse.current.x, mouse.current.y);
        setMenu({ x: mouse.current.x - r.left, y: mouse.current.y - r.top, gx: g.x, gy: g.y });
      } else if (e.key === 'Escape') setMenu(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toGraph, pastePoint]);

  const onBgDown = (e: React.PointerEvent) => {
    if (e.button !== 0 && e.button !== 1) return;
    setMenu(null);
    const s = useStore.getState();
    if (e.button === 0 && (e.shiftKey || e.ctrlKey || e.metaKey)) {
      // box select: Shift/Ctrl/⌘ + drag. Shift adds to the current selection.
      const base = e.shiftKey ? s.selected : [];
      const p0 = toGraph(e.clientX, e.clientY);
      setBox({ x0: p0.x, y0: p0.y, x1: p0.x, y1: p0.y });
      const mv = (ev: PointerEvent) => {
        const p = toGraph(ev.clientX, ev.clientY);
        setBox({ x0: p0.x, y0: p0.y, x1: p.x, y1: p.y });
        const xa = Math.min(p0.x, p.x), xb = Math.max(p0.x, p.x), ya = Math.min(p0.y, p.y), yb = Math.max(p0.y, p.y);
        const g = useStore.getState().graph;
        const hit = g.nodes
          .filter((n) => n.x < xb && n.x + W > xa && n.y < yb && n.y + layoutNode(n).h > ya)
          .map((n) => n.id);
        useStore.getState().select([...new Set([...base, ...hit])]);
      };
      const up = () => { setBox(null); window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', mv);
      window.addEventListener('pointerup', up);
      return;
    }
    if (e.button === 0) s.select([]);
    let lx = e.clientX, ly = e.clientY;
    const mv = (ev: PointerEvent) => {
      const dx = ev.clientX - lx, dy = ev.clientY - ly;
      lx = ev.clientX; ly = ev.clientY;
      setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
    };
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
  };

  const onHeadDown = useCallback((e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    setMenu(null);
    const s = useStore.getState();
    let ids = s.selected;
    if (!ids.includes(id)) { ids = e.shiftKey ? [...ids, id] : [id]; s.select(ids); }
    else if (e.shiftKey) { s.select(ids.filter((i) => i !== id)); return; }
    s.snapshot();
    // selected frames carry the nodes that sit inside them
    const g = s.graph;
    const frameIds = ids.filter((i) => g.frames?.some((f) => f.id === i));
    const nodeIds = [...new Set([...ids.filter((i) => g.nodes.some((n) => n.id === i)), ...nodesInFrames(g, frameIds)])];
    let lx = e.clientX, ly = e.clientY;
    const mv = (ev: PointerEvent) => {
      const k = viewRef.current.k;
      const dx = (ev.clientX - lx) / k, dy = (ev.clientY - ly) / k;
      lx = ev.clientX; ly = ev.clientY;
      if (frameIds.length) useStore.getState().moveFrames(frameIds, nodeIds, dx, dy);
      else useStore.getState().moveNodes(nodeIds, dx, dy);
    };
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
  }, []);

  const onFrameResize = useCallback((e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const s = useStore.getState();
    const f = s.graph.frames?.find((x) => x.id === id);
    if (!f) return;
    s.snapshot();
    s.select([id]);
    const sx = e.clientX, sy = e.clientY, w0 = f.w, h0 = f.h;
    const mv = (ev: PointerEvent) => {
      const k = viewRef.current.k;
      useStore.getState().updateFrame(id, { w: w0 + (ev.clientX - sx) / k, h: h0 + (ev.clientY - sy) / k });
    };
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
  }, []);

  const centerOn = useCallback((gx: number, gy: number) => {
    const el = wrap.current!;
    setView((v) => ({ ...v, x: el.clientWidth / 2 - gx * v.k, y: el.clientHeight / 2 - gy * v.k }));
  }, []);

  const onSockDown = useCallback((e: React.PointerEvent, id: string, port: string, dir: 'in' | 'out', type: PortType) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const s = useStore.getState();
    let fixed: Omit<Conn, 'x' | 'y'> = { id, port, dir, type };
    if (dir === 'in') {
      const node = s.graph.nodes.find((n) => n.id === id)!;
      const multi = !!DEFS[node.type].in?.multi && port === 'in';
      const l = s.graph.links.find((k) => k.to === id && k.port === port);
      if (l && !multi) {
        s.removeLink(l.id);
        fixed = { id: l.from, port: 'out', dir: 'out', type };
      }
    }
    setConn({ ...fixed, x: e.clientX, y: e.clientY });
    const mv = (ev: PointerEvent) => setConn((c) => (c ? { ...c, x: ev.clientX, y: ev.clientY } : c));
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', mv);
      window.removeEventListener('pointerup', up);
      setConn(null);
      const el = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest('[data-sock]') as HTMLElement | null;
      if (!el) return;
      const [tid, tport, tdir, ttype] = el.dataset.sock!.split('|');
      if (tdir === fixed.dir || ttype !== fixed.type || tid === fixed.id) return;
      if (fixed.dir === 'out') useStore.getState().connect(fixed.id, tid, tport);
      else useStore.getState().connect(tid, fixed.id, fixed.port);
    };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
  }, []);

  const sockPos = (id: string, port: string, dir: 'in' | 'out') => {
    const n = byId.get(id), l = layouts.get(id);
    if (!n || !l) return { x: 0, y: 0 };
    const s = dir === 'out' ? l.sock.out : l.sock[port] ?? l.sock.in;
    return { x: n.x + (s?.x ?? 0), y: n.y + (s?.y ?? HEAD / 2) };
  };

  const wire = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const d = Math.max(40, Math.abs(b.x - a.x) * 0.5);
    return `M${a.x},${a.y} C${a.x + d},${a.y} ${b.x - d},${b.y} ${b.x},${b.y}`;
  };

  const offLights = useMemo(() => inactiveLights(graph), [graph]);
  const linkedByNode = useMemo(() => {
    const m = new Map<string, Set<string>>();
    const out = new Set<string>();
    for (const l of graph.links) {
      if (!m.has(l.to)) m.set(l.to, new Set());
      m.get(l.to)!.add(l.port);
      out.add(l.from);
    }
    return { m, out };
  }, [graph.links]);

  const empty = useMemo(() => new Set<string>(), []);
  const r = wrap.current?.getBoundingClientRect();

  return (
    <div
      ref={wrap}
      className="fx-graph"
      style={{ backgroundSize: `${24 * view.k}px ${24 * view.k}px`, backgroundPosition: `${view.x}px ${view.y}px` }}
      onPointerDown={onBgDown}
      onPointerMove={(e) => { mouse.current = { x: e.clientX, y: e.clientY }; }}
      onContextMenu={(e) => {
        e.preventDefault();
        const rr = wrap.current!.getBoundingClientRect();
        const g = toGraph(e.clientX, e.clientY);
        setMenu({ x: e.clientX - rr.left, y: e.clientY - rr.top, gx: g.x, gy: g.y });
      }}
    >
      <div className="fx-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
        {(graph.frames ?? []).map((f) => (
          <FrameView key={f.id} frame={f} selected={selected.includes(f.id)} onHeadDown={onHeadDown} onResizeDown={onFrameResize} />
        ))}
        <svg className="fx-wires" width="1" height="1">
          {graph.links.map((l) => {
            const a = byId.get(l.from);
            if (!a) return null;
            const type = DEFS[a.type].out!;
            const d = wire(sockPos(l.from, 'out', 'out'), sockPos(l.to, l.port, 'in'));
            const hot = selected.includes(l.from) || selected.includes(l.to);
            return (
              <g key={l.id}>
                <path d={d} stroke={TYPE_COLOR[type]} strokeWidth={1.5} fill="none" strokeOpacity={hot ? 1 : 0.5} />
                <path d={d} stroke="transparent" strokeWidth={10} fill="none" style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                  onPointerDown={(e) => e.stopPropagation()} onDoubleClick={() => useStore.getState().removeLink(l.id)} />
              </g>
            );
          })}
          {conn && r && (() => {
            const g = toGraph(conn.x, conn.y);
            const fixedPos = sockPos(conn.id, conn.port, conn.dir);
            return <path d={conn.dir === 'out' ? wire(fixedPos, g) : wire(g, fixedPos)} stroke={TYPE_COLOR[conn.type]} strokeWidth={1.5} fill="none" strokeDasharray="4 3" />;
          })()}
        </svg>
        {box && (
          <div
            className="fx-box"
            style={{ left: Math.min(box.x0, box.x1), top: Math.min(box.y0, box.y1), width: Math.abs(box.x1 - box.x0), height: Math.abs(box.y1 - box.y0) }}
          />
        )}
        {graph.nodes.map((n) => (
          <NodeView
            key={n.id}
            node={n}
            lay={layouts.get(n.id)!}
            selected={selected.includes(n.id)}
            linkedPorts={linkedByNode.m.get(n.id) ?? empty}
            outLinked={linkedByNode.out.has(n.id)}
            warn={offLights.has(n.id) ? `Only the first ${MAX_LIGHTS} lights connected to Output are used` : undefined}
            onHeadDown={onHeadDown}
            onSockDown={onSockDown}
          />
        ))}
      </div>
      <div className="fx-hint">
        <span>RMB / ⇧A add</span><span>⇧/⌘-drag box select</span><span>DBL-CLICK wire cut</span><span>⌫ delete</span><span>⌘C/⌘V copy·paste</span><span>⌘D dup</span><span>⌘G frame</span><span>M map</span><span>F fit</span>
      </div>
      {showMap && <Minimap graph={graph} view={view} vw={size.w} vh={size.h} onCenter={centerOn} />}
      {menu && (
        <AddMenu
          x={menu.x} y={menu.y}
          onClose={() => setMenu(null)}
          onPick={(type) => {
            if (type === '__frame') useStore.getState().addFrame({ x: menu.gx, y: menu.gy, title: 'Comment' });
            else useStore.getState().addNode(type, menu.gx, menu.gy);
            setMenu(null);
          }}
        />
      )}
    </div>
  );
}
