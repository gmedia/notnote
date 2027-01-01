import { readDocument, readMark, readNode } from './document-blocks.js';
import type { DocumentNode } from './document-blocks.js';

export interface DocumentOutlineEntry {
  /** Heading level from 1 to 6. */
  readonly level: number;
  /** Plain text of the heading, without marks or line breaks, trimmed. */
  readonly text: string;
  /** Indexes of the content lists from the document root to the heading node. */
  readonly path: readonly number[];
  /** Number of headings that are directly nested under this one. */
  readonly children: number;
}

export interface DocumentStats {
  /** Runs of letters and digits, plus one word for each Han, Hiragana, Katakana or Hangul letter. */
  readonly words: number;
  /** Unicode code points of all text nodes. */
  readonly characters: number;
  /** Unicode code points of all text nodes except whitespace. */
  readonly charactersWithoutSpaces: number;
  /** `words / 200` rounded up, or 0 when there are no words. */
  readonly readingMinutes: number;
}

interface WalkFrame {
  readonly nodes: readonly unknown[];
  next: number;
  readonly inCodeBlock: boolean;
  readonly node: DocumentNode | null;
}

interface MutableOutlineEntry {
  readonly level: number;
  text: string;
  readonly path: readonly number[];
  children: number;
}

interface OpenHeading {
  readonly node: DocumentNode;
  readonly entry: MutableOutlineEntry;
  text: string;
}

const WORDS_PER_MINUTE = 200;

const CJK_SCRIPT =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const WORD_CHARACTER = /[\p{L}\p{N}\p{M}]/u;
const WHITESPACE = /\s/u;

/**
 * Lists the headings of a TipTap document in reading order as a flat list.
 *
 * - Headings inside blockquotes, lists, toggles, callouts, columns and table cells are found in
 *   document order. Headings inside a code block are ignored.
 * - Unknown nodes do not throw; their content is walked in place like `documentToText` does.
 * - A heading deeper than the previous open heading is its child. A heading of the same or a lower
 *   level closes open headings until the open heading has a lower level. The first heading is
 *   top-level. `children` counts only direct child headings.
 * - A heading level that is missing, not a finite number or outside 1–6 is normalised: finite
 *   numbers are truncated and clamped to 1–6, everything else is 1.
 * - The text of a heading is the plain text of its inline content, with marks ignored, a hard break
 *   as a space, and leading and trailing whitespace trimmed.
 * - Throws `NotNoteError` with code `invalid_document` when the value is not a document.
 */
export function documentOutline(document: unknown): readonly DocumentOutlineEntry[] {
  const root = readDocument(document);
  root.marks.forEach(readMark);
  const entries: MutableOutlineEntry[] = [];
  const openHeadings: OpenHeading[] = [];
  walkDocument(
    root,
    (node, path, inCodeBlock) => {
      if (node.type === 'heading' && !inCodeBlock) {
        const entry: MutableOutlineEntry = {
          level: headingLevel(node.attrs.level),
          text: '',
          path: [...path],
          children: 0,
        };
        entries.push(entry);
        openHeadings.push({ node, entry, text: '' });
      }
      const heading = openHeadings.at(-1);
      if (heading === undefined) return;
      if (node.type === 'hardBreak') heading.text += ' ';
      else if (node.text !== '') heading.text += node.text;
    },
    (node) => {
      const heading = openHeadings.at(-1);
      if (heading?.node === node) {
        heading.entry.text = heading.text.trim();
        openHeadings.pop();
      }
    },
  );

  const open: number[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    while (open.length > 0) {
      const parent = entries[open[open.length - 1] ?? -1];
      if (parent === undefined || parent.level < entry.level) break;
      open.pop();
    }
    const parent = entries[open[open.length - 1] ?? -1];
    if (parent !== undefined) parent.children += 1;
    open.push(index);
  }
  return entries;
}

