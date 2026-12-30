import type { EditorNode } from './blocks-document.js';
import {
  commonEnds,
  commonPairs,
  longestChain,
  shareOf,
  uniquePairs,
} from './compare-sequences.js';
import type { Pair, Work } from './compare-sequences.js';
import { compareTexts, createWordReader } from './compare-texts.js';
import type { SharedText, TextPart } from './compare-texts.js';
import {
  TEXT_BLOCKS,
  hasInlineNode,
  isInline,
  isKnownBlock,
  readDocument,
  readMark,
  readNode,
} from './document-blocks.js';
import { wholeNumber } from './document-text.js';

export const BLOCK_STATES = ['same', 'added', 'removed', 'changed', 'moved'] as const;
export type BlockState = (typeof BLOCK_STATES)[number];

/**
 * What is different in a block. `marks` are those of text that is still there. `content` is what is
 * not text, such as a mention, and everything in an unknown node.
 */
export const BLOCK_CHANGES = ['type', 'attributes', 'marks', 'text', 'content'] as const;
export type BlockChange = (typeof BLOCK_CHANGES)[number];

export interface CompareOptions {
  /** About how many blocks and words are compared with each other. 40,000,000 if not given. */
  readonly maxWork?: number;
}

export interface BlockPlace {
  /** The node of the document itself, not a copy. */
  readonly node: EditorNode;
  /** The position in the `content` of each node from the document to this one. */
  readonly path: readonly number[];
}

export interface ComparedBlock {
  readonly state: BlockState;
  /** How many blocks are around it, in the document after if it is there. */
  readonly depth: number;
  /** Null for an added block. */
  readonly before: BlockPlace | null;
  /** Null for a removed block. */
  readonly after: BlockPlace | null;
  /** Only a changed block has these. */
  readonly changes: readonly BlockChange[];
  /** The text of a changed text block by word. Empty for every other block. */
  readonly parts: readonly TextPart[];
}

export interface DocumentComparison {
  /** All blocks in the order of the document after. Removed blocks are where they were. */
  readonly blocks: readonly ComparedBlock[];
  readonly counts: Readonly<Record<BlockState, number>>;
  /** What is different in the document node itself, which is not a block. */
  readonly documentChanges: readonly BlockChange[];
  readonly isSame: boolean;
  /**
   * Whether the documents were too much work to look for the best result. It is still correct, but
   * can have a block as removed and added that is only changed, or a text with too few same parts.
   */
  readonly isCoarse: boolean;
}

interface TextRun {
  readonly end: number;
  readonly marks: string;
}

/** The content of a text block, or everything in an unknown node. */
interface InlineContent {
  readonly text: string;
  /** Neighboring text with the same marks is one run. */
  readonly runs: readonly TextRun[];
  /** Nodes that are not text, with their position in the text. */
  readonly nodes: readonly { readonly type: string; readonly at: number; readonly json: string }[];
  /** All of it, to compare with another one. */
  readonly json: string;
}

interface Block extends BlockPlace {
  /** Only blocks of the same kind can be versions of each other. */
  readonly kind: string;
  readonly attributes: string;
  readonly marks: string;
  readonly inline: InlineContent | null;
  readonly isText: boolean;
  /** Everything but the blocks in it. */
  readonly own: string;
  /** Equal for two blocks when all in them is equal. */
  readonly id: number;
  readonly children: readonly Block[];
  /** Whether it is an empty text block, or only has these. There is nothing to recognize it by. */
  readonly isBlank: boolean;
  words: readonly string[] | null;
  sketch: readonly number[] | null;
  /** The same block in the other document. */
  match: Block | null;
  isMoved: boolean;
}

interface BlockTree {
  readonly root: Block;
  /** In the order of the page. */
  readonly blocks: readonly Block[];
}

const DEFAULT_WORK = 40_000_000;

/** Blocks around a block. What is deeper is compared as a whole, like an unknown node. */
const MAX_DEPTH = 200;

/** How many hashes stand for the words of a block. */
const SKETCH_SIZE = 32;

/** The part of the words that two versions of a block share at least. */
const MIN_SIMILARITY = 1 / 3;
const BLANK_SIMILARITY = 0.05;

/** A word in more blocks than this does not help to find one. */
const MAX_WORD_BLOCKS = 4;

/** How many blocks after the last pair can be the next one. */
const NEAR_BLOCKS = 8;

