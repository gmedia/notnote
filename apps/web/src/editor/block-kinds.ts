import { Fragment } from '@tiptap/pm/model';
import type { Node as ProseMirrorNode, NodeType, Schema } from '@tiptap/pm/model';
import type { Transform } from '@tiptap/pm/transform';
import { hasLead } from './block-tree.js';
import type { Block } from './block-tree.js';
import { placeBlock, removeBlock } from './block-moves.js';
import type { Payload } from './block-moves.js';

export const BLOCK_KINDS = [
  'paragraph',
  'heading1',
  'heading2',
  'heading3',
  'bulletList',
  'orderedList',
  'taskList',
  'toggle',
  'callout',
  'blockquote',
  'codeBlock',
] as const;

/** What a block with text can be turned into. */
export type BlockKind = (typeof BLOCK_KINDS)[number];

const LIST_ITEMS = { bulletList: 'listItem', orderedList: 'listItem', taskList: 'taskItem' };
const HEADING_LEVELS = { heading1: 1, heading2: 2, heading3: 3 };

function isBlockKind(name: string): name is BlockKind {
  return BLOCK_KINDS.some((kind) => kind === name);
}

export function kindOf(doc: ProseMirrorNode, { pos, node }: Block): BlockKind | null {
  const { name } = node.type;
  if (name === 'heading') {
    const heading = `heading${String(node.attrs['level'])}`;
    return isBlockKind(heading) ? heading : null;
  }
  const own = name === 'listItem' || name === 'taskItem' ? doc.resolve(pos).parent.type.name : name;
  return isBlockKind(own) ? own : null;
}

function nodeType(schema: Schema, name: string): NodeType {
  const type = schema.nodes[name];
  if (type === undefined) throw new Error(`The schema has no node "${name}"`);
  return type;
}

/** Line breaks are nodes in a paragraph, but characters in code. */
function textToInline(schema: Schema, text: string): Fragment {
  const nodes = text
    .split('\n')
    .flatMap((line, index) => [
      ...(index === 0 ? [] : [nodeType(schema, 'hardBreak').create()]),
      ...(line === '' ? [] : [schema.text(line)]),
    ]);
  return Fragment.from(nodes);
}

function inlineToText(content: Fragment): string {
  return content.textBetween(0, content.size, '\n', ({ type, attrs }) => {
    if (type.name === 'hardBreak') return '\n';
    const label: unknown = attrs['label'];
    return typeof label === 'string' ? label : '';
  });
}

function leadOf(node: ProseMirrorNode): Fragment {
  return node.type.spec.code ? textToInline(node.type.schema, node.textContent) : node.content;
}

/** Splits a block into its own text and the blocks inside. Null if it has no text of its own. */
function split(node: ProseMirrorNode): { lead: Fragment; rest: ProseMirrorNode[] } | null {
  if (node.isTextblock) return { lead: leadOf(node), rest: [] };
  if (!hasLead(node)) return null;
  const [first, ...others] = node.children;
  if (first === undefined || !first.isTextblock)
    return { lead: Fragment.empty, rest: node.children.slice() };
  return { lead: leadOf(first), rest: others };
}

export function canTurnInto({ node }: Block): boolean {
  return split(node) !== null;
}

function build(
  schema: Schema,
  kind: BlockKind,
  lead: Fragment,
  rest: ProseMirrorNode[],
): Payload[] {
  const paragraph = nodeType(schema, 'paragraph').create(null, lead);
  const alone = (node: ProseMirrorNode): Payload => ({ node, list: null });
  switch (kind) {
    case 'paragraph':
      return [paragraph, ...rest].map(alone);
    case 'heading1':
    case 'heading2':
    case 'heading3': {
      const level = HEADING_LEVELS[kind];
      return [nodeType(schema, 'heading').create({ level }, lead), ...rest].map(alone);
    }
    case 'codeBlock': {
      const text = inlineToText(lead);
      const code = nodeType(schema, kind).create(null, text === '' ? null : schema.text(text));
      return [code, ...rest].map(alone);
    }
    case 'bulletList':
    case 'orderedList':
    case 'taskList': {
      const node = nodeType(schema, LIST_ITEMS[kind]).create(null, [paragraph, ...rest]);
      return [{ node, list: nodeType(schema, kind).create(null, node) }];
    }
    case 'toggle':
    case 'callout':
    case 'blockquote':
      return [alone(nodeType(schema, kind).create(null, [paragraph, ...rest]))];
  }
}

/**
 * Changes the kind of a block and returns its new position, or null if that is impossible. Blocks
 * inside stay inside, or follow when the new kind cannot contain them.
 */
export function turnInto(tr: Transform, block: Block, kind: BlockKind): number | null {
  const parts = split(block.node);
  if (parts === null) return null;
  if (kindOf(tr.doc, block) === kind) return block.pos;
  let { pos } = block;
  let first: number | null = null;
  for (const payload of build(tr.doc.type.schema, kind, parts.lead, parts.rest)) {
    const done = tr.mapping.maps.length;
    const placed = placeBlock(tr, pos, payload, true);
    first ??= placed;
    pos = tr.mapping.slice(done).map(pos);
  }
  removeBlock(tr, { pos, node: block.node });
  return first;
}
