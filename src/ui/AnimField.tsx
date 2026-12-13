import { useEffect, useRef, useState } from 'react';
import { keyAt, removeKey, sampleCurve, upsertKey, type Key } from '../engine/anim';
import { runtime } from '../engine/stage';
import type { GNode, ParamDef } from '../engine/types';
import { useStore } from '../store';
import { NumField } from './controls';
import { onFrame } from './ticker';

/** A key "is at" the playhead within half a 30 fps frame. */
export const KEY_HIT = 1 / 60;
/** New keys land on a 10 ms grid. */
export const snapTime = (t: number) => Math.max(0, Math.round(t * 100) / 100);

const liveKeys = (id: string, key: string): Key[] | undefined => useStore.getState().graph.nodes.find((n) => n.id === id)?.anim?.[key];

/** Add a key at t (value = the curve, or the static param), or remove the key that is already there. Undoable. */
export function toggleKey(id: string, key: string, t: number) {
  const s = useStore.getState();
  const node = s.graph.nodes.find((n) => n.id === id);
  if (!node) return;
  const cur = node.anim?.[key];
  s.snapshot();
  if (cur && keyAt(cur, t, KEY_HIT) >= 0) s.setAnim(id, key, removeKey(cur, t, KEY_HIT));
  else s.setAnim(id, key, upsertKey(cur, snapTime(t), cur ? sampleCurve(cur, t) : Number(node.params[key]) || 0, undefined, KEY_HIT));
  s.setAnimFocus({ id, key });
}

/**
 * Float param row with keyframing (only params that also take a socket — structural ones like Max Count stay static). Static params edit the value; animated ones show the curve value at the
 * playhead and editing them sets a key there (auto-key). The diamond adds/removes a key at the playhead.
 */
export function AnimNum({ node, p, linked }: { node: GNode; p: ParamDef; linked: boolean }) {
  const keys = node.anim?.[p.key];
  const [now, setNow] = useState(() => runtime.time);
  const tRef = useRef(0);
  useEffect(() => {
    if (!keys) return;
    let n = 0;
    return onFrame(() => { if (++n % 3 === 0) setNow(runtime.time); });
  }, [keys]);

  const { setParam, setAnim, snapshot } = useStore.getState();
  const value = keys ? sampleCurve(keys, now) : Number(node.params[p.key] ?? p.def);
  const keyState = !keys ? 'none' : keyAt(keys, now, KEY_HIT) >= 0 ? 'key' : 'anim';
  return (
    <NumField
      def={p}
      value={value}
      linked={linked}
      keyState={keyState}
      onStart={() => { snapshot(); tRef.current = snapTime(runtime.time); }}
      onChange={(v) => {
        const cur = liveKeys(node.id, p.key);
        if (cur) setAnim(node.id, p.key, upsertKey(cur, tRef.current, v, undefined, KEY_HIT));
        else setParam(node.id, p.key, v);
      }}
      onKey={() => { toggleKey(node.id, p.key, runtime.time); setNow(runtime.time); }}
    />
  );
}
