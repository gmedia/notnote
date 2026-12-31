/**
 * Where a thread belongs in the text, without any mark in the shared document.
 *
 * The API stores `{ id, quote }` as sent. The `id` holds the Yjs IDs of the first and the last quoted
 * character, which stay the same when others write around them, and a fingerprint of the text before
 * and after the quote. Some edits create the characters anew, for example moving a block or turning
 * it into another kind; then the quote is looked up. It only counts where the text beside it on one
 * side is still the same, and only if that is one place, so that a deleted quote does not move to the
 * same word elsewhere.
 */
import type { Node as ProseMirrorNode, Schema } from '@tiptap/pm/model';
import * as Y from 'yjs';
import type { CommentAnchor } from './types.js';

export const MAX_QUOTE_LENGTH = 500;
/** Shorter quotes are found almost anywhere, so they are not looked up by their text. */
const MIN_SEARCHED_QUOTE = 3;
/** How much text beside the quote is remembered, within its block. */
const CONTEXT_LENGTH = 12;
/**
 * How much all lookups by text may cost in one pass of `findAnchors`, roughly in characters read.
 * Anyone who may comment can store quotes that are expensive to search, and every reader's editor
 * searches them again and again, so the cost of a pass must not grow with their number.
 */
const SEARCH_BUDGET = 40_000_000;
/** What one place where a quote may start costs, on top of the length of the quote. */
const CANDIDATE_COST = 32;
/** Only this much of a quote goes to `indexOf`, which then reads the text once, whatever it holds. */
const SEARCHED_PREFIX = 6;

export interface TextRange {
  readonly from: number;
  readonly to: number;
}

/** Where the text of each Yjs text node starts in the ProseMirror document. */
interface TextPlace {
  readonly text: Y.XmlText;
  readonly pos: number;
}

/** Walks the shared document beside the editor, which counts every node in the same way. */
function textPlaces(fragment: Y.XmlFragment, schema: Schema): TextPlace[] {
  const places: TextPlace[] = [];
  const walk = (parent: Y.XmlFragment, start: number): number => {
    let pos = start;
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlText) {
        places.push({ text: child, pos });
        pos += child.length;
      } else if (child instanceof Y.XmlElement) {
        const isLeaf = schema.nodes[child.nodeName]?.isLeaf === true;
        pos = isLeaf ? pos + 1 : walk(child, pos + 1) + 1;
      }
    }
    return pos;
  };
  walk(fragment, 0);
  return places;
}

interface ItemId {
  readonly client: number;
  readonly clock: number;
}

const ID_PATTERN = /^p1(_[0-9a-z]+){6}$/;

export interface AnchorId {
  readonly first: ItemId;
  readonly last: ItemId;
  readonly before: number;
  readonly after: number;
}

export function encodeAnchorId({ first, last, before, after }: AnchorId): string {
  const values = [first.client, first.clock, last.client, last.clock, before, after];
  return `p1_${values.map((value) => value.toString(36)).join('_')}`;
}

export function decodeAnchorId(id: string): AnchorId | null {
  if (!ID_PATTERN.test(id)) return null;
  const values = id
    .split('_')
    .slice(1)
    .map((value) => Number.parseInt(value, 36)) as [number, number, number, number, number, number];
  if (!values.every(Number.isSafeInteger)) return null;
  const [client, clock, lastClient, lastClock, before, after] = values;
  return {
    first: { client, clock },
    last: { client: lastClient, clock: lastClock },
    before,
    after,
  };
}

/** FNV-1a; `0` stands for no text, at the start or the end of a block. */
function fingerprint(text: string): number {
  if (text === '') return 0;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return hash >>> 0 || 1;
}

/** The fingerprints of the text beside `text.slice(start, end)`, within its blocks. */
function contextOf(text: string, start: number, end: number) {
  const before = text.slice(Math.max(start - CONTEXT_LENGTH, 0), start);
  const after = text.slice(end, end + CONTEXT_LENGTH);
  return {
    before: fingerprint(before.slice(before.lastIndexOf('\n') + 1)),
    after: fingerprint(after.split('\n', 1)[0] ?? ''),
  };
}

/** Cuts at the limit of the API without leaving half of a surrogate pair. */
function limitQuote(text: string): string {
  const cut = text.replaceAll('\u0000', '').slice(0, MAX_QUOTE_LENGTH);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** The text of the document with the place of every character; blocks are separated by a newline. */
function flatText(doc: ProseMirrorNode, from = 0, to = doc.content.size) {
  let text = '';
  const positions: number[] = [];
  let isNewBlock = false;
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.isTextblock) isNewBlock = text !== '';
    if (!node.isText && !(node.isLeaf && node.isInline)) return true;
    if (isNewBlock) {
      text += '\n';
      positions.push(pos);
      isNewBlock = false;
    }
    const start = Math.max(pos, from);
    const end = Math.min(pos + node.nodeSize, to);
    for (let at = start; at < end; at += 1) {
      text += node.isText ? (node.text?.[at - pos] ?? '') : '\n';
      positions.push(at);
    }
    return true;
  });
  return { text, positions };
}

