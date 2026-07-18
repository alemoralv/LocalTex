// Post-v1 fix: hand-rolled draggable pane splitter (no new dependency, per
// the task's constraint). Used three times by App.tsx: file-tree/editor,
// editor/PDF (both `orientation="vertical"`, a narrow vertical bar dragged
// left/right), and above the log panel (`orientation="horizontal"`, a
// narrow horizontal bar dragged up/down).
//
// This component is intentionally "dumb": it only reports a raw pixel delta
// via `onDrag` and a "drag finished" signal via `onDragEnd` (App.tsx owns
// all clamping/min-size logic and localStorage persistence, since it's the
// only place that knows about every pane's current size at once). Pointer
// capture means the drag continues to track correctly even if the cursor
// leaves the 6px hit area mid-drag (e.g. a fast mouse move).

import { useCallback, useRef, useState } from 'react';

export interface SplitterProps {
  orientation: 'vertical' | 'horizontal';
  /** Called continuously while dragging with the delta (in CSS px) since
   * the last call -- positive means the pointer moved right (vertical) or
   * down (horizontal). */
  onDrag: (deltaPx: number) => void;
  /** Called once when the drag gesture ends (pointerup/pointercancel) --
   * the hook point for persisting to localStorage and nudging
   * resize-sensitive consumers (PdfViewer's fit-width). */
  onDragEnd: () => void;
  /** Double-click resets the adjacent pane(s) to their default size. */
  onReset: () => void;
  ariaLabel: string;
}

export function Splitter({ orientation, onDrag, onDragEnd, onReset, ariaLabel }: SplitterProps) {
  const [active, setActive] = useState(false);
  const draggingRef = useRef(false);
  const lastPosRef = useRef(0);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      // Left button (or primary touch/pen contact) only.
      if (e.button !== 0) return;
      e.preventDefault();
      draggingRef.current = true;
      setActive(true);
      lastPosRef.current = orientation === 'vertical' ? e.clientX : e.clientY;
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [orientation],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current) return;
      const pos = orientation === 'vertical' ? e.clientX : e.clientY;
      const delta = pos - lastPosRef.current;
      lastPosRef.current = pos;
      if (delta !== 0) onDrag(delta);
    },
    [orientation, onDrag],
  );

  const endDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      setActive(false);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Already released (e.g. a pointercancel beat us to it) -- harmless.
      }
      onDragEnd();
    },
    [onDragEnd],
  );

  return (
    <div
      className={`lt-splitter lt-splitter--${orientation}${active ? ' lt-splitter--active' : ''}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={onReset}
      role="separator"
      aria-orientation={orientation}
      aria-label={ariaLabel}
      title={`Drag to resize. Double-click to reset.`}
    />
  );
}
