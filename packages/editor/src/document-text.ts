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
const MAX_QUERY_LENGTH = 1_000;

/** A character of a reader that is longer than this can be cut between two code points. */
const MAX_CHARACTER_LENGTH = 100;

/** How much text around a position is enough to find the borders at it. */
const LOOK_AROUND = 1_000;

const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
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
 * - An image gives its alternative text, a bookmark its title and description, a file its name and
 *   a child page its title. The address is only there for a bookmark or file without a label,
 *   because the page shows it then. The icon of a callout and the state of a task are not text.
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

function wholeNumber(value: number | undefined, fallback: number, min: number, max: number) {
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
  /** The state of the longest shorter word that ends in a state too, or 0. */
  readonly shorter: Int32Array;
}

/** All hits in the order of the text. They do not overlap. */
interface Hits {
  count: number;
  readonly starts: Int32Array;
  readonly ends: Int32Array;
  /** The state of the matcher for the word. */
  readonly words: Int32Array;
}

/** Hits that fit in one snippet. */
interface HitGroup {
  readonly first: number;
  readonly last: number;
  readonly words: ReadonlySet<number>;
}

/** The most letters that one character can stand for. */
const MAX_LETTERS = 4;

const APOSTROPHES: ReadonlySet<string> = new Set(["'", '\u2018', '\u2019', '\u02bc']);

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

const WORD_CHARACTER = /[\p{L}\p{N}\p{M}]/u;

/** Scripts without spaces, where a word can start at every letter. */
const UNSPACED =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Thai}\p{Script_Extensions=Lao}\p{Script_Extensions=Khmer}\p{Script_Extensions=Myanmar}]/u;

/**
 * Finds the words of a query in a text and returns short pieces of the text around them, in the
 * order of the text. The pieces do not overlap.
 *
 * - Case, accents and the width of a letter do not matter. Punctuation separates words.
 * - A word is found at the start of a word in the text. In a script without spaces, like Japanese,
 *   it is found everywhere.
 * - A text does not need to have all words. The pieces are those that show the most words.
 * - All positions are at the border of a character that a reader sees, so that a hit in an emoji
 *   is the whole emoji. A piece is only cut inside a word that is much too long for it.
 * - Only the first 1,000 characters of the query are read.
 */
export function findSnippets(
  text: string,
  query: string,
  options: SnippetOptions = {},
): readonly Snippet[] {
  const maxSnippets = wholeNumber(options.maxSnippets, DEFAULT_SNIPPETS, 0, 20);
  const length = wholeNumber(options.length, DEFAULT_LENGTH, 20, 1_000);
  const words = new Set(
    Array.from(query.slice(0, MAX_QUERY_LENGTH), fold)
      .join('')
      .split(' ')
      .filter((word) => word !== ''),
  );
  if (words.size === 0 || maxSnippets === 0) return [];

  const hits = findHits(text, createMatcher(words));
  const groups = chooseGroups(hits, maxSnippets, Math.trunc(length * 0.75));
  const snippets: Snippet[] = [];
  let low = 0;
  for (const [index, group] of groups.entries()) {
    const next = groups[index + 1];
    const high = next === undefined ? text.length : (hits.starts[next.first] ?? text.length);
    const snippet = cutSnippet(text, hits, group, length, low, high);
    if (snippet === null) continue;
    snippets.push(snippet);
    low = snippet.start + snippet.text.length;
  }
  return snippets;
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
  return { letters, next, depth, isWord, shorter };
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
  words[hits.count - 1] = word;
}

/** Chooses the groups that show the most words together. The first ones win if they are equal. */
function chooseGroups(hits: Hits, max: number, maxLength: number): readonly HitGroup[] {
  const { count, starts, ends, words } = hits;
  let top: HitGroup[] = [];
  const bestOfWord = new Map<number, HitGroup>();
  for (let index = 0; index < count;) {
    const first = index;
    const start = starts[first] ?? 0;
    const found = new Set<number>();
    do {
      found.add(words[index] ?? 0);
      index += 1;
    } while (index < count && (ends[index] ?? 0) - start <= maxLength);

    const group: HitGroup = { first, last: index - 1, words: found };
    if (top.length < max || found.size > (top.at(-1)?.words.size ?? 0)) {
      top = [...top, group].sort((a, b) => b.words.size - a.words.size).slice(0, max);
    }
    for (const word of found) {
      if (found.size > (bestOfWord.get(word)?.words.size ?? 0)) bestOfWord.set(word, group);
    }
  }

  const candidates = new Set([...top, ...bestOfWord.values()]);
  const shown = new Set<number>();
  const chosen: HitGroup[] = [];
  while (chosen.length < max && candidates.size > 0) {
    const newWords = (group: HitGroup): number =>
      [...group.words].filter((word) => !shown.has(word)).length;
    const [best] = [...candidates].sort(
      (a, b) => newWords(b) - newWords(a) || b.words.size - a.words.size || a.first - b.first,
    );
    if (best === undefined) break;
    candidates.delete(best);
    chosen.push(best);
    for (const word of best.words) shown.add(word);
  }
  return chosen.sort((a, b) => a.first - b.first);
}