/** The anchor for the selected text, or null if the selection has no text. */
export function createAnchor(
  doc: ProseMirrorNode,
  fragment: Y.XmlFragment,
  { from, to }: TextRange,
): CommentAnchor | null {
  const selected = flatText(doc, from, to);
  const quote = limitQuote(selected.text.trim());
  if (quote === '') return null;
  const isInText = (pos: number): boolean => doc.nodeAt(pos)?.isText === true;
  const chars = selected.positions.filter(isInText);
  const firstPos = chars[0];
  const lastPos = chars.at(-1);
  if (firstPos === undefined || lastPos === undefined) return null;
  const places = textPlaces(fragment, doc.type.schema);
  const idAt = (pos: number, assoc: 0 | -1): ItemId | null => {
    const place = places.find(
      (candidate) => pos >= candidate.pos && pos < candidate.pos + candidate.text.length,
    );
    if (place === undefined) return null;
    const offset = pos - place.pos + (assoc === 0 ? 0 : 1);
    return Y.createRelativePositionFromTypeIndex(place.text, offset, assoc).item;
  };
  const first = idAt(firstPos, 0);
  const last = idAt(lastPos, -1);
  if (first === null || last === null) return null;
  const whole = flatText(doc);
  const leading = selected.text.length - selected.text.trimStart().length;
  // The break before a block has the place of its first character, so the last one is taken.
  const start = whole.positions.lastIndexOf(selected.positions[leading] ?? -1);
  const context = contextOf(whole.text, start, start + quote.length);
  return { id: encodeAnchorId({ first, last, ...context }), quote };
}

/** Returns `null` as well when the budget ends before it is known that there is only one place. */
function findByQuote(
  flat: ReturnType<typeof flatText>,
  quote: string,
  id: AnchorId,
  budget: { left: number },
): TextRange | null {
  if (quote.trim().length < MIN_SEARCHED_QUOTE || budget.left <= 0) return null;
  budget.left -= flat.text.length;
  const prefix = quote.slice(0, SEARCHED_PREFIX);
  const places: number[] = [];
  for (let at = flat.text.indexOf(prefix); at >= 0; at = flat.text.indexOf(prefix, at + 1)) {
    budget.left -= CANDIDATE_COST + quote.length;
    if (budget.left < 0) return null;
    if (!flat.text.startsWith(quote, at)) continue;
    const { before, after } = contextOf(flat.text, at, at + quote.length);
    const isSame =
      id.before === 0 && id.after === 0
        ? before === 0 && after === 0
        : (id.before !== 0 && before === id.before) || (id.after !== 0 && after === id.after);
    if (!isSame) continue;
    // A second place makes the quote ambiguous, whatever follows.
    if (places.push(at) > 1) return null;
  }
  const [at] = places;
  if (at === undefined) return null;
  const from = flat.positions[at];
  const last = flat.positions[at + quote.length - 1];
  return from === undefined || last === undefined ? null : { from, to: last + 1 };
}

/** The range of each anchor that is still in the text. */
export function findAnchors(
  doc: ProseMirrorNode,
  fragment: Y.XmlFragment,
  anchors: ReadonlyMap<string, CommentAnchor>,
): Map<string, TextRange> {
  const found = new Map<string, TextRange>();
  const ydoc = fragment.doc;
  if (ydoc === null || anchors.size === 0) return found;
  const places = new Map<unknown, number>(
    textPlaces(fragment, doc.type.schema).map(({ text, pos }) => [text, pos]),
  );
  const resolve = (item: ItemId, assoc: 0 | -1): number | null => {
    const relative = Y.createRelativePositionFromJSON({ item, assoc });
    const absolute = Y.createAbsolutePositionFromRelativePosition(relative, ydoc);
    if (absolute === null) return null;
    const start = places.get(absolute.type);
    return start === undefined ? null : start + absolute.index;
  };
  let flat: ReturnType<typeof flatText> | undefined;
  const budget = { left: SEARCH_BUDGET };
  /** Threads on the same words with the same neighbours are looked up once. */
  const searched = new Map<string, TextRange | null>();
  for (const [threadId, anchor] of anchors) {
    const ids = decodeAnchorId(anchor.id);
    // An ID that this version did not write says nothing about where the quote was.
    if (ids === null) continue;
    const from = resolve(ids.first, 0);
    const to = resolve(ids.last, -1);
    if (from !== null && to !== null && from < to && to <= doc.content.size) {
      found.set(threadId, { from, to });
      continue;
    }
    const key = JSON.stringify([anchor.quote, ids.before, ids.after]);
    let match = searched.get(key);
    if (match === undefined) {
      flat ??= flatText(doc);
      match = findByQuote(flat, anchor.quote, ids, budget);
      searched.set(key, match);
    }
    if (match !== null) found.set(threadId, match);
  }
  return found;
}
