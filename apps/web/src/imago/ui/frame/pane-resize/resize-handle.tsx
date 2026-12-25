'use client';

import { useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { releaseSlides } from '../pane/use-fresh-slides';
import { BOUNDS, clampWidth, widthFromDrag, widthFromKey, type ResizableColumn } from './pane-sizes';
import { resizeHitClass, resizeLineClass, resizeSeamClass } from './resize-handle-class';

export type ResizeHandleProps = {
  readonly column: ResizableColumn;
  /** The column's width as React draws it: the stored width, else the token's. */
  readonly width: number;
  /** The pane edge this handle follows. */
  readonly edge: string;
  /** The widest the column may be now, so the middle keeps its minimum (dockedColumns). */
  readonly max: number;
  /** Void action: the drag or key settled on a width; null puts the token width back. */
  readonly onResize: (width: number | null) => void;
};

const labels: Readonly<Record<ResizableColumn, string>> = { left: 'Resize sidebar', imago: 'Resize Imago' };

type Drag = {
  readonly pointerId: number;
  readonly startX: number;
  readonly startWidth: number;
  readonly row: HTMLElement;
  readonly hit: HTMLElement;
  readonly property: string;
  readonly sheetMotion: readonly Animation[];
  width: number;
};

const cleanDrag = (active: Drag) => {
  active.row.style.removeProperty(active.property);
  delete active.row.dataset.workspaceResizing;
  for (const animation of active.sheetMotion) {
    if (animation.playState === 'paused') animation.play();
  }
};

const pauseSheetMotion = (row: HTMLElement): Animation[] => {
  const animations = Array.from(row.querySelectorAll(':scope > [data-slot] > .floating-sheet'))
    .flatMap((sheet) => sheet.getAnimations?.() ?? [])
    .filter((animation) => animation.playState === 'running');
  for (const animation of animations) animation.pause();
  return animations;
};

/** Move both adjacent panes during a drag and persist the width when the drag settles. */
export function ResizeHandle({ column, width, edge, max, onResize }: ResizeHandleProps): ReactNode {
  const seamRef = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const frame = useRef<number | null>(null);
  const property = `--workspace-drag-${column}`;
  const release = () => {
    const active = drag.current;
    if (active === null) return null;
    drag.current = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    document.body.classList.remove('select-none');
    delete active.hit.dataset.active;
    return active;
  };

  useLayoutEffect(() => () => {
    const active = release();
    if (active !== null) cleanDrag(active);
  }, []);

  const end = () => {
    const active = release();
    if (active === null) return;
    if (active.width !== active.startWidth) onResize(active.width);
    cleanDrag(active);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const seam = seamRef.current;
    const row = seam?.parentElement;
    if (event.button !== 0 || !row || row.dataset.workspaceResizing !== undefined) return;
    const pane = column === 'left' ? seam?.previousElementSibling : seam?.nextElementSibling;
    const startWidth = Math.round(pane?.getBoundingClientRect().width ?? 0) || width;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.dataset.active = '';
    releaseSlides();
    // Hold the live gutter while the seam follows the pointer.
    const sheetMotion = pauseSheetMotion(row);
    row.dataset.workspaceResizing = '';
    row.style.setProperty(property, `${startWidth}px`);
    document.body.classList.add('select-none');
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth, row, hit: event.currentTarget, property, sheetMotion, width: startWidth };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (active === null || event.pointerId !== active.pointerId) return;
    active.width = clampWidth(column, widthFromDrag(column, active.startWidth, event.clientX - active.startX), max);
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      active.row.style.setProperty(property, `${active.width}px`);
    });
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId === event.pointerId) end();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // From React's width, not the element's: the last step may still be easing.
    const next = widthFromKey(column, event.key, event.shiftKey, width, max);
    if (next === null) return;
    event.preventDefault();
    onResize(clampWidth(column, next, max));
  };

  return (
    <div ref={seamRef} className={resizeSeamClass} data-resize={column} data-pane-focus-owner={column === 'left' ? 'list' : 'chat'} style={column === 'left' ? { right: edge } : { left: edge }}>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={labels[column]}
        aria-valuemin={BOUNDS[column].min}
        aria-valuemax={max}
        aria-valuenow={Math.round(width)}
        tabIndex={0}
        className={resizeHitClass}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onLostPointerCapture={end}
        onDoubleClick={() => onResize(null)}
        onKeyDown={onKeyDown}
      >
        <div className={resizeLineClass} />
      </div>
    </div>
  );
}
