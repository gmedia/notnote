import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import { blockAt, hasLead } from './block-tree.js';
import type { Block } from './block-tree.js';

export interface DropTarget {
  /** The position between two blocks. */
  readonly gap: number;
  /** Where the line is drawn, in the window. */
  readonly line: { readonly top: number; readonly left: number; readonly width: number };
}

/** The element of a block. For an item, that is without the lists inside. */
export function blockElement(view: EditorView, pos: number): HTMLElement | null {
  const dom = view.nodeDOM(pos);
  return dom instanceof HTMLElement ? dom : null;
}

/** The block at a height of the window. `x` only decides between blocks next to each other. */
export function blockAtPoint(view: EditorView, x: number, y: number): Block | null {
  const box = view.dom.getBoundingClientRect();
  const left = Math.max(box.left + 1, Math.min(x, box.right - 1));
  const top = Math.max(box.top + 1, Math.min(y, box.bottom - 1));
  const found = view.posAtCoords({ left, top });
  if (found === null) return null;
  const { doc } = view.state;
  const isLeaf = found.inside >= 0 && doc.nodeAt(found.inside)?.isAtom === true;
  return blockAt(doc, isLeaf ? found.inside : found.pos);
}

/** The height of the own text of a block, which decides if something is dropped before or after. */
function leadBox(view: EditorView, { pos, node }: Block): DOMRect | null {
  const element = blockElement(view, hasLead(node) ? pos + 1 : pos);
  return (element ?? blockElement(view, pos))?.getBoundingClientRect() ?? null;
}

export function isInside(outer: Block, pos: number): boolean {
  return pos >= outer.pos && pos < outer.pos + outer.node.nodeSize;
}

/** Whether a gap would leave the block where it is. */
export function changesPlace(doc: ProseMirrorNode, source: Block, gap: number): boolean {
  if (gap < 0 || gap > doc.content.size) return false;
  return gap < source.pos || gap > source.pos + source.node.nodeSize;
}

export function dropTargetAt(
  view: EditorView,
  source: Block,
  point: { readonly x: number; readonly y: number },
): DropTarget | null {
  const target = blockAtPoint(view, point.x, point.y);
  if (target === null || isInside(source, target.pos)) return null;
  const lead = leadBox(view, target);
  const whole = blockElement(view, target.pos)?.getBoundingClientRect();
  if (lead === null || whole === undefined) return null;
  const before = point.y < lead.top + lead.height / 2;
  const gap = before ? target.pos : target.pos + target.node.nodeSize;
  if (!changesPlace(view.state.doc, source, gap)) return null;
  const top = before ? whole.top : whole.bottom;
  return { gap, line: { top, left: whole.left, width: whole.width } };
}
