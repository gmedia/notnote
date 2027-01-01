import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import { isToggleOpen, toggleElement } from './editor/container-blocks.js';

/** The outline panel sits beside the page only when there is room for both. */
export const OUTLINE_SIDE_QUERY = '(min-width: 1024px)';

const OUTLINE_STORAGE_KEY = 'notnote.outline';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

export interface OutlineHeading {
  /** Heading level from 1 to 6. */
  readonly level: number;
  /** Plain text of the heading, trimmed. */
  readonly text: string;
  /** The position directly before the heading node. */
  readonly pos: number;
  /** Positions before the toggle blocks around the heading, outermost first. */
  readonly toggles: readonly number[];
}

function headingLevel(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  return Math.min(6, Math.max(1, Math.trunc(value)));
}

function headingText(node: ProseMirrorNode): string {
  let text = '';
  node.forEach((child) => {
    if (child.isText) {
      text += child.text ?? '';
      return;
    }
    if (child.type.name === 'hardBreak') {
      text += ' ';
      return;
    }
    if (child.type.name === 'mention') {
      const label = child.attrs['label'];
      if (typeof label === 'string') {
        text += label;
        return;
      }
    }
    text += child.textContent;
  });
  return text.trim();
}

/**
 * Lists the headings of a ProseMirror document in reading order, with their positions. It reads
 * the document without changing it and without building JSON, so it is cheap on long pages.
 */
export function outlineOfDocument(doc: ProseMirrorNode): readonly OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === 'heading') {
      const toggles: number[] = [];
      const $pos = doc.resolve(pos);
      for (let depth = 1; depth <= $pos.depth; depth += 1) {
        if ($pos.node(depth).type.name === 'toggle') toggles.push($pos.before(depth));
      }
      headings.push({
        level: headingLevel(node.attrs['level']),
        text: headingText(node),
        pos,
        toggles,
      });
      return false;
    }
    return !node.isTextblock && !node.isLeaf;
  });
  return headings;
}

export function outlineLabel(text: string): string {
  return text === '' ? 'Untitled heading' : text;
}

export function sameOutline(
  left: readonly OutlineHeading[],
  right: readonly OutlineHeading[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined || b === undefined) return false;
    if (a.level !== b.level || a.text !== b.text || a.pos !== b.pos) return false;
    if (a.toggles.length !== b.toggles.length) return false;
    for (let toggle = 0; toggle < a.toggles.length; toggle += 1) {
      if (a.toggles[toggle] !== b.toggles[toggle]) return false;
    }
  }
  return true;
}

/**
 * The heading that is in view: the last one whose top has reached the top of the viewport, or the
 * first visible heading when the viewport is above all of them. `null` when none is visible.
 */
export function activeHeadingIndex(
  tops: readonly (number | null)[],
  threshold: number,
): number | null {
  let first: number | null = null;
  let active: number | null = null;
  for (let index = 0; index < tops.length; index += 1) {
    const top = tops[index];
    if (top === null || top === undefined) continue;
    if (first === null) first = index;
    if (top <= threshold) active = index;
  }
  return active ?? first;
}

export function scrollBehaviorFor(reducedMotion: boolean): ScrollBehavior {
  return reducedMotion ? 'auto' : 'smooth';
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(REDUCED_MOTION_QUERY).matches
  );
}

/** The element of a heading, or null when it is not rendered. */
export function headingElement(editor: Editor, heading: OutlineHeading): HTMLElement | null {
  if (editor.isDestroyed) return null;
  const node = editor.state.doc.nodeAt(heading.pos);
  if (node === null || node.type.name !== 'heading') return null;
  const dom = editor.view.nodeDOM(heading.pos);
  return dom instanceof HTMLElement ? dom : null;
}

/**
 * Opens the toggles around a heading, scrolls it into view and, when the page can be edited, puts
 * the cursor in it. It changes neither the document nor the stored page.
 */
export function revealHeading(editor: Editor, heading: OutlineHeading): boolean {
  if (editor.isDestroyed) return false;
  const node = editor.state.doc.nodeAt(heading.pos);
  if (node === null || node.type.name !== 'heading') return false;
  for (const pos of heading.toggles) {
    const dom = toggleElement(editor, pos);
    if (dom !== null && !isToggleOpen(dom)) dom.querySelector('button')?.click();
  }
  const element = headingElement(editor, heading);
  if (element === null) return false;
  if (editor.isEditable) {
    const { state, view } = editor;
    view.dom.focus({ preventScroll: true });
    const tr = state.tr.setSelection(TextSelection.near(state.doc.resolve(heading.pos + 1)));
    view.dispatch(tr);
  }
  const behavior = scrollBehaviorFor(prefersReducedMotion());
  const scroll = element.closest('.nn-scroll');
  if (scroll instanceof HTMLElement) {
    const top =
      scroll.scrollTop +
      element.getBoundingClientRect().top -
      scroll.getBoundingClientRect().top -
      16;
    scroll.scrollTo({ top: Math.max(0, top), behavior });
  } else if (typeof element.scrollIntoView === 'function') {
    element.scrollIntoView({ block: 'start', behavior });
  }
  return true;
}

/** An interface setting only; no page data goes into browser storage. */
export function readOutlineVisible(storage: Pick<Storage, 'getItem'> | undefined): boolean {
  try {
    return storage?.getItem(OUTLINE_STORAGE_KEY) !== 'hidden';
  } catch {
    return true;
  }
}

export function writeOutlineVisible(
  storage: Pick<Storage, 'setItem'> | undefined,
  isVisible: boolean,
): void {
  try {
    storage?.setItem(OUTLINE_STORAGE_KEY, isVisible ? 'open' : 'hidden');
  } catch {
    // The choice then lasts until the reload.
  }
}
