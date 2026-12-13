import { memo, useState } from 'react';
import { FRAME_COLORS } from '../engine/defs';
import type { GFrame } from '../engine/types';
import { useStore } from '../store';

/** A frame: titled box behind nodes. Header drags it (with the nodes inside), corner resizes, double-click edits. */
export const FrameView = memo(function FrameView({ frame, selected, onHeadDown, onResizeDown }: {
  frame: GFrame;
  selected: boolean;
  onHeadDown: (e: React.PointerEvent, id: string) => void;
  onResizeDown: (e: React.PointerEvent, id: string) => void;
}) {
  const [edit, setEdit] = useState<null | 'title' | 'text'>(null);
  const { snapshot, updateFrame } = useStore.getState();
  const begin = (what: 'title' | 'text') => { snapshot(); setEdit(what); };
  return (
    <div
      className={'fx-frame' + (selected ? ' sel' : '')}
      style={{ left: frame.x, top: frame.y, width: frame.w, height: frame.h, ['--fc' as string]: frame.color }}
    >
      <div className="fx-frame-head" onPointerDown={(e) => { if (edit !== 'title') onHeadDown(e, frame.id); }} onDoubleClick={() => begin('title')}>
        {edit === 'title' ? (
          <input
            autoFocus className="fx-frame-title-input" defaultValue={frame.title} maxLength={200}
            onPointerDown={(e) => e.stopPropagation()}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={(e) => { updateFrame(frame.id, { title: e.currentTarget.value.trim() || 'Frame' }); setEdit(null); }}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur(); }}
          />
        ) : (
          <span className="fx-frame-title">{frame.title}</span>
        )}
        {selected && edit !== 'title' && (
          <span className="fx-frame-colors" onPointerDown={(e) => e.stopPropagation()}>
            {FRAME_COLORS.map((c) => (
              <i key={c} title="Frame color" className={c === frame.color ? 'on' : ''} style={{ background: c }}
                onClick={() => { snapshot(); updateFrame(frame.id, { color: c }); }} />
            ))}
          </span>
        )}
      </div>
      {edit === 'text' ? (
        <textarea
          autoFocus className="fx-frame-text-input" defaultValue={frame.text} maxLength={5000} placeholder="Comment…"
          onPointerDown={(e) => e.stopPropagation()}
          onBlur={(e) => { updateFrame(frame.id, { text: e.currentTarget.value }); setEdit(null); }}
          onKeyDown={(e) => { if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) e.currentTarget.blur(); }}
        />
      ) : (
        <div className={'fx-frame-text' + (frame.text ? '' : ' empty')} onDoubleClick={() => begin('text')}>
          {frame.text || (selected ? 'double-click to add a comment' : '')}
        </div>
      )}
      <div className="fx-frame-resize" onPointerDown={(e) => onResizeDown(e, frame.id)} />
    </div>
  );
});
