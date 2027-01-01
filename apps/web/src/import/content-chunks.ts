import type { JSONContent } from '@tiptap/core';
import type { EditorNode } from '@notnote/editor';

/** Text nodes longer than this are cut into pieces before they reach Yjs. */
const TEXT_CHUNK_CHARS = 64 * 1024;
/** Children of one list or table before it is split into sibling nodes. */
const MAX_NODE_CHILDREN = 2_000;

export function toJsonContent(node: EditorNode): JSONContent {
  return {
    type: node.type,
    ...(node.text === undefined ? {} : { text: node.text }),
    ...(node.attrs === undefined ? {} : { attrs: { ...node.attrs } }),
    ...(node.marks === undefined || node.marks.length === 0
      ? {}
      : {
          marks: node.marks.map((mark) => ({
            type: mark.type,
            ...(mark.attrs === undefined ? {} : { attrs: { ...mark.attrs } }),
          })),
        }),
    ...(node.content === undefined ? {} : { content: node.content.map(toJsonContent) }),
  };
}

/** Splits a long text node into consecutive pieces that keep its marks and place. */
function splitText(node: EditorNode): EditorNode[] {
  if (node.text === undefined || node.text.length <= TEXT_CHUNK_CHARS) return [node];
  const pieces: EditorNode[] = [];
  let start = 0;
  while (start < node.text.length) {
    let end = Math.min(node.text.length, start + TEXT_CHUNK_CHARS);
    const last = node.text.charCodeAt(end - 1);
    // Half of a surrogate pair cannot be written as UTF-8, so the character would be lost.
    if (last >= 0xd800 && last <= 0xdbff && end < node.text.length) end -= 1;
    pieces.push({ ...node, text: node.text.slice(start, end) });
    start = end;
  }
  return pieces;
}

/** Splits a list or table with many children into sibling nodes of the same type. */
function splitChildren(node: EditorNode): EditorNode[] {
  const children = node.content;
  if (children === undefined || children.length <= MAX_NODE_CHILDREN) return [node];
  if (node.type !== 'bulletList' && node.type !== 'orderedList' && node.type !== 'taskList') {
    if (node.type !== 'table') return [node];
  }
  const parts: EditorNode[] = [];
  for (let start = 0; start < children.length; start += MAX_NODE_CHILDREN) {
    parts.push({ ...node, content: children.slice(start, start + MAX_NODE_CHILDREN) });
  }
  return parts;
}

export function prepareContent(nodes: readonly EditorNode[]): EditorNode[] {
  const prepared: EditorNode[] = [];
  for (const node of nodes) {
    if (node.text !== undefined) {
      prepared.push(...splitText(node));
      continue;
    }
    const withChildren =
      node.content === undefined ? node : { ...node, content: prepareContent(node.content) };
    prepared.push(...splitChildren(withChildren));
  }
  return prepared;
}

export interface Measure {
  /** Estimated UTF-8 bytes of the node and its children. */
  readonly weight: number;
  /** The most children any node in the subtree has. */
  readonly maxChildren: number;
}

export function measureOf(node: EditorNode, cache: WeakMap<EditorNode, Measure>): Measure {
  const cached = cache.get(node);
  if (cached !== undefined) return cached;
  let weight = 32 + (node.text === undefined ? 0 : node.text.length * 3);
  if (node.attrs !== undefined) weight += JSON.stringify(node.attrs).length;
  if (node.marks !== undefined) weight += JSON.stringify(node.marks).length;
  let maxChildren = node.content?.length ?? 0;
  for (const child of node.content ?? []) {
    const measure = measureOf(child, cache);
    weight += measure.weight;
    maxChildren = Math.max(maxChildren, measure.maxChildren);
  }
  const measure = { weight, maxChildren };
  cache.set(node, measure);
  return measure;
}