/** Blank blocks are everywhere, so they are only used at the end. */
const CUTS = ['equal', 'similar', 'equal or blank'] as const;

const KINDS: ReadonlyMap<string, string> = new Map([
  ['paragraph', 'text'],
  ['heading', 'text'],
  ['codeBlock', 'text'],
  ['bulletList', 'list'],
  ['orderedList', 'list'],
  ['taskList', 'list'],
  ['listItem', 'item'],
  ['taskItem', 'item'],
  ['toggle', 'box'],
  ['callout', 'box'],
  ['blockquote', 'box'],
  ['tableHeader', 'cell'],
  ['tableCell', 'cell'],
]);

/**
 * Compares two versions of a TipTap document block by block.
 *
 * - Blocks have no IDs, so they are matched by what is in them. A block with other text is the same
 *   block when a third of the words are the same or nothing else is in its place.
 * - A list, toggle, callout, table or other block with blocks is only `changed` when it is
 *   different itself. The blocks in it have their own entries.
 * - The blocks in a moved block are `same`, because they are still in their place in it.
 * - The order of keys and marks and how a text is cut into nodes do not matter.
 * - An unknown node is one block with all that is in it.
 *
 * Throws `invalid_document` for the same values as `documentToBlocks`.
 */
export function compareDocuments(
  before: unknown,
  after: unknown,
  options: CompareOptions = {},
): DocumentComparison {
  const maxWork = wholeNumber(options.maxWork, DEFAULT_WORK, 0, Infinity);
  const work: Work = { left: maxWork, isCoarse: false };
  const ids = new Map<string, number>();
  const old = readTree(before, ids, work);
  const current = readTree(after, ids, work);
  // Always in the same order, so that swapped documents have the same result.
  const isSwapped = isAfter(old, current);
  const wordsOf = createBlockReader();
  if (isSwapped) matchTrees(current, old, wordsOf, work);
  else matchTrees(old, current, wordsOf, work);

  const blocks: ComparedBlock[] = [];
  const counts = { same: 0, added: 0, removed: 0, changed: 0, moved: 0 };
  const add = (from: Block | null, to: Block | null): void => {
    let state: BlockState = to === null ? 'removed' : from === null ? 'added' : 'same';
    let changes: readonly BlockChange[] = [];
    let parts: readonly TextPart[] = [];
    if (from !== null && to !== null) {
      if (to.isMoved) state = 'moved';
      else if (from.own !== to.own) {
        state = 'changed';
        const text = from.isText
          ? compareTexts(wordsOf(from), wordsOf(to), isSwapped, work)
          : { parts: [], shared: [] };
        changes = changesOf(from, to, text.shared);
        parts = text.parts;
      }
    }
    counts[state] += 1;
    blocks.push({
      state,
      depth: ((to ?? from)?.path.length ?? 1) - 1,
      before: from === null ? null : { node: from.node, path: from.path },
      after: to === null ? null : { node: to.node, path: to.path },
      changes,
      parts,
    });
    addAll(from?.children ?? [], to?.children ?? []);
  };
  const addAll = (from: readonly Block[], to: readonly Block[]): void => {
    let next = 0;
    const addRemoved = (): void => {
      for (let block = from[next]; block !== undefined; block = from[next]) {
        if (block.match !== null && !block.isMoved) return;
        if (block.match === null) add(block, null);
        next += 1;
      }
    };
    for (const block of to) {
      addRemoved();
      add(block.match, block);
      if (block.match !== null && !block.isMoved) next += 1;
    }
    addRemoved();
  };
  addAll(old.root.children, current.root.children);

  const documentChanges = changesOf(old.root, current.root, []);
  const isSame = counts.same === blocks.length && documentChanges.length === 0;
  return { blocks, counts, documentChanges, isSame, isCoarse: work.isCoarse };
}

