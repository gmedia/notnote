import * as Y from 'yjs';
import type { Editor, JSONContent } from '@tiptap/core';
import type { EditorNode } from '@notnote/editor';
import { encodeVisibleState } from '../safe-update.js';
import { splitUpdate } from '../split-update.js';
import { measureOf, prepareContent, toJsonContent } from './content-chunks.js';
import type { Measure } from './content-chunks.js';

/** Children in one insert call; y-prosemirror spreads a node's children as call arguments. */
const MAX_BATCH_CHILDREN = 10_000;
/** Smallest JSON weight of one insert batch, in estimated UTF-8 bytes. */
const MIN_BATCH_BYTES = 512 * 1024;
/** The length of a Yjs update that holds no change. */
const EMPTY_UPDATE_BYTES = 2;

interface Frame {
  readonly node: EditorNode;
  /** The index of the next child to insert. */
  next: number;
  /** The ProseMirror position at the end of this node's content. */
  end: number;
}

interface BuildState {
  readonly editor: Editor;
  readonly ydoc: Y.Doc;
  readonly maxBytes: number;
  readonly maxParts: number;
  readonly batchBytes: number;
  readonly measures: WeakMap<EditorNode, Measure>;
  readonly frames: Frame[];
  readonly parts: Uint8Array[];
  vector: Uint8Array;
}

function isSmall(state: BuildState, node: EditorNode): boolean {
  const measure = measureOf(node, state.measures);
  return measure.weight <= state.batchBytes && measure.maxChildren <= MAX_BATCH_CHILDREN;
}

/** Adds the size of an inserted node to the open frames that contain it. */
function growFrames(state: BuildState, size: number): void {
  for (const frame of state.frames) frame.end += size;
}

function recordDelta(state: BuildState): boolean {
  const delta = encodeVisibleState(state.ydoc, state.vector);
  state.vector = Y.encodeStateVector(state.ydoc);
  if (delta.byteLength <= EMPTY_UPDATE_BYTES) return true;
  const remaining = state.maxParts - state.parts.length;
  if (remaining <= 0) return false;
  const split = splitUpdate(delta, state.maxBytes, remaining);
  if (split === null) return false;
  state.parts.push(...split);
  return state.parts.length <= state.maxParts;
}

/** Takes the longest run of small siblings that fits one insert call. */
function nextBatch(state: BuildState, children: readonly EditorNode[], from: number): number {
  let end = from;
  let weight = 0;
  while (end < children.length) {
    const child = children[end];
    if (child === undefined || !isSmall(state, child)) break;
    const next = weight + measureOf(child, state.measures).weight;
    if (end > from && (next > state.batchBytes || end - from >= MAX_BATCH_CHILDREN)) break;
    weight = next;
    end += 1;
  }
  return end;
}

function insertBatch(state: BuildState, pos: number, nodes: readonly EditorNode[]): boolean {
  const before = state.editor.state.doc.content.size;
  state.editor.commands.insertContentAt(pos, nodes.map(toJsonContent));
  const size = state.editor.state.doc.content.size - before;
  if (size > 0) growFrames(state, size);
  return recordDelta(state);
}

/** A node with its first child, and that child with its first child, down to a leaf. */
function skeletonChain(node: EditorNode): EditorNode[] {
  const chain: EditorNode[] = [node];
  let current = node;
  for (;;) {
    const first = current.content?.[0];
    if (first === undefined) return chain;
    chain.push(first);
    current = first;
  }
}

function skeletonJson(chain: readonly EditorNode[]): JSONContent {
  let json: JSONContent = { type: 'doc', content: [] };
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const node = chain[index];
    if (node === undefined) continue;
    const base = toJsonContent(node);
    json = index === chain.length - 1 ? base : { ...base, content: [json] };
  }
  return json;
}

/**
 * Inserts the first child chain of a node that is too large for one insert call, and opens a
 * frame for every node in the chain so the remaining children can be appended in batches.
 */
