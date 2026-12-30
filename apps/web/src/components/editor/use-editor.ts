import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import type { Editor } from '@tiptap/core';
import { placeFloating } from '../../editor/floating.js';
import type { Box } from '../../editor/floating.js';

/** Renders again after every change of the text, the selection or the focus. */
export function useEditorChanges(editor: Editor | null): void {
  const [, render] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (editor === null) return;
    editor.on('transaction', render);
    editor.on('update', render);
    editor.on('focus', render);
    editor.on('blur', render);
    return () => {
      editor.off('transaction', render);
      editor.off('update', render);
      editor.off('focus', render);
      editor.off('blur', render);
    };
  }, [editor]);
}

/** The place of the text between two positions, in the window. */
export function textBox(editor: Editor, from: number, to: number): Box {
  const start = editor.view.coordsAtPos(from);
  const end = editor.view.coordsAtPos(to, -1);
  const top = Math.min(start.top, end.top);
  const bottom = Math.max(start.bottom, end.bottom);
  const isOneLine = Math.abs(start.top - end.top) < 2;
  const left = isOneLine ? start.left : Math.min(start.left, end.left);
  return { top, left, width: Math.max(end.left - left, 0), height: bottom - top };
}

interface FloatingOptions {
  /** Reads the place in the window. Null hides the element. */
  readonly anchor: () => Box | null;
  readonly prefer: 'above' | 'below';
}

/** The style until the first measurement. React must not change it later, so it is one object. */
const HIDDEN = { visibility: 'hidden' } as const;

function place(element: HTMLElement, { anchor, prefer }: FloatingOptions): void {
  const parent = element.offsetParent;
  const box = anchor();
  if (parent === null || box === null) return;
  const origin = parent.getBoundingClientRect();
  const { top, left } = placeFloating({
    // Spreading a box of the browser gives nothing, because its values are not its own properties.
    anchor: {
      top: box.top - origin.top,
      left: box.left - origin.left,
      width: box.width,
      height: box.height,
    },
    size: { width: element.offsetWidth, height: element.offsetHeight },
    bounds: {
      top: 0,
      left: 0,
      width: origin.width,
      // Below the last line there is the rest of the window.
      height: Math.max(origin.height, window.innerHeight - origin.top),
    },
    prefer,
  });
  element.style.top = `${top}px`;
  element.style.left = `${left}px`;
  element.style.visibility = 'visible';
}

/**
 * Places an element that is absolute in the element around the editor. It is measured after every
 * render, so it follows the text. The result is written to the element and not to the state: the
 * place can change the size, and a state would render and measure again without an end.
 */
export function useFloating<T extends HTMLElement>(
  options: FloatingOptions,
): { readonly ref: RefObject<T | null>; readonly style: CSSProperties } {
  const ref = useRef<T | null>(null);
  const latest = useRef(options);
  latest.current = options;
  useLayoutEffect(() => {
    if (ref.current !== null) place(ref.current, latest.current);
  });
  useEffect(() => {
    const onResize = (): void => {
      if (ref.current !== null) place(ref.current, latest.current);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return { ref, style: HIDDEN };
}

/**
 * Whether the focus is in the text or in this element. While the focus moves from one to the other
 * nothing has it for a moment, and an element that disappears then can never be reached.
 */
export function useFocusWithin(editor: Editor, ref: RefObject<HTMLElement | null>): boolean {
  const [isWithin, setWithin] = useState(false);
  useEffect(() => {
    const check = (): void => {
      const { activeElement } = document;
      const isInText = editor.isDestroyed || editor.view.dom.contains(activeElement);
      setWithin(isInText || ref.current?.contains(activeElement) === true);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const checkLater = (): void => {
      clearTimeout(timer);
      timer = setTimeout(check, 0);
    };
    check();
    document.addEventListener('focusin', check);
    document.addEventListener('focusout', checkLater);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('focusin', check);
      document.removeEventListener('focusout', checkLater);
    };
  }, [editor, ref]);
  return isWithin;
}

/** Calls `onOutside` when the user clicks somewhere else. */
export function useClickOutside(
  ref: RefObject<HTMLElement | null>,
  onOutside: () => void,
  isActive = true,
): void {
  const callback = useRef(onOutside);
  callback.current = onOutside;
  useEffect(() => {
    if (!isActive) return;
    const onPointerDown = ({ target }: PointerEvent): void => {
      if (target instanceof Node && ref.current?.contains(target) === false) callback.current();
    };
    document.addEventListener('pointerdown', onPointerDown, { capture: true });
    return () => document.removeEventListener('pointerdown', onPointerDown, { capture: true });
  }, [ref, isActive]);
}