function readTree(document: unknown, ids: Map<string, number>, work: Work): BlockTree {
  readDocument(document);
  const readBlock = (value: unknown, nextToText: boolean, path: readonly number[]): Block => {
    const source = readNode(value);
    const { type, content } = source;
    const isRoot = path.length === 0;
    const isText = !isRoot && (TEXT_BLOCKS.has(type) || isInline(source, nextToText));
    const isTooDeep = path.length > MAX_DEPTH && content.length > 0;
    const isKnown = isRoot || (isKnownBlock(source) && !isTooDeep);
    if (isTooDeep && !isText && isKnownBlock(source)) work.isCoarse = true;

    const node = value as EditorNode;
    const attributes = isKnown || isText ? jsonOf(source.attrs) : jsonOf(node.attrs);
    const marks = isKnown || isText ? marksOf(source.marks) : jsonOf(node.marks);
    let inline: InlineContent | null = null;
    let rest = '';
    if (isText) {
      inline = readInline(TEXT_BLOCKS.has(type) ? content : [value]);
      rest = inline.json;
    } else if (!isKnown) {
      inline = readInline([value]);
      const { type: _type, attrs: _attrs, marks: _marks, ...others } = node;
      rest = jsonOf(others);
    }
    const kind = isText || isKnown ? (KINDS.get(type) ?? type) : `unknown ${type}`;
    const children: Block[] = [];
    if (isKnown && !isText) {
      const hasText = hasInlineNode(content);
      content.forEach((child, index) => children.push(readBlock(child, hasText, [...path, index])));
    }

    // A line break is never in JSON, so it separates.
    const own = [JSON.stringify(kind), JSON.stringify(type), attributes, marks, rest].join('\n');
    const key = `${own}\n${children.map((child) => child.id).join(' ')}`;
    const id = ids.get(key) ?? ids.size;
    ids.set(key, id);
    const isBlank = isText
      ? inline?.text === '' && inline.nodes.length === 0
      : children.length > 0 && children.every((child) => child.isBlank);
    return {
      node,
      path,
      kind,
      attributes,
      marks,
      inline,
      isText,
      own,
      id,
      children,
      isBlank,
      words: null,
      sketch: null,
      match: null,
      isMoved: false,
    };
  };
  const root = readBlock(document, false, []);
  const blocks: Block[] = [];
  const addAll = (children: readonly Block[]): void => {
    for (const block of children) {
      blocks.push(block);
      addAll(block.children);
    }
  };
  addAll(root.children);
  return { root, blocks };
}

/** Reads all nodes, because every one must be valid. A stack replaces recursion. */
function readInline(nodes: readonly unknown[]): InlineContent {
  let text = '';
  const runs: { end: number; marks: string }[] = [];
  const others: { type: string; at: number; json: string }[] = [];
  const details: string[] = [];
  const stack = [...nodes].reverse();
  while (stack.length > 0) {
    const node = readNode(stack.pop());
    const { type, attrs, content } = node;
    const marks = marksOf(node.marks);
    if (type !== 'text') {
      const json = `${JSON.stringify(type)}${jsonOf(attrs)}${content.length}`;
      others.push({ type, at: text.length, json });
      details.push(`${text.length}${json}${marks}`);
    }
    const added = type === 'hardBreak' ? '\n' : node.text;
    if (added !== '') {
      text += added;
      const last = runs.at(-1);
      if (last?.marks === marks) last.end = text.length;
      else runs.push({ end: text.length, marks });
    }
    for (let index = content.length - 1; index >= 0; index -= 1) stack.push(content[index]);
  }
  const formats = runs.map(({ end, marks }) => `${end}${marks}`);
  return { text, runs, nodes: others, json: [JSON.stringify(text), ...formats, ...details].join() };
}

function marksOf(marks: readonly unknown[]): string {
  if (marks.length === 0) return '[]';
  const texts = marks.map((value) => {
    const { type, attrs } = readMark(value);
    return `${JSON.stringify(type)}${jsonOf(attrs ?? {})}`;
  });
  return `[${texts.sort().join()}]`;
}

/** JSON with sorted keys. A stack replaces recursion, because an unknown node can be deep. */
function jsonOf(value: unknown): string {
  let json = '';
  const stack: { readonly text: string; readonly value?: unknown }[] = [{ text: '', value }];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    json += next.text;
    const { value: item } = next;
    if (typeof item !== 'object' || item === null) {
      if ('value' in next) json += typeof item === 'bigint' ? item : (JSON.stringify(item) ?? null);
    } else if (Array.isArray(item)) {
      json += '[';
      stack.push({ text: ']' });
      for (let index = item.length - 1; index >= 0; index -= 1) {
        stack.push({ text: index === 0 ? '' : ',', value: item[index] });
      }
    } else {
      json += '{';
      stack.push({ text: '}' });
      const entries = Object.entries(item).filter((entry) => entry[1] !== undefined);
      entries.sort(([left], [right]) => (left < right ? 1 : -1));
      for (const [key, child] of entries) {
        stack.push({ text: `${JSON.stringify(key)}:`, value: child }, { text: ',' });
      }
      if (entries.length > 0) stack.pop();
    }
  }
  return json;
}

