import { Node, mergeAttributes } from '@tiptap/core';
import type { Extensions, JSONContent } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import * as Y from 'yjs';
import { documentExtensions, documentSchema } from './schema.js';
import { markNameOf } from './schema-guard.js';

/** Stands for a block that this version does not know. Only a page that is read-only has it. */
const UnknownBlock = Node.create({
  name: 'unknownBlock',
  group: 'block',
  content: 'block*',
  addAttributes: () => ({ name: { default: '', rendered: false } }),
  renderHTML: ({ node, HTMLAttributes }) => {
    const label = `Unknown block "${String(node.attrs['name'])}"`;
    const own = { 'data-type': 'unknown', 'data-label': label, class: 'nn-planned' };
    return ['div', mergeAttributes(HTMLAttributes, own), 0];
  },
});

const UnknownInline = Node.create({
  name: 'unknownInline',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes: () => ({ name: { default: '', rendered: false } }),
  renderHTML: ({ node }) => ['span', { class: 'nn-mention' }, `[${String(node.attrs['name'])}]`],
});

/**
 * A reader shows these as their text or as a link. This version may not know everything in the page,
 * so nothing in it may load by itself or open a viewer.
 */
const TEXT_ONLY: ReadonlySet<string> = new Set(['equation', 'video', 'audio', 'pdf']);

export const readableExtensions: Extensions = [
  ...documentExtensions.map((extension) =>
    extension instanceof Node && TEXT_ONLY.has(extension.name)
      ? extension.extend({ addNodeView: () => null })
      : extension,
  ),
  UnknownBlock,
  UnknownInline,
];

function readText(text: Y.XmlText, schema: Schema): JSONContent[] {
  const parts: readonly { insert?: unknown; attributes?: Record<string, unknown> }[] =
    text.toDelta();
  return parts.flatMap(({ insert, attributes = {} }): JSONContent[] => {
    if (typeof insert !== 'string') return [{ type: 'unknownInline', attrs: { name: 'embed' } }];
    const marks = Object.entries(attributes).flatMap(([key, attrs]) => {
      const type = markNameOf(key);
      const isKnown = schema.marks[type] !== undefined && typeof attrs === 'object';
      return isKnown && attrs !== null ? [{ type, attrs: { ...attrs } }] : [];
    });
    return insert === '' ? [] : [{ type: 'text', text: insert, marks }];
  });
}

function isInline({ type = '' }: JSONContent, schema: Schema): boolean {
  return type === 'unknownInline' || schema.nodes[type]?.isInline === true;
}

/** Text of an unknown block gets a paragraph, so that it is shown like other text. */
function toBlocks(nodes: readonly JSONContent[], schema: Schema): JSONContent[] {
  const blocks: JSONContent[] = [];
  let line: JSONContent[] | null = null;
  for (const node of nodes) {
    if (!isInline(node, schema)) {
      line = null;
      blocks.push(node);
    } else if (line === null) {
      line = [node];
      blocks.push({ type: 'paragraph', content: line });
    } else line.push(node);
  }
  return blocks;
}

function readElement(element: Y.XmlElement, schema: Schema): JSONContent {
  const { nodeName } = element;
  const content = readChildren(element, schema);
  if (schema.nodes[nodeName] !== undefined) {
    return { type: nodeName, attrs: element.getAttributes(), content };
  }
  const attrs = { name: nodeName };
  const { parent } = element;
  const isInText =
    parent instanceof Y.XmlElement && schema.nodes[parent.nodeName]?.isTextblock === true;
  if (isInText) return { type: 'unknownInline', attrs };
  return { type: 'unknownBlock', attrs, content: toBlocks(content, schema) };
}

function readChildren(parent: Y.XmlFragment, schema: Schema): JSONContent[] {
  return parent.toArray().flatMap((child): JSONContent[] => {
    if (child instanceof Y.XmlElement) return [readElement(child, schema)];
    return child instanceof Y.XmlText ? readText(child, schema) : [];
  });
}

/**
 * Reads the content of a page for a view that cannot change it. What the schema does not know gets
 * a placeholder with its name and the text in it. The document itself is not touched.
 */
export function readableContent(fragment: Y.XmlFragment, schema = documentSchema()): JSONContent {
  return { type: 'doc', content: toBlocks(readChildren(fragment, schema), schema) };
}