/** Cuts the text around a group of hits, but not before `low` and not after `high`. */
function cutSnippet(
  text: string,
  hits: Hits,
  group: HitGroup,
  length: number,
  low: number,
  high: number,
): Snippet | null {
  const groupStart = hits.starts[group.first] ?? 0;
  const groupEnd = hits.ends[group.last] ?? 0;
  const before = Math.max(0, Math.trunc((length - (groupEnd - groupStart)) / 2));
  const earliest = Math.max(low, groupStart - before);
  const to = Math.min(high, earliest + length);
  const from = Math.max(low, Math.min(earliest, to - length));

  // A long word at the edge can make the snippet this much longer on each side.
  const reach = Math.trunc(length / 2);
  const characters = bordersOf(GRAPHEMES, text, from - reach, to + reach);
  const near = hitsBetween(hits, group, from - reach, to + reach).map(({ start, end }) => ({
    start: borderBefore(characters, text, start),
    end: borderAfter(characters, end),
  }));
  const words = bordersOf(WORDS, text, from - reach, to + reach).filter(
    (border) =>
      border >= Math.max(low, from - reach) &&
      border <= Math.min(high, to + reach) &&
      !near.some((hit) => hit.start < border && border < hit.end),
  );
  const firstHit = borderBefore(characters, text, groupStart);
  const lastHit = borderAfter(characters, groupEnd);
  let start =
    words.find((border) => border >= from && border <= firstHit) ??
    words.findLast((border) => border < from) ??
    Math.max(low, borderBefore(characters, text, from));
  let end =
    words.findLast((border) => border <= to && border >= lastHit) ??
    words.find((border) => border > to) ??
    borderBefore(characters, text, to);

  const isBorder = new Set(characters);
  while (start < end && isSpace(text, start) && isBorder.has(start + 1)) start += 1;
  while (start < end && isSpace(text, end - 1) && isBorder.has(end - 1)) end -= 1;
  if (start >= end) return null;

  const inSnippet: { start: number; end: number }[] = [];
  for (const hit of near) {
    const hitStart = Math.max(hit.start, start) - start;
    const hitEnd = Math.min(hit.end, end) - start;
    const last = inSnippet.at(-1);
    if (last !== undefined && hitStart < last.end) last.end = Math.max(last.end, hitEnd);
    else if (hitStart < hitEnd) inSnippet.push({ start: hitStart, end: hitEnd });
  }
  return { text: text.slice(start, end), start, hits: inSnippet };
}

/** The hits of a group and those around it that are between two positions. */
function hitsBetween(
  { count, starts, ends }: Hits,
  group: HitGroup,
  from: number,
  to: number,
): readonly SnippetHit[] {
  let first = group.first;
  while (first > 0 && (ends[first - 1] ?? 0) > from) first -= 1;
  let next = group.last + 1;
  while (next < count && (starts[next] ?? to) < to) next += 1;
  return Array.from(starts.subarray(first, next), (start, index) => ({
    start,
    end: ends[first + index] ?? start,
  }));
}

function isSpace(text: string, index: number): boolean {
  return text.charAt(index).trim() === '';
}

/** The last border of a character that is not after the index. */
function characterBorder(text: string, index: number): number {
  return borderBefore(bordersOf(GRAPHEMES, text, index, index), text, index);
}

function borderBefore(borders: readonly number[], text: string, index: number): number {
  const border = borders.findLast((value) => value <= index);
  if (border !== undefined && index - border <= MAX_CHARACTER_LENGTH) return border;
  return isInsideCodePoint(text, index) ? index - 1 : index;
}

function borderAfter(borders: readonly number[], index: number): number {
  const border = borders.find((value) => value >= index);
  return border !== undefined && border - index <= MAX_CHARACTER_LENGTH ? border : index;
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
): readonly number[] {
  let start = Math.max(0, from - LOOK_AROUND);
  if (isInsideCodePoint(text, start)) start -= 1;
  // Two regional indicators are a flag, so an even number of them must be before the start.
  let flags = start;
  while (flags >= 2 && isRegional(text.codePointAt(flags - 2) ?? 0)) flags -= 2;
  start -= (start - flags) % 4;

  const end = Math.min(text.length, to + LOOK_AROUND);
  const borders = Array.from(
    segmenter.segment(text.slice(start, end)),
    ({ index }) => start + index,
  );
  // The start is only a border if the text starts there too.
  if (start > 0) borders.shift();
  if (end === text.length) borders.push(end);
  return borders;
}

function isInsideCodePoint(text: string, index: number): boolean {
  return index > 0 && (text.codePointAt(index - 1) ?? 0) > 0xffff;
}

function isRegional(code: number): boolean {
  return code >= 0x1f1e6 && code <= 0x1f1ff;
}