/** An order of all documents that are different. */
function isAfter({ blocks }: BlockTree, { blocks: others }: BlockTree): boolean {
  for (const [index, block] of blocks.entries()) {
    const other = others[index];
    if (other === undefined) return true;
    if (block.path.length !== other.path.length) return block.path.length > other.path.length;
    if (block.own !== other.own) return block.own > other.own;
  }
  return false;
}

function createBlockReader(): (block: Block) => readonly string[] {
  const readWords = createWordReader();
  return (block) => (block.words ??= readWords(block.inline?.text ?? ''));
}

/** Sets `match` and `isMoved` in all blocks that are in both documents. */
function matchTrees(
  first: BlockTree,
  second: BlockTree,
  wordsOf: (block: Block) => readonly string[],
  work: Work,
): void {
  /** Blocks that each document has once, so that they are the same block wherever they are. */
  const inBoth = new Map<number, Block>();
  const [ids, otherIds] = [first, second].map(({ blocks }) => blocks.map(({ id }) => id));
  for (const [x, y] of uniquePairs(ids ?? [], otherIds ?? [])) {
    const other = second.blocks[y];
    if (first.blocks[x]?.isBlank === false && other !== undefined) inBoth.set(other.id, other);
  }

  /** The smallest hashes of the words. Two blocks with the same words have the same ones. */
  const sketchOf = (block: Block): readonly number[] => {
    if (block.sketch === null) {
      const hashes = new Set(block.children.flatMap(sketchOf));
      for (const word of wordsOf(block)) if (word.trim() !== '') hashes.add(hashOf(word));
      if (!block.isText) {
        for (const [name, value] of Object.entries(readNode(block.node).attrs)) {
          if (value !== null) hashes.add(hashOf(`${name}:${jsonOf(value)}`));
        }
      }
      block.sketch = [...hashes].sort((x, y) => x - y).slice(0, SKETCH_SIZE);
    }
    return block.sketch;
  };
  /** From 0 for blocks that are not versions of each other to 1. */
  const similarityOf = (x: Block, y: Block): number => {
    if (x.kind !== y.kind) return 0;
    if (x.isBlank && y.isBlank) return BLANK_SIMILARITY;
    const similarity = sharedPart(sketchOf(x), sketchOf(y));
    if (similarity < MIN_SIMILARITY) return 0;
    return x.node.type === y.node.type ? similarity : similarity * 0.9;
  };

  const match = (x: Block, y: Block): void => {
    x.match = y;
    y.match = x;
    if (x.id !== y.id) matchAll(x.children, y.children);
    else x.children.forEach((child, index) => match(child, y.children[index] ?? child));
  };
  /** Matches the blocks of the pairs, and calls `onGap` with those between them. */
  const matchPairs = (
    blocks: readonly Block[],
    others: readonly Block[],
    pairs: readonly Pair[],
    onGap: (blocks: readonly Block[], others: readonly Block[]) => void,
  ): void => {
    let [x, y] = [0, 0];
    for (const [nextX, nextY] of [...pairs, [blocks.length, others.length] as const]) {
      if (nextX > x && nextY > y) onGap(blocks.slice(x, nextX), others.slice(y, nextY));
      const [block, other] = [blocks[nextX], others[nextY]];
      if (block !== undefined && other !== undefined) match(block, other);
      [x, y] = [nextX + 1, nextY + 1];
    }
  };
  const matchAll = (blocks: readonly Block[], others: readonly Block[]): void => {
    const [ids, otherIds] = [blocks.map(({ id }) => id), others.map(({ id }) => id)];
    const { start, end } = commonEnds(ids, otherIds);
    const pairs: Pair[] = [];
    for (let index = 0; index < start; index += 1) pairs.push([index, index]);
    // A block that is there more than once does not say where the others belong.
    const middle = uniquePairs(ids, otherIds).filter(
      ([x]) => x >= start && x < ids.length - end && inBoth.has(ids[x] ?? -1),
    );
    for (const pair of longestChain(middle)) pairs.push(pair);
    for (let index = end; index > 0; index -= 1) {
      pairs.push([blocks.length - index, others.length - index]);
    }
    matchPairs(blocks, others, pairs, (gap, otherGap) => {
      const isFree = ({ id }: Block): boolean => !inBoth.has(id);
      matchSimilar(gap.filter(isFree), otherGap.filter(isFree), 0);
    });
  };
  /** Cuts lists that are too large into smaller ones, in a few ways one after another. */
  const matchSimilar = (blocks: readonly Block[], others: readonly Block[], step: number): void => {
    if (blocks.length === 0 || others.length === 0) return;
    const cost = blocks.length * others.length * SKETCH_SIZE;
    if (cost <= shareOf(work)) {
      work.left -= cost;
      matchPairs(blocks, others, bestPairs(blocks, others, similarityOf), matchPlaces);
      return;
    }
    work.isCoarse = true;
    const cut = CUTS[step];
    if (cut === undefined) {
      matchPlaces(blocks, others);
      return;
    }
    const idOf = ({ id, isBlank }: Block, blank: number): number =>
      isBlank && cut === 'equal' ? blank : id;
    const pairs =
      cut === 'similar'
        ? nearPairs(blocks, others, sketchOf, similarityOf, work)
        : commonPairs(
            blocks.map((block) => idOf(block, -1)),
            others.map((block) => idOf(block, -2)),
            work,
          );
    matchPairs(blocks, others, pairs, (gap, otherGap) => matchSimilar(gap, otherGap, step + 1));
  };
  /** Matches different blocks when nothing else can be in their place, such as a cell in a row. */
  const matchPlaces = (blocks: readonly Block[], others: readonly Block[]): void => {
    if (blocks.length !== others.length) return;
    const isSamePlace = blocks.every((block, index) => {
      const other = others[index];
      if (block.kind !== other?.kind) return false;
      return block.kind === 'cell' || (blocks.length === 1 && block.node.type === other.node.type);
    });
    if (!isSamePlace) return;
    blocks.forEach((block, index) => {
      const other = others[index];
      if (other !== undefined) match(block, other);
    });
  };

  match(first.root, second.root);
  // A block comes before the blocks in it, so these are matched with it.
  for (const block of first.blocks) {
    const other = inBoth.get(block.id);
    if (block.match !== null || other === undefined) continue;
    match(block, other);
    block.isMoved = true;
    other.isMoved = true;
  }
}

