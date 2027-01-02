import {
  TEXT_BLOCKS,
  hasInlineNode,
  isInline,
  readDocument,
  readMark,
  readNode,
  textOf,
} from './document-blocks.js';
import type { DocumentNode } from './document-blocks.js';

export interface DocumentTextOptions {
  /** The highest `length` of the text. 200,000 if it is not given. */
  readonly limit?: number;
}

export interface DocumentText {
  readonly text: string;
  /** Whether the document has more text than the limit allows. */
  readonly truncated: boolean;
}

export interface SnippetOptions {
  /** From 0 to 20. 3 if it is not given. */
  readonly maxSnippets?: number;
  /** About how long each piece is, from 20 to 1,000. 160 if it is not given. */
  readonly length?: number;
}

export interface SnippetHit {
  /** The position in the text of the snippet, like for `slice`. */
  readonly start: number;
  readonly end: number;
}

export interface Snippet {
  /** A part of the searched text, unchanged. It can have line breaks. */
  readonly text: string;
  /** The position of the snippet in the searched text. */
  readonly start: number;
  readonly hits: readonly SnippetHit[];
}

/** Nodes that are being read. A stack of these replaces recursion. */
interface Frame {
  readonly nodes: readonly unknown[];
  next: number;
  /** Unknown nodes are part of the text around them. */
  readonly inline: boolean;
  /** Everything in the row of a table is on one line. */
  readonly inRow: boolean;
  /** What comes after these nodes. */
  readonly separator: '' | ' ' | '\n';
}

const DEFAULT_LIMIT = 200_000;
const DEFAULT_SNIPPETS = 3;
const DEFAULT_LENGTH = 160;
const MAX_WORDS = 1_000;

/** The most numbers in the table of a matcher. 1,000 words of 4 letters always fit. */
const MAX_TABLE = 2 ** 24;

/** How much text around a position is enough to find the borders at it. */
const LOOK_AROUND = 1_000;

export const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
const WORDS = new Intl.Segmenter('en', { granularity: 'word' });

const OTHER_SPACES = /[^\S ]|\u0085/g;

/**
 * Control characters without a width, and those that change the direction of the text after them,
 * because a part of the text could have only one of a pair.
 */
