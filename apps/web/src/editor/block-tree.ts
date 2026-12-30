import type { Node as ProseMirrorNode, ResolvedPos } from '@tiptap/pm/model';
import { NodeSelection } from '@tiptap/pm/state';
import type { EditorState } from '@tiptap/pm/state';

/** A block that a user can take, move or change as a whole. */
export interface Block {
  /** The position directly before the node. */
  readonly pos: number;
  readonly node: ProseMirrorNode;
}

/** The first child of these is their own text, so it cannot be moved without them. */
const LEAD_CONTAINERS: ReadonlySet<string> = new Set([
  'listItem',
  'taskItem',
  'toggle',
  'callout',
  'blockquote',
]);

const LISTS: ReadonlySet<string> = new Set(['bulletList', 'orderedList', 'taskList']);

const PLAIN_CONTAINERS: ReadonlySet<string> = new Set(['doc', 'column', 'syncedBlock']);

const CELLS: ReadonlySet<string> = new Set(['tableCell', 'tableHeader']);

export function isList(node: ProseMirrorNode): boolean {
  return LISTS.has(node.type.name);
}

export function hasLead(node: ProseMirrorNode): boolean {
  return LEAD_CONTAINERS.has(node.type.name);
}

/** How deep the outermost table around the position is, or 0. */
function tableDepth($pos: ResolvedPos): number {
  for (let depth = 1; depth <= $pos.depth; depth += 1) {
    if ($pos.node(depth).type.name === 'table') return depth;
  }
  return 0;
}

function isBlockIn(parent: ProseMirrorNode, index: number, insideCells: boolean): boolean {
  if (hasLead(parent)) return index > 0;
  const { name } = parent.type;
  return isList(parent) || PLAIN_CONTAINERS.has(name) || (insideCells && CELLS.has(name));
}

/**
 * Finds the innermost block around a position. A table is one block, unless `insideCells` asks for
 * the block in the cell.
 */
export function blockAround($pos: ResolvedPos, insideCells = false): Block | null {
  const start = insideCells ? 0 : tableDepth($pos);
  for (let depth = start === 0 ? $pos.depth : start; depth > 0; depth -= 1) {
    if (isBlockIn($pos.node(depth - 1), $pos.index(depth - 1), insideCells)) {
      return { pos: $pos.before(depth), node: $pos.node(depth) };
    }
  }
  return null;
}

/** Like `blockAround`, but also finds a block without text, which has no position inside. */
export function blockAt(doc: ProseMirrorNode, pos: number, insideCells = false): Block | null {
  const $pos = doc.resolve(pos);
  const node = $pos.nodeAfter;
  if (node !== null && node.isBlock && !isList(node)) {
    const inTable = !insideCells && tableDepth($pos) > 0;
    if (!inTable && isBlockIn($pos.parent, $pos.index(), insideCells)) return { pos, node };
  }
  return blockAround($pos, insideCells);
}

export function selectedBlock(state: EditorState, insideCells = false): Block | null {
  const { selection } = state;
  if (selection instanceof NodeSelection) return blockAt(state.doc, selection.from, insideCells);
  return blockAround(selection.$from, insideCells);
}

/**
 * Finds a block after other people changed the page. A block that nobody changed is the same
 * object as before. If it is gone, changed or there twice, the answer is null: another block at
 * its old place must not be deleted instead of it.
 */
export function findAgain(doc: ProseMirrorNode, { pos, node }: Block): Block | null {
  if (pos < doc.content.size && doc.nodeAt(pos) === node) return { pos, node };
  const places: number[] = [];
  doc.descendants((other, place) => {
    if (other === node) places.push(place);
  });
  const [place] = places;
  return place !== undefined && places.length === 1 ? { pos: place, node } : null;
}