/** FNV-1a, with its bits mixed at the end because the smallest hashes are used. */
function hashOf(word: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < word.length; index += 1) {
    hash = Math.imul(hash ^ word.charCodeAt(index), 0x01000193);
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  return (hash ^ (hash >>> 16)) >>> 0;
}

/** About which part of all their words two blocks share. */
function sharedPart(first: readonly number[], second: readonly number[]): number {
  let [x, y, shared, size] = [0, 0, 0, 0];
  while (size < SKETCH_SIZE && (x < first.length || y < second.length)) {
    const left = first[x] ?? Infinity;
    const right = second[y] ?? Infinity;
    if (left <= right) x += 1;
    if (right <= left) y += 1;
    if (left === right) shared += 1;
    size += 1;
  }
  return size === 0 ? 1 : shared / size;
}

/** The pairs that are the most similar together and do not cross. */
function bestPairs(
  blocks: readonly Block[],
  others: readonly Block[],
  similarityOf: (x: Block, y: Block) => number,
): readonly Pair[] {
  const width = others.length + 1;
  const scores = new Float64Array(width * (blocks.length + 1));
  const totals = new Float64Array(width * (blocks.length + 1));
  const totalAt = (x: number, y: number): number => totals[x * width + y] ?? 0;
  for (let x = blocks.length - 1; x >= 0; x -= 1) {
    for (let y = others.length - 1; y >= 0; y -= 1) {
      const [block, other] = [blocks[x], others[y]];
      const score = block === undefined || other === undefined ? 0 : similarityOf(block, other);
      scores[x * width + y] = score;
      const paired = score === 0 ? 0 : score + totalAt(x + 1, y + 1);
      totals[x * width + y] = Math.max(paired, totalAt(x + 1, y), totalAt(x, y + 1));
    }
  }

  const pairs: Pair[] = [];
  let [x, y] = [0, 0];
  while (x < blocks.length && y < others.length) {
    const score = scores[x * width + y] ?? 0;
    if (score > 0 && totalAt(x, y) === score + totalAt(x + 1, y + 1)) {
      pairs.push([x, y]);
      [x, y] = [x + 1, y + 1];
    } else if (totalAt(x + 1, y) >= totalAt(x, y + 1)) x += 1;
    else y += 1;
  }
  return pairs;
}

