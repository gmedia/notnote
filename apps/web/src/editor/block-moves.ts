import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { canJoin } from '@tiptap/pm/transform';
import type { Transform } from '@tiptap/pm/transform';
import { hasLead, isList } from './block-tree.js';
import type { Block } from './block-tree.js';

export type Direction = 'up' | 'down';

/** A block on its way to another place. An item takes the type of its list with it. */
export interface Payload {
  readonly node: ProseMirrorNode;
  readonly list: ProseMirrorNode | null;
}

export function payloadOf(doc: ProseMirrorNode, { pos, node }: Block): Payload {
  const { parent } = doc.resolve(pos);
  return { node, list: isList(parent) ? parent : null };
}

function wrap({ node, list }: Payload): ProseMirrorNode {
  if (list === null) return node;
  const attrs = 'start' in list.attrs ? { ...list.attrs, start: 1 } : list.attrs;
  return list.type.create(attrs, node);
}

/** Joins two lists of the same type that meet at this position. */
function joinLists(tr: Transform, pos: number): boolean {
  const { nodeBefore, nodeAfter } = tr.doc.resolve(pos);
  if (nodeBefore === null || nodeAfter === null || !isList(nodeBefore)) return false;
  if (nodeBefore.type !== nodeAfter.type || !canJoin(tr.doc, pos)) return false;
  tr.join(pos);
  return true;
}

/**
 * Puts a block at a position between two blocks and returns its new position. A list is split when
 * the block cannot be one of its items. With `keepList` an item never changes the type of its list.
 */
export function placeBlock(tr: Transform, gap: number, payload: Payload, keepList = false): number {
  const $gap = tr.doc.resolve(gap);
  const { parent } = $gap;
  let pos = gap;
  if (isList(parent)) {
    const fits = parent.type.contentMatch.matchType(payload.node.type) !== null;
    if (fits && (!keepList || parent.type === payload.list?.type)) {
      tr.insert(gap, payload.node);
      return gap;
    }
    if ($gap.index() === 0) pos = $gap.before();
    else if ($gap.index() === parent.childCount) pos = $gap.after();
    else {
      tr.split(gap);
      pos = gap + 1;
    }
  }
  const wrapped = wrap(payload);
  tr.insert(pos, wrapped);
  if (payload.list === null) return pos;
  joinLists(tr, pos + wrapped.nodeSize);
  return joinLists(tr, pos) ? pos - 1 : pos + 1;
}

/** Removes a block, and the list around it if that has no other item. */
export function removeBlock(tr: Transform, { pos, node }: Block): void {
  let from = pos;
  let to = pos + node.nodeSize;
  let $from = tr.doc.resolve(from);
  while (isList($from.parent) && $from.parent.childCount === 1) {
    to = $from.after();
    from = $from.before();
    $from = tr.doc.resolve(from);
  }
  if ($from.parent.childCount === 1) {
    const { paragraph } = tr.doc.type.schema.nodes;
    if (paragraph !== undefined) tr.replaceWith(from, to, paragraph.create());
    return;
  }
  tr.delete(from, to);
  joinLists(tr, from);
}

/** Moves a block to a position between two others. Returns its new position, or null. */
export function moveBlockTo(tr: Transform, block: Block, gap: number): number | null {
  const { pos, node } = block;
  if (gap >= pos && gap <= pos + node.nodeSize) return null;
  const payload = payloadOf(tr.doc, block);
  const done = tr.mapping.maps.length;
  removeBlock(tr, block);
  return placeBlock(tr, tr.mapping.slice(done).map(gap), payload);
}

/** The position behind the next block in this direction, or null at the end of the page. */
function neighborGap(doc: ProseMirrorNode, pos: number, direction: Direction): number | null {
  const $pos = doc.resolve(pos);
  const { parent, nodeAfter: node } = $pos;
  if (node === null) return null;
  const index = $pos.index();
  const up = direction === 'up';
  const isLast = up ? index <= (hasLead(parent) ? 1 : 0) : index >= parent.childCount - 1;
  if (isLast) {
    if ($pos.depth === 0) return null;
    if (isList(parent)) return neighborGap(doc, $pos.before(), direction);
    if (!hasLead(parent)) return null;
    return up ? $pos.before() : $pos.after();
  }
  const sibling = parent.child(up ? index - 1 : index + 1);
  const near = up ? pos : pos + node.nodeSize;
  // A list is not one block. The next one is its nearest item.
  const item = isList(sibling) ? (up ? sibling.lastChild : sibling.firstChild) : null;
  const distance = item === null ? sibling.nodeSize : item.nodeSize + 1;
  return up ? near - distance : near + distance;
}

export function canMoveBlock(doc: ProseMirrorNode, { pos }: Block, direction: Direction): boolean {
  return neighborGap(doc, pos, direction) !== null;
}

/** Moves a block over its neighbor. At the edge of a list or a toggle it leaves that. */
export function moveBlock(tr: Transform, block: Block, direction: Direction): number | null {
  const gap = neighborGap(tr.doc, block.pos, direction);
  return gap === null ? null : moveBlockTo(tr, block, gap);
}

export function duplicateBlock(tr: Transform, { pos, node }: Block): number {
  const copyPos = pos + node.nodeSize;
  tr.insert(copyPos, node);
  return copyPos;
}
