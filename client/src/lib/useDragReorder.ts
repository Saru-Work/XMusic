import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";

// Drag-to-reorder for a vertical list: drag a row's handle with the mouse or
// a finger, or focus the handle and press the up / down arrow keys. Rows are
// only moved when the drag ends (`onMove(from, to)`), so the list itself
// stays simple; while dragging, `indicator(i)` says where the row will land.

interface Drag {
  from: number;
  to: number;
}

/** How close (px) to the top / bottom of the scrolling area auto-scroll starts */
const EDGE = 48;
const SCROLL_STEP = 14;

function scrollParent(element: HTMLElement | null): HTMLElement | null {
  for (let el = element?.parentElement ?? null; el; el = el.parentElement) {
    const { overflowY } = getComputedStyle(el);
    if ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight) return el;
  }
  return null;
}

export function useDragReorder(count: number, onMove: (from: number, to: number) => void) {
  const [drag, setDrag] = useState<Drag | null>(null);
  // The latest drag, for pointer events that arrive before a re-render
  const dragRef = useRef<Drag | null>(null);
  const rows = useRef<(HTMLElement | null)[]>([]);
  // After a keyboard move, focus follows the row to its new place once the
  // list has re-rendered
  const focusRow = useRef<number | null>(null);

  useEffect(() => {
    if (focusRow.current === null) return;
    rows.current[focusRow.current]?.querySelector<HTMLElement>("[data-drag-handle]")?.focus();
    focusRow.current = null;
  });

  const update = (next: Drag | null) => {
    dragRef.current = next;
    setDrag(next);
  };

  /** Where the dragged row would land for a pointer at `y` */
  function targetAt(y: number, from: number) {
    let to = 0;
    rows.current.slice(0, count).forEach((row, i) => {
      if (!row || i === from) return;
      const rect = row.getBoundingClientRect();
      if (rect.top + rect.height / 2 < y) to += 1;
    });
    return to;
  }

  const rowRef = useCallback(
    (i: number) => (element: HTMLElement | null) => {
      rows.current[i] = element;
    },
    [],
  );

  function handleProps(i: number, label: string) {
    return {
      "data-drag-handle": true,
      "aria-label": `Move ${label} (position ${i + 1} of ${count}); use the arrow keys`,
      title: "Drag to reorder",
      style: { touchAction: "none" as const },
      onPointerDown(e: PointerEvent<HTMLElement>) {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        update({ from: i, to: i });
      },
      onPointerMove(e: PointerEvent<HTMLElement>) {
        const current = dragRef.current;
        if (!current) return;
        const to = targetAt(e.clientY, current.from);
        if (to !== current.to) update({ ...current, to });
        // Keep going past the edge of a scrolling list
        const scroller = scrollParent(rows.current[current.from] ?? null);
        if (scroller) {
          const box = scroller.getBoundingClientRect();
          if (e.clientY < box.top + EDGE) scroller.scrollBy(0, -SCROLL_STEP);
          else if (e.clientY > box.bottom - EDGE) scroller.scrollBy(0, SCROLL_STEP);
        }
      },
      onPointerUp() {
        const current = dragRef.current;
        update(null);
        if (current && current.to !== current.from) onMove(current.from, current.to);
      },
      onPointerCancel() {
        update(null);
      },
      onKeyDown(e: KeyboardEvent<HTMLElement>) {
        const to = e.key === "ArrowUp" ? i - 1 : e.key === "ArrowDown" ? i + 1 : null;
        if (to === null) return;
        e.preventDefault();
        // Arrow keys also control the player's volume: not while moving a row
        e.stopPropagation();
        if (to < 0 || to >= count) return;
        focusRow.current = to;
        onMove(i, to);
      },
    };
  }

  /** "before" / "after" when the dragged row would land next to row `i` */
  function indicator(i: number): "before" | "after" | null {
    if (!drag || drag.to === drag.from || i !== drag.to) return null;
    return drag.to < drag.from ? "before" : "after";
  }

  return { dragging: drag?.from ?? null, rowRef, handleProps, indicator };
}