/**
 * Pairs each block with the most similar one of those that share a rare word with it or come next.
 */
function nearPairs(
  blocks: readonly Block[],
  others: readonly Block[],
  sketchOf: (block: Block) => readonly number[],
  similarityOf: (x: Block, y: Block) => number,
  work: Work,
): readonly Pair[] {
  const places = new Map<number, number[]>();
  others.forEach((other, index) => {
    for (const hash of sketchOf(other)) {
      const indexes = places.get(hash);
      if (indexes === undefined) places.set(hash, [index]);
      else if (indexes.length <= MAX_WORD_BLOCKS) indexes.push(index);
    }
  });

  const pairs: Pair[] = [];
  let next = 0;
  blocks.forEach((block, index) => {
    const near = new Set<number>();
    for (let place = next; place < next + NEAR_BLOCKS; place += 1) near.add(place);
    for (const hash of sketchOf(block)) {
      const indexes = places.get(hash) ?? [];
      if (indexes.length <= MAX_WORD_BLOCKS) indexes.forEach((place) => near.add(place));
    }
    let best = -1;
    let bestSimilarity = 0;
    for (const place of near) {
      const other = others[place];
      if (other === undefined || work.left <= 0) break;
      work.left -= SKETCH_SIZE;
      const similarity = similarityOf(block, other);
      if (similarity > bestSimilarity) [best, bestSimilarity] = [place, similarity];
    }
    if (best < 0) return;
    pairs.push([index, best]);
    next = best + 1;
  });
  return longestChain(pairs);
}

/** What is different between two versions of a block, without the blocks in it. */
function changesOf(
  before: Block,
  after: Block,
  shared: readonly SharedText[],
): readonly BlockChange[] {
  const changes = new Set<BlockChange>();
  if (before.node.type !== after.node.type) changes.add('type');
  if (hasOtherAttributes(before, after)) changes.add('attributes');
  if (before.marks !== after.marks) changes.add('marks');
  if (before.own === after.own || before.inline === null || after.inline === null) {
    return BLOCK_CHANGES.filter((change) => changes.has(change));
  }

  const [old, current] = [before.inline, after.inline];
  if (!before.isText) {
    const [rest, otherRest] = [before.own, after.own].map((own) => own.split('\n').at(-1));
    if (rest !== otherRest) changes.add('content');
  } else {
    const isSameText = old.text === current.text;
    if (!isSameText) changes.add('text');
    if (!hasSameMarks(old.runs, current.runs, shared)) changes.add('marks');
    // A line break is a part of the text, and a change of the text moves what is after it.
    const [nodes, otherNodes] = [old, current].map((inline) =>
      inline.nodes
        .filter(({ type }) => isSameText || type !== 'hardBreak')
        .map(({ at, json }) => (isSameText ? `${at}${json}` : json))
        .join(),
    );
    if (nodes !== otherNodes) changes.add('content');
    // Only the marks of a node without text are left.
    if (changes.size === 0) changes.add('marks');
  }
  return BLOCK_CHANGES.filter((change) => changes.has(change));
}

/** A block of another type has other attributes, so only those that both have are compared. */
function hasOtherAttributes(before: Block, after: Block): boolean {
  if (before.attributes === after.attributes) return false;
  if (before.node.type === after.node.type) return true;
  const others = new Map(Object.entries(readNode(after.node).attrs));
  return Object.entries(readNode(before.node).attrs).some(
    ([name, value]) => others.has(name) && jsonOf(value) !== jsonOf(others.get(name)),
  );
}

/** Whether text that is in both versions has the same marks in them. */
function hasSameMarks(
  before: readonly TextRun[],
  after: readonly TextRun[],
  shared: readonly SharedText[],
): boolean {
  let [x, y] = [0, 0];
  for (const piece of shared) {
    for (let done = 0; done < piece.length;) {
      while ((before[x]?.end ?? Infinity) <= piece.before + done) x += 1;
      while ((after[y]?.end ?? Infinity) <= piece.after + done) y += 1;
      const [run, other] = [before[x], after[y]];
      if (run === undefined || other === undefined) break;
      if (run.marks !== other.marks) return false;
      done = Math.min(run.end - piece.before, other.end - piece.after);
    }
  }
  return true;
}