const HIDDEN_CONTROLS =
  /[\u0000-\u0008\u000e-\u001f\u007f-\u0084\u0086-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/**
 * Reads the text of a TipTap document for a search: one line for each block that has text, in the
 * order of the page. The row of a table is one line.
 *
 * - A line break, a tab or many spaces in a block become one space, also in code.
 * - An image gives its alternative text, a bookmark its title and description, a file its name,
 *   a child page its title, a video and an audio their caption and a PDF its name. The address is
 *   only there for a bookmark or file without a label, because the page shows it then. An equation
 *   gives its formula. The icon of a callout, the state of a task, a table of contents and a
 *   breadcrumb are not text.
 * - An unknown node leaves the text in it.
 *
 * Throws `invalid_document` for the same values as `documentToBlocks`, but does not look at what
 * comes after the limit.
 */
export function documentToText(document: unknown, options: DocumentTextOptions = {}): DocumentText {
  const limit = wholeNumber(options.limit, DEFAULT_LIMIT, 0, Infinity);
  const root = readDocument(document);
  root.marks.forEach(readMark);

  let text = '';
  let line = '';
  let truncated = false;
  const separate = (separator: Frame['separator']): void => {
    if (separator !== '\n') {
      line += separator;
      return;
    }
    const cleaned = cleanLine(line);
    line = '';
    if (cleaned === '' || truncated) return;
    const added = text === '' ? cleaned : `\n${cleaned}`;
    truncated = text.length + added.length > limit;
    text += truncated
      ? added.slice(0, characterBorder(added, limit - text.length)).trimEnd()
      : added;
  };

  const stack: Frame[] = [
    {
      nodes: root.content,
      next: 0,
      inline: hasInlineNode(root.content),
      inRow: false,
      separator: '\n',
    },
  ];
  for (let frame = stack.at(-1); frame !== undefined && !truncated; frame = stack.at(-1)) {
    if (frame.next >= frame.nodes.length) {
      stack.pop();
      separate(frame.separator);
      continue;
    }
    const node = readNode(frame.nodes[frame.next]);
    frame.next += 1;
    node.marks.forEach(readMark);

    const { type, content } = node;
    const inline = isInline(node, frame.inline);
    const separator = inline ? '' : frame.inRow ? ' ' : '\n';
    separate(separator);
    line += ownText(node, inline);
    if (content.length === 0) {
      separate(separator);
      continue;
    }
    stack.push({
      nodes: content,
      next: 0,
      inline: inline || TEXT_BLOCKS.has(type) || hasInlineNode(content),
      inRow: frame.inRow || type === 'tableRow',
      separator,
    });
  }
  return { text, truncated };
}

/** The text that a node has besides its content. */
function ownText({ type, text, attrs }: DocumentNode, inline: boolean): string {
  switch (type) {
    case 'hardBreak':
      return ' ';
    case 'image':
      return textOf(attrs.alt);
    case 'file':
      return textOf(attrs.name) || textOf(attrs.url);
    case 'childPage':
      return textOf(attrs.title);
    case 'equation':
      return textOf(attrs.expression);
    case 'video':
    case 'audio':
      return textOf(attrs.caption);
    case 'pdf':
      return textOf(attrs.name);
    case 'bookmark':
      return `${textOf(attrs.title) || textOf(attrs.url)} ${textOf(attrs.description)}`;
    default:
      return inline ? text : '';
  }
}

function cleanLine(line: string): string {
  return line
    .replace(HIDDEN_CONTROLS, '')
    .replace(OTHER_SPACES, ' ')
    .replace(/ {2,}/g, ' ')
    .replace(/\p{Surrogate}/gu, '\ufffd')
    .trim();
}

export function wholeNumber(value: number | undefined, fallback: number, min: number, max: number) {
  if (value === undefined || Number.isNaN(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** A character as the search compares it. */
interface FoldedCharacter {
  /** The numbers of its letters in the query. 0 is every letter that the query does not have. */
  readonly letters: readonly number[];
  /** Whether a word does not start directly after another character with this. */
  readonly inWord: boolean;
  /** Whether the search does not see it at all, like an accent. */
  readonly ignored: boolean;
}

/** Finds all words of a query at the same time (Aho-Corasick). State 0 is the start. */
interface Matcher {
  readonly letters: ReadonlyMap<string, number>;
  /** The next state, at `state * (letters.size + 1) + letter`. */
  readonly next: Int32Array;
  /** The length of the text that leads to a state. */
  readonly depth: readonly number[];
  /** Whether a word ends in a state. */
  readonly isWord: readonly boolean[];
  /** The words by their state. */
  readonly words: ReadonlyMap<number, string>;
  /** The state of the longest shorter word that ends in a state too, or 0. */
  readonly shorter: Int32Array;
}

/** All hits in the order of the text. Those that overlap are one hit. */
interface Hits {
  count: number;
  readonly starts: Int32Array;
  readonly ends: Int32Array;
  /** The state of the matcher for the word that ends with each character of the text, or 0. */
  readonly words: Int32Array;
}

/** Hits that are next to each other. */
interface HitRange {
  readonly first: number;
  readonly last: number;
}

interface Piece extends HitRange {
  readonly snippet: Snippet;
  readonly words: ReadonlySet<number>;
}

/** The most letters that one character can stand for. */
const MAX_LETTERS = 4;

export const APOSTROPHES: ReadonlySet<string> = new Set(["'", '\u2018', '\u2019', '\u02bc']);

/** Characters without a width, the Arabic tatweel, and apostrophes: "Jum'at" is also "Jumat". */
const IGNORED = /[\p{Cf}\u0640'\u2018\u2019\u02bc]/gu;

/**
 * Accents and the vowel signs of Arabic and Hebrew. The marks of other scripts are letters, and so
 * are the two of Japanese, which make "ga" from "ka".
 */
const ACCENTS =
  /(?![\u3099\u309a])(?=\p{M})[\p{Script=Inherited}\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}]/gu;

const SEPARATORS = /[\p{P}\p{Z}\p{C}]/gu;

/** Letters whose stroke is not an accent for Unicode. */
const STROKES: ReadonlyMap<string, string> = new Map([
  ['đ', 'd'],
  ['ł', 'l'],
  ['ø', 'o'],
]);

export const WORD_CHARACTER = /[\p{L}\p{N}\p{M}]/u;

/** Scripts without spaces, where a word can start at every letter. */
export const UNSPACED =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Thai}\p{Script_Extensions=Lao}\p{Script_Extensions=Khmer}\p{Script_Extensions=Myanmar}]/u;

/**
 * Finds the words of a query in a text and returns short pieces of the text around them, in the
 * order of the text. The pieces do not overlap.
 *
 * - Case, accents and the width of a letter do not matter. Punctuation separates words.
 * - A word is found at the start of a word in the text. In a script without spaces, like Japanese,
 *   it is found everywhere.
 * - A text does not need to have all words. The pieces are chosen to show each word that the text
 *   has. If they are too few for that, they show as many as a quick choice finds.
 * - A piece starts and ends at the border of a word, and a hit at the border of a character that a
 *   reader sees, so that a hit in an emoji is the whole emoji. There is no piece for a hit in a
 *   word that is much too long for one.
 * - The first 1,000 different words of the query are searched.
 */
export function findSnippets(
  text: string,
  query: string,
  options: SnippetOptions = {},
): readonly Snippet[] {
  const maxSnippets = wholeNumber(options.maxSnippets, DEFAULT_SNIPPETS, 0, 20);
  const length = wholeNumber(options.length, DEFAULT_LENGTH, 20, 1_000);
  const words = wordsOf(query);
  if (words.size === 0 || maxSnippets === 0) return [];

  const matcher = createMatcher(words);
  const pieces = choosePieces(text, findHits(text, matcher), matcher, maxSnippets, length);
  return pieces.map(({ snippet }) => snippet);
}

/** The different words of a query. One that would make the table too large is left out. */
function wordsOf(query: string): ReadonlySet<string> {
  const words = new Set<string>();
  let letters: ReadonlySet<string> = new Set();
  let states = 1;
  for (const word of Array.from(query, fold).join('').split(' ')) {
    if (words.size === MAX_WORDS) break;
    if (word === '' || words.has(word)) continue;
    const allLetters = new Set([...letters, ...word.split('')]);
    if ((states + word.length) * (allLetters.size + 1) > MAX_TABLE) continue;
    words.add(word);
    letters = allLetters;
    states += word.length;
  }
  return words;
}

/** Returns a space for what separates words, and nothing for what does not matter. */
function fold(character: string): string {
  // Upper case first, because it makes "ß" and "ss" the same.
  const upper = character.toUpperCase();
  const simple = upper.normalize('NFKD');
  // One sign can stand for a whole sentence. It is compared as it is.
  const folded = (simple.length > MAX_LETTERS ? upper.normalize('NFD') : simple)
    .toLowerCase()
    .replace(IGNORED, '')
    .replace(ACCENTS, '')
    .replace(SEPARATORS, ' ');
  return STROKES.get(folded) ?? folded;
}

function foldCharacter(character: string, matcher: Matcher): FoldedCharacter {
  const folded = fold(character);
  return {
    letters: folded.split('').map((letter) => matcher.letters.get(letter) ?? 0),
    inWord: WORD_CHARACTER.test(character) && !UNSPACED.test(character),
    ignored: folded === '' && !APOSTROPHES.has(character),
  };
}

function createMatcher(words: ReadonlySet<string>): Matcher {
  const letters = new Map<string, number>();
  let maxStates = 1;
  for (const word of words) {
    maxStates += word.length;
    for (const letter of word.split('')) {
      if (!letters.has(letter)) letters.set(letter, letters.size + 1);
    }
  }
  const width = letters.size + 1;
  const next = new Int32Array(maxStates * width);
  const depth = [0];
  const isWord = [false];
  const wordOfState = new Map<number, string>();
  for (const word of words) {
    let state = 0;
    for (const letter of word.split('')) {
      const cell = state * width + (letters.get(letter) ?? 0);
      if (next[cell] === 0) {
        next[cell] = depth.length;
        depth.push((depth[state] ?? 0) + 1);
        isWord.push(false);
      }
      state = next[cell] ?? 0;
    }
    isWord[state] = true;
    wordOfState.set(state, word);
  }

  // Every state continues like the longest shorter state that ends with the same letters.
  const fallback = new Int32Array(depth.length);
  const shorter = new Int32Array(depth.length);
  const queue = [0];
  for (const state of queue) {
    const other = fallback[state] ?? 0;
    shorter[state] = isWord[other] === true ? other : (shorter[other] ?? 0);
    for (let letter = 1; letter < width; letter += 1) {
      const cell = state * width + letter;
      const target = next[cell] ?? 0;
      const otherTarget = state === 0 ? 0 : (next[other * width + letter] ?? 0);
      if (target === 0) {
        next[cell] = otherTarget;
      } else {
        fallback[target] = otherTarget;
        queue.push(target);
      }
    }
  }
  return { letters, next, depth, isWord, words: wordOfState, shorter };
}

function findHits(text: string, matcher: Matcher): Hits {
  const { next, depth, isWord, shorter } = matcher;
  // Every hit starts at another character, and memory that is not used costs nothing.
  const hits: Hits = {
    count: 0,
    starts: new Int32Array(text.length),
    ends: new Int32Array(text.length),
    words: new Int32Array(text.length),
  };
  const width = matcher.letters.size + 1;
  const cache = new Map<number, FoldedCharacter>();
  const maxDepth = depth.reduce((max, value) => Math.max(max, value), 0);
  let size = 1;
  while (size <= maxDepth) size *= 2;
  /** Where the last letters are in the text, or -1 where a word cannot start. */
  const starts = new Int32Array(size);

  let state = 0;
  let count = 0;
  let lastStart = 0;
  let afterWord = false;
  let afterHalfFlag = false;
  for (let index = 0; index < text.length;) {
    const start = index;
    const code = text.codePointAt(index) ?? 0;
    index += code > 0xffff ? 2 : 1;
    let character = cache.get(code);
    if (character === undefined) {
      character = foldCharacter(String.fromCodePoint(code), matcher);
      cache.set(code, character);
    }
    if (character.ignored) continue;

    const canStart = !afterHalfFlag && !(afterWord && character.inWord);
    afterWord = character.inWord;
    afterHalfFlag = !afterHalfFlag && isRegional(code);
    for (let part = 0; part < character.letters.length; part += 1) {
      const isStart = canStart && part === 0;
      starts[count & (size - 1)] = isStart ? start : -1;
      if (isStart) lastStart = count;
      count += 1;
      state = next[state * width + (character.letters[part] ?? 0)] ?? 0;
      let word = isWord[state] === true ? state : (shorter[state] ?? 0);
      while (word !== 0) {
        const first = count - (depth[word] ?? 0);
        // The shorter words start even later.
        if (first > lastStart) break;
        const wordStart = starts[first & (size - 1)] ?? -1;
        if (wordStart >= 0) {
          addHit(hits, wordStart, index, word);
          break;
        }
        word = shorter[word] ?? 0;
      }
    }
  }
  return hits;
}

/** Hits come in the order of their ends. */
function addHit(hits: Hits, start: number, end: number, word: number): void {
  const { starts, ends, words } = hits;
  while (hits.count > 0 && (starts[hits.count - 1] ?? 0) >= start) hits.count -= 1;
  const overlaps = hits.count > 0 && (ends[hits.count - 1] ?? 0) > start;
  if (!overlaps) {
    starts[hits.count] = start;
    hits.count += 1;
  }
  ends[hits.count - 1] = end;
  words[end - 1] = word;
}

/** Chooses pieces that show the most different words, and returns them in the order of the text. */
function choosePieces(
  text: string,
  hits: Hits,
  matcher: Matcher,
  max: number,
  length: number,
): readonly Piece[] {
  /** Hits in words that are too long for a piece. */
  const unusable: HitRange[] = [];
  // Many hits take longer to look at, so they are not looked at as often.
  let hitLength = 1;
  for (let hit = 0; hit < hits.count; hit += 1) {
    hitLength += (hits.ends[hit] ?? 0) - (hits.starts[hit] ?? 0);
  }
  const effort = Math.trunc(10_000_000 / hitLength);
  const maxUnusable = Math.min(300, 20 + effort);
  const maxTries = Math.min(20, 2 + effort);

  const isFound = new Uint8Array(matcher.depth.length);
  for (let index = 0; index < text.length; index += 1) isFound[hits.words[index] ?? 0] = 1;
  const found = [...matcher.words.keys()].filter((word) => isFound[word] === 1);
  const missing = (pieces: readonly Piece[]): readonly number[] => {
    const shown = shownWords(pieces, matcher);
    return found.filter((word) => !shown.has(word));
  };
  /** How much each word is wanted. */
  const weights = new Map(found.map((word) => [word, 1]));

  const addPiece = (pieces: readonly Piece[]): readonly Piece[] => {
    const wanted = new Map(missing(pieces).map((word) => [word, weights.get(word) ?? 1]));
    while (unusable.length < maxUnusable) {
      const group = bestGroup(
        hits,
        matcher,
        [...pieces, ...unusable],
        wanted,
        found.length,
        length,
      );
      if (group === null) break;
      let { first, last } = group;
      while (first <= last) {
        const piece = cutPiece(text, hits, { first, last }, length, pieces);
        if (typeof piece !== 'string') {
          return [...pieces, piece].sort((a, b) => a.first - b.first);
        }
        const hit = piece === 'no start' ? first++ : last--;
        unusable.push({ first: hit, last: hit });
      }
    }
    return pieces;
  };

  let best: readonly Piece[] = [];
  let fewestMissing = Infinity;
  for (let tries = 0; tries < maxTries && fewestMissing > 0; tries += 1) {
    let pieces: readonly Piece[] = [];
    for (let index = 0; index < max; index += 1) pieces = addPiece(pieces);
    const missed = missing(pieces);
    if (missed.length < fewestMissing) {
      best = pieces;
      fewestMissing = missed.length;
    }
    if (pieces.length < max) break;
    // The best piece alone can leave words for which no piece is left, so they come first next time.
    for (const word of missed) weights.set(word, (weights.get(word) ?? 1) + 1);
  }
  return best;
}

/** The words in the pieces. "planning" shows "plan" too. */
function shownWords(pieces: readonly Piece[], { words }: Matcher): ReadonlySet<number> {
  const found = new Set(pieces.flatMap((piece) => [...piece.words]));
  const texts = Array.from(found, (state) => words.get(state) ?? '');
  for (const [state, word] of words) {
    const first = String.fromCodePoint(word.codePointAt(0) ?? 0);
    const startsAnywhere = !WORD_CHARACTER.test(first) || UNSPACED.test(first);
    if (texts.some((text) => (startsAnywhere ? text.includes(word) : text.startsWith(word)))) {
      found.add(state);
    }
  }
  return found;
}

/**
 * The hits for one piece that show the most wanted words, then the most words, and then the first
 * ones. They are not in the ranges that are taken.
 */
function bestGroup(
  hits: Hits,
  { depth }: Matcher,
  taken: readonly HitRange[],
  wanted: ReadonlyMap<number, number>,
  maxTotal: number,
  length: number,
): HitRange | null {
  const { count, starts, ends, words } = hits;
  const maxLength = Math.trunc(length * 0.75);
  const weights = Int32Array.from(depth, (_, state) => wanted.get(state) ?? 0);
  const counts = new Int32Array(depth.length);
  let total = 0;
  let unseen = 0;
  const change = (hit: number, by: 1 | -1): void => {
    const end = ends[hit] ?? 0;
    for (let index = starts[hit] ?? 0; index < end; index += 1) {
      const word = words[index] ?? 0;
      if (word === 0) continue;
      const before = counts[word] ?? 0;
      counts[word] = before + by;
      if (before !== (by === 1 ? 0 : 1)) continue;
      total += by;
      unseen += by * (weights[word] ?? 0);
    }
  };

  let best: HitRange | null = null;
  let bestTotal = 0;
  let bestUnseen = 0;
  let low = 0;
  const limits = [...taken].sort((a, b) => a.first - b.first);
  for (const limit of [...limits, { first: count, last: count }]) {
    let next = low;
    for (let first = low; first < limit.first; first += 1) {
      const maxEnd = (starts[first] ?? 0) + maxLength;
      while (next < limit.first && (next === first || (ends[next] ?? 0) <= maxEnd)) {
        change(next, 1);
        next += 1;
      }
      if (unseen > bestUnseen || (unseen === bestUnseen && total > bestTotal)) {
        best = { first, last: next - 1 };
        bestTotal = total;
        bestUnseen = unseen;
        if (total === maxTotal) return best;
      }
      change(first, -1);
    }
    low = Math.max(low, limit.last + 1);
  }
  return best;
}

/** Cuts the text around a group of hits. A piece does not overlap the other pieces. */
function cutPiece(
  text: string,
  hits: Hits,
  group: HitRange,
  length: number,
  pieces: readonly Piece[],
): Piece | 'no start' | 'no end' {
  const groupStart = hits.starts[group.first] ?? 0;
  const groupEnd = hits.ends[group.last] ?? 0;
  const previous = pieces.findLast((piece) => piece.last < group.first)?.snippet;
  const low = previous === undefined ? 0 : previous.start + previous.text.length;
  const high = pieces.find((piece) => piece.first > group.last)?.snippet.start ?? text.length;
  const before = Math.max(0, Math.trunc((length - (groupEnd - groupStart)) / 2));
  const earliest = Math.max(low, groupStart - before);
  const to = Math.min(high, earliest + length);
  const from = Math.max(low, Math.min(earliest, to - length));

  // A long word at the edge can make the snippet this much longer on each side.
  const reach = Math.trunc(length / 2);
  const characters = bordersOf(GRAPHEMES, text, from - reach, to + reach);
  const nearHits = hitsBetween(hits, group, from - reach, to + reach);
  const near = Array.from(hits.starts.subarray(nearHits.first, nearHits.last + 1), (hit, index) => {
    const hitEnd = hits.ends[nearHits.first + index] ?? hit;
    return {
      start: characters.findLast((border) => border <= hit) ?? hit,
      end: characters.find((border) => border >= hitEnd) ?? hitEnd,
    };
  });
  const isBorder = new Set(characters);
  const words = bordersOf(WORDS, text, from - reach, to + reach).filter(
    (border) =>
      isBorder.has(border) &&
      border >= Math.max(low, from - reach) &&
      border <= Math.min(high, to + reach) &&
      // Only a hit that is longer than a piece can be cut.
      !near.some((hit) => hit.start < border && border < hit.end && hit.end - hit.start <= length),
  );
  let start =
    words.find((border) => border >= from && border <= groupStart) ??
    words.findLast((border) => border < from);
  if (start === undefined) return 'no start';
  let end =
    words.findLast((border) => border <= to && border >= groupEnd) ??
    words.find((border) => border > to);
  if (end === undefined) return 'no end';

  while (start < end && isSpace(text, start) && isBorder.has(start + 1)) start += 1;
  while (start < end && isSpace(text, end - 1) && isBorder.has(end - 1)) end -= 1;

  let first = nearHits.last;
  let last = nearHits.first;
  const inSnippet: { start: number; end: number }[] = [];
  for (const [index, hit] of near.entries()) {
    const hitStart = Math.max(hit.start, start) - start;
    const hitEnd = Math.min(hit.end, end) - start;
    if (hitStart >= hitEnd) continue;
    const previousHit = inSnippet.at(-1);
    if (previousHit !== undefined && hitStart < previousHit.end) previousHit.end = hitEnd;
    else inSnippet.push({ start: hitStart, end: hitEnd });

    const position = nearHits.first + index;
    first = Math.min(first, position);
    last = Math.max(last, position);
  }
  const shown = new Set(hits.words.subarray(start, end));
  const snippet = { text: text.slice(start, end), start, hits: inSnippet };
  return { first, last, snippet, words: shown };
}

/** The hits of a group and those around it that are between two positions. */
function hitsBetween(
  { count, starts, ends }: Hits,
  group: HitRange,
  from: number,
  to: number,
): HitRange {
  let { first, last } = group;
  while (first > 0 && (ends[first - 1] ?? 0) > from) first -= 1;
  while (last + 1 < count && (starts[last + 1] ?? to) < to) last += 1;
  return { first, last };
}

function isSpace(text: string, index: number): boolean {
  return text.charAt(index).trim() === '';
}

/** The last border of a character that is not after the index. */
function characterBorder(text: string, index: number): number {
  for (let around = LOOK_AROUND; ; around *= 2) {
    const borders = bordersOf(GRAPHEMES, text, index, index, around);
    const border = borders.findLast((value) => value <= index);
    if (border !== undefined || around > text.length) return border ?? 0;
  }
}

/**
 * The borders in the part of a text between two positions, and some around it. Only that part is
 * read, because a whole text would take seconds.
 */
function bordersOf(
  segmenter: Intl.Segmenter,
  text: string,
  from: number,
  to: number,
  around = LOOK_AROUND,
): readonly number[] {
  let start = Math.max(0, from - around);
  if (isInsideCodePoint(text, start)) start -= 1;
  // Two regional indicators are a flag, so an even number of them must be before the start.
  let flags = start;
  while (flags >= 2 && isRegional(text.codePointAt(flags - 2) ?? 0)) flags -= 2;
  start -= (start - flags) % 4;

  const end = Math.min(text.length, to + around);
  const borders = Array.from(
    segmenter.segment(text.slice(start, end)),
    ({ index }) => start + index,
  );
  // If the start is inside a character or word, it is not a border, and the next one can be wrong.
  if (start > 0) borders.splice(0, 2);
  if (end === text.length) borders.push(end);
  return borders;
}

function isInsideCodePoint(text: string, index: number): boolean {
  return index > 0 && (text.codePointAt(index - 1) ?? 0) > 0xffff;
}

function isRegional(code: number): boolean {
  return code >= 0x1f1e6 && code <= 0x1f1ff;
}
