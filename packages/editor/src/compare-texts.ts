import { commonPairs } from './compare-sequences.js';
import type { Work } from './compare-sequences.js';
import { APOSTROPHES, GRAPHEMES, UNSPACED, WORD_CHARACTER } from './document-text.js';

export interface TextPart {
  readonly state: 'same' | 'added' | 'removed';
  readonly text: string;
}

/** A piece that both texts have, with its position in each of them. */
export interface SharedText {
  before: number;
  after: number;
  length: number;
}

export interface TextComparison {
  readonly parts: readonly TextPart[];
  readonly shared: readonly SharedText[];
}

/**
 * Text in which every unit of the string is a character: Latin, Cyrillic, Japanese, Chinese and
 * Korean without accents of their own. To segment it would take much longer.
 */
const SHORT_CHARACTERS =
  /^[\0-\f\x0e-\u02ff\u0400-\u0482\u2010-\u2027\u3000-\u3029\u3041-\u3096\u309b-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7a3]*$/;

/**
 * Returns a function that splits a text into words. What is between words, and each character of a
 * script without spaces, is a word of its own. No character that a reader sees is split.
 */
export function createWordReader(): (text: string) => readonly string[] {
  const inWords = new Map<string, boolean>();
  const isInWord = (character: string): boolean => {
    let inWord = inWords.get(character);
    if (inWord === undefined) {
      inWord = WORD_CHARACTER.test(character) && !UNSPACED.test(character);
      inWords.set(character, inWord);
    }
    return inWord;
  };

  return (text) => {
    const characters = SHORT_CHARACTERS.test(text)
      ? text.split('')
      : Array.from(GRAPHEMES.segment(text), ({ segment }) => segment);
    const words: string[] = [];
    let word = '';
    characters.forEach((character, index) => {
      const isApostrophe = word !== '' && APOSTROPHES.has(character);
      if (isInWord(isApostrophe ? (characters[index + 1] ?? '') : character)) {
        word += character;
        return;
      }
      if (word !== '') words.push(word);
      word = '';
      words.push(character);
    });
    if (word !== '') words.push(word);
    return words;
  };
}

/** Compares the words of two texts. `isSwapped` is whether the later text is compared first. */
export function compareTexts(
  before: readonly string[],
  after: readonly string[],
  isSwapped: boolean,
  work: Work,
): TextComparison {
  const parts: TextPart[] = [];
  const shared: SharedText[] = [];
  const add = (state: TextPart['state'], words: readonly string[]): number => {
    const text = words.join('');
    if (text !== '') parts.push({ state, text });
    return text.length;
  };

  let [x, y] = [0, 0];
  let [beforeLength, afterLength] = [0, 0];
  const end = { before: before.length, after: after.length, length: 0 };
  for (const run of [...sharedRuns(before, after, isSwapped, work), end]) {
    beforeLength += add('removed', before.slice(x, run.before));
    afterLength += add('added', after.slice(y, run.after));
    x = run.before + run.length;
    y = run.after + run.length;
    const length = add('same', before.slice(run.before, x));
    if (length > 0) shared.push({ before: beforeLength, after: afterLength, length });
    beforeLength += length;
    afterLength += length;
  }
  return { parts, shared };
}

/** The words next to each other that both texts have. */
function sharedRuns(
  before: readonly string[],
  after: readonly string[],
  isSwapped: boolean,
  work: Work,
): readonly SharedText[] {
  const numbers = new Map<string, number>();
  const numberOf = (word: string): number => {
    const number = numbers.get(word) ?? numbers.size;
    numbers.set(word, number);
    return number;
  };
  const left = before.map(numberOf);
  const right = after.map(numberOf);
  const pairs = isSwapped ? commonPairs(right, left, work) : commonPairs(left, right, work);

  const runs: SharedText[] = [];
  for (const [first, second] of pairs) {
    const [x, y] = isSwapped ? [second, first] : [first, second];
    const last = runs.at(-1);
    if (last !== undefined && last.before + last.length === x && last.after + last.length === y) {
      last.length += 1;
    } else {
      runs.push({ before: x, after: y, length: 1 });
    }
  }
  // A space between two changes would only cut them into pieces.
  return runs.filter(
    (run) =>
      (run.before === 0 && run.after === 0) ||
      (run.before + run.length === before.length && run.after + run.length === after.length) ||
      before.slice(run.before, run.before + run.length).some((word) => word.trim() !== ''),
  );
}
