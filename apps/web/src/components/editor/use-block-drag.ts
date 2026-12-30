import { useEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import type { Editor } from '@tiptap/core';
import { dropBlockCommand } from '../../editor/block-commands.js';
import { findAgain } from '../../editor/block-tree.js';
import type { Block } from '../../editor/block-tree.js';
import { dropTargetAt } from '../../editor/drop-target.js';
import type { DropTarget } from '../../editor/drop-target.js';

/** A shorter movement is a click with an unsteady hand. */
const DRAG_DISTANCE = 4;
const SCROLL_EDGE = 40;
const SCROLL_STEP = 12;

interface Drag {
  readonly block: Block;
  readonly startX: number;
  readonly startY: number;
  x: number;
  y: number;
  moved: boolean;
}

interface DragEvents {
  readonly onStart: () => void;
  readonly onDrop: () => void;
}

interface BlockDrag {
  /** Where the block would go now. */
  readonly target: DropTarget | null;
  start(event: PointerEvent<HTMLElement>, block: Block): void;
  move(event: PointerEvent): void;
  end(drop: boolean): void;
  /** The browser sends a click after a drag. This tells it from a real one, once. */
  takeWasDragged(): boolean;
}

/** Drags a block with the pointer. It works with a mouse, a pen and a finger. */
export function useBlockDrag(editor: Editor, { onStart, onDrop }: DragEvents): BlockDrag {
  const [target, setTarget] = useState<DropTarget | null>(null);
  const drag = useRef<Drag | null>(null);
  const wasDragged = useRef(false);
  const { isEditable } = editor;

  useEffect(() => {
    if (isEditable) return;
    drag.current = null;
    setTarget(null);
  }, [isEditable]);

  const isDragging = target !== null;
  useEffect(() => {
    if (!isDragging) return;
    const cancel = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      drag.current = null;
      setTarget(null);
    };
    const scroll = setInterval(() => {
      const y = drag.current?.y;
      if (y === undefined) return;
      if (y < SCROLL_EDGE) window.scrollBy(0, -SCROLL_STEP);
      else if (y > window.innerHeight - SCROLL_EDGE) window.scrollBy(0, SCROLL_STEP);
    }, 16);
    window.addEventListener('keydown', cancel);
    return () => {
      clearInterval(scroll);
      window.removeEventListener('keydown', cancel);
    };
  }, [isDragging]);

  const start = (event: PointerEvent<HTMLElement>, block: Block): void => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const { clientX, clientY } = event;
    wasDragged.current = false;
    drag.current = {
      block,
      startX: clientX,
      startY: clientY,
      x: clientX,
      y: clientY,
      moved: false,
    };
  };
  const move = ({ clientX, clientY }: PointerEvent): void => {
    const current = drag.current;
    if (current === null) return;
    current.x = clientX;
    current.y = clientY;
    const distance = Math.hypot(clientX - current.startX, clientY - current.startY);
    if (!current.moved && distance < DRAG_DISTANCE) return;
    current.moved = true;
    wasDragged.current = true;
    onStart();
    const source = findAgain(editor.state.doc, current.block);
    setTarget(
      source === null ? null : dropTargetAt(editor.view, source, { x: clientX, y: clientY }),
    );
  };
  const end = (drop: boolean): void => {
    const current = drag.current;
    drag.current = null;
    setTarget(null);
    if (!drop || current?.moved !== true) return;
    const source = findAgain(editor.state.doc, current.block);
    if (source === null) return;
    // Measured again, because the page may have scrolled or changed since the last movement.
    const place = dropTargetAt(editor.view, source, current);
    onDrop();
    if (place !== null) dropBlockCommand(editor, source, place.gap);
  };
  const takeWasDragged = (): boolean => {
    const result = wasDragged.current;
    wasDragged.current = false;
    return result;
  };
  return { target, start, move, end, takeWasDragged };
}