function insertSkeleton(
  state: BuildState,
  node: EditorNode,
  pos: number,
  replace: boolean,
): boolean {
  const chain = skeletonChain(node);
  const json = skeletonJson(chain);
  const before = state.editor.state.doc.content.size;
  if (replace) state.editor.commands.setContent({ type: 'doc', content: [json] });
  else state.editor.commands.insertContentAt(pos, json);
  const size = state.editor.state.doc.content.size - before;
  growFrames(state, size);
  let start = pos;
  for (let index = 0; index < chain.length - 1; index += 1) {
    const current = chain[index];
    if (current === undefined) continue;
    const inserted = state.editor.state.doc.nodeAt(start);
    state.frames.push({ node: current, next: 1, end: start + (inserted?.nodeSize ?? 0) - 1 });
    start += 1;
  }
  return recordDelta(state);
}

/** Appends the remaining children of every open frame, depth first, in batches. */
function fillFrames(state: BuildState): boolean {
  while (state.frames.length > 0) {
    const frame = state.frames[state.frames.length - 1];
    if (frame === undefined) break;
    const children = frame.node.content ?? [];
    if (frame.next >= children.length) {
      state.frames.pop();
      continue;
    }
    const batchEnd = nextBatch(state, children, frame.next);
    if (batchEnd > frame.next) {
      if (!insertBatch(state, frame.end, children.slice(frame.next, batchEnd))) return false;
      frame.next = batchEnd;
      continue;
    }
    const child = children[frame.next];
    if (child === undefined) {
      frame.next += 1;
      continue;
    }
    frame.next += 1;
    if (!insertSkeleton(state, child, frame.end, false)) return false;
  }
  return true;
}

function buildDocument(state: BuildState, content: readonly EditorNode[]): boolean {
  let index = 0;
  let empty = true;
  while (index < content.length) {
    const batchEnd = nextBatch(state, content, index);
    if (batchEnd > index) {
      const nodes = content.slice(index, batchEnd);
      if (empty) {
        state.editor.commands.setContent({ type: 'doc', content: nodes.map(toJsonContent) });
        empty = false;
        if (!recordDelta(state)) return false;
      } else if (!insertBatch(state, state.editor.state.doc.content.size, nodes)) {
        return false;
      }
      index = batchEnd;
      continue;
    }
    const node = content[index];
    if (node === undefined) break;
    index += 1;
    const pos = empty ? 0 : state.editor.state.doc.content.size;
    if (!insertSkeleton(state, node, pos, empty)) return false;
    empty = false;
    if (!fillFrames(state)) return false;
  }
  return true;
}

export interface PageBuildOptions {
  readonly editor: Editor;
  readonly ydoc: Y.Doc;
  readonly content: readonly EditorNode[];
  readonly maxBytes: number;
  readonly maxParts: number;
  readonly vector: Uint8Array;
}

/**
 * Writes `content` into the editor's document in batches, encoding the changes of each batch as an
 * update. Long text nodes are cut into pieces and large lists, tables and paragraphs are inserted
 * in batches, so one insert call and one encoded update stay within the API limit.
 */
export function buildPageUpdates(options: PageBuildOptions): readonly Uint8Array[] | null {
  const { editor, ydoc, maxBytes, maxParts, vector } = options;
  const content = prepareContent(options.content);
  const measures = new WeakMap<EditorNode, Measure>();
  let totalWeight = 0;
  for (const node of content) totalWeight += measureOf(node, measures).weight;
  const batchBytes = Math.max(
    1,
    Math.min(maxBytes, Math.max(Math.ceil(totalWeight / maxParts), MIN_BATCH_BYTES)),
  );
  const state: BuildState = {
    editor,
    ydoc,
    maxBytes,
    maxParts,
    batchBytes,
    measures,
    frames: [],
    parts: [],
    vector,
  };
  if (content.length === 0) {
    editor.commands.setContent({ type: 'doc', content: [] });
    return recordDelta(state) ? state.parts : null;
  }
  return buildDocument(state, content) ? state.parts : null;
}