/**
 * Counts words, characters and reading time of a TipTap document.
 *
 * Only `text` nodes contribute. Characters are Unicode code points, so an emoji outside the BMP
 * counts once and a combining mark counts as its own code point. `charactersWithoutSpaces` leaves
 * out Unicode whitespace (`\s`).
 *
 * Word rule: every text node counts, including text with a `code` mark and text inside a
 * `codeBlock`, for characters. For words, text inside a `codeBlock` is left out; everything else,
 * including inline `code` marks, counts. A word is a maximal run of Unicode letters, numbers and
 * combining marks that contains at least one letter or number; adjacent text nodes continue a run,
 * while any other node (a hard break, mention or block) ends it. Every Han, Hiragana, Katakana and
 * Hangul letter counts as one word on its own.
 *
 * `readingMinutes` is `words / 200` rounded up, minimum 1 when there is any word and 0 otherwise.
 * Throws `NotNoteError` with code `invalid_document` when the value is not a document.
 */
export function documentStats(document: unknown): DocumentStats {
  const root = readDocument(document);
  root.marks.forEach(readMark);
  let words = 0;
  let characters = 0;
  let charactersWithoutSpaces = 0;
  let inWord = false;
  let wordHasLetterOrDigit = false;

  const flushWord = (): void => {
    if (inWord && wordHasLetterOrDigit) words += 1;
    inWord = false;
    wordHasLetterOrDigit = false;
  };

  walkDocument(root, (node, _path, inCodeBlock) => {
    if (node.type !== 'text') {
      flushWord();
      return;
    }
    for (const char of node.text) {
      characters += 1;
      const code = char.codePointAt(0) ?? 0;
      const space = code < 0x80 ? isAsciiWhitespace(code) : WHITESPACE.test(char);
      if (!space) charactersWithoutSpaces += 1;
      if (inCodeBlock) continue;
      if (isCjk(char, code)) {
        flushWord();
        words += 1;
        continue;
      }
      const isWord = code < 0x80 ? isAsciiLetterOrDigit(code) : WORD_CHARACTER.test(char);
      if (!isWord) {
        flushWord();
        continue;
      }
      if (!inWord) {
        inWord = true;
        wordHasLetterOrDigit = false;
      }
      if (code < 0x80 || LETTER_OR_DIGIT.test(char)) wordHasLetterOrDigit = true;
    }
  });
  flushWord();
  return {
    words,
    characters,
    charactersWithoutSpaces,
    readingMinutes: words === 0 ? 0 : Math.ceil(words / WORDS_PER_MINUTE),
  };
}

/** Walks every node in reading order with a stack, so any depth is safe. */
function walkDocument(
  root: DocumentNode,
  visit: (node: DocumentNode, path: readonly number[], inCodeBlock: boolean) => void,
  leave?: (node: DocumentNode) => void,
): void {
  const stack: WalkFrame[] = [{ nodes: root.content, next: 0, inCodeBlock: false, node: null }];
  const path: number[] = [];
  while (stack.length > 0) {
    const frame = stack.at(-1);
    if (frame === undefined) break;
    if (frame.next >= frame.nodes.length) {
      stack.pop();
      if (frame.node !== null) leave?.(frame.node);
      if (stack.length > 0) path.pop();
      continue;
    }
    const index = frame.next;
    frame.next = index + 1;
    const node = readNode(frame.nodes[index]);
    for (const mark of node.marks) readMark(mark);
    const inCodeBlock = frame.inCodeBlock || node.type === 'codeBlock';
    path.push(index);
    visit(node, path, inCodeBlock);
    if (node.content.length > 0) {
      stack.push({ nodes: node.content, next: 0, inCodeBlock, node });
    } else {
      leave?.(node);
      path.pop();
    }
  }
}

function headingLevel(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  return Math.min(6, Math.max(1, Math.trunc(value)));
}

function isCjk(char: string, code: number): boolean {
  if (code < 0x80) return false;
  return CJK_SCRIPT.test(char) && LETTER_OR_DIGIT.test(char);
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

function isAsciiLetterOrDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  );
}
