import type { JSONContent } from '@tiptap/core';
import { webUrl } from '@notnote/editor';

type MarkJson = { readonly type: string; readonly attrs?: Record<string, unknown> };

const DELIMITERS = [
  { text: '***', marks: ['bold', 'italic'] },
  { text: '**', marks: ['bold'] },
  { text: '__', marks: ['bold'] },
  { text: '~~', marks: ['strike'] },
  { text: '*', marks: ['italic'] },
  { text: '_', marks: ['italic'] },
] as const;

const ENTITIES: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&nbsp;': '\u00a0',
  '&#32;': ' ',
};

const PUNCTUATION = /[!-/:-@[-`{-~]/;
const BARE_URL = /https?:\/\/[^\s<>]+/iy;
const ANGLE_URL = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/iy;
const LINE_BREAK = /(?:<br\s*\/?>|&#10;)/iy;
const ENTITY = /&(?:amp|lt|gt|quot|nbsp|#32);/y;
const UNDERLINE = /<u>([^]*?)<\/u>/iy;
/** The part of a link after its text: an address, and a title that is not kept. */
const DESTINATION =
  /\(\s*(?:<([^<>\n]*)>|((?:[^\s()]|\([^\s()]*\))*))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/y;

function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function isWord(char: string): boolean {
  return /[\p{L}\p{N}]/u.test(char);
}

class InlineReader {
  readonly nodes: JSONContent[] = [];
  /** Delimiters that nothing closes in the rest of the text, so that each is searched only once. */
  private readonly unclosed = new Set<string>();
  private pending = '';

  constructor(
    private readonly text: string,
    private readonly marks: readonly MarkJson[],
  ) {}

  read(): JSONContent[] {
    let index = 0;
    while (index < this.text.length) {
      const next = this.readSpecial(index);
      if (next > index) index = next;
      else {
        this.pending += this.text.charAt(index);
        index += 1;
      }
    }
    this.flush();
    return this.nodes;
  }

  private flush(): void {
    if (this.pending === '') return;
    this.nodes.push({ type: 'text', text: this.pending, marks: [...this.marks] });
    this.pending = '';
  }

  private add(nodes: readonly JSONContent[]): void {
    this.flush();
    this.nodes.push(...nodes);
  }

  /** Reads what starts here, and returns where it ends. The same index means plain text. */
  private readSpecial(index: number): number {
    switch (this.text.charAt(index)) {
      case '\\':
        return this.readEscape(index);
      case '`':
        return this.readCode(index);
      case '!':
        return this.text.charAt(index + 1) === '[' ? this.readLink(index + 1) : index;
      case '[':
        return this.readLink(index);
      case '<':
        return this.readTag(index);
      case '&':
        return this.readEntity(index);
      case 'h':
      case 'H':
        return this.readUrl(index);
      case '*':
      case '_':
      case '~':
        return this.readEmphasis(index);
      default:
        return index;
    }
  }

  private readEscape(index: number): number {
    const next = this.text.charAt(index + 1);
    if (!PUNCTUATION.test(next)) return index;
    this.pending += next;
    return index + 2;
  }

  private readCode(index: number): number {
    const fence = /`+/y;
    const run = matchAt(fence, this.text, index)?.[0] ?? '`';
    if (this.unclosed.has(run)) return this.keep(index, run);
    const start = index + run.length;
    let end = this.text.indexOf(run, start);
    while (end !== -1) {
      const closing = matchAt(fence, this.text, end)?.[0] ?? run;
      if (closing.length === run.length) break;
      end = this.text.indexOf(run, end + closing.length);
    }
    if (end === -1) {
      this.unclosed.add(run);
      return this.keep(index, run);
    }
    const code = this.text.slice(start, end);
    const isPadded = code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '';
    const text = isPadded ? code.slice(1, -1) : code;
    // The schema allows no other mark on code. The address of a link is worth more than the font.
    const link = this.marks.find(({ type }) => type === 'link');
    this.add([{ type: 'text', text, marks: [link ?? { type: 'code' }] }]);
    return end + run.length;
  }

  private keep(index: number, text: string): number {
    this.pending += text;
    return index + text.length;
  }

  /** An image in a line of text becomes a link, because images are blocks here. */
  private readLink(open: number): number {
    const start = this.text.charAt(open - 1) === '!' ? open - 1 : open;
    const unchanged = start === open ? open : start;
    if (this.unclosed.has('[')) return unchanged;
    let depth = 0;
    let close = open;
    for (; close < this.text.length; close += 1) {
      const char = this.text.charAt(close);
      if (char === '\\') close += 1;
      else if (char === '[') depth += 1;
      else if (char === ']') depth -= 1;
      if (depth === 0) break;
    }
    if (close >= this.text.length) {
      this.unclosed.add('[');
      return unchanged;
    }
    const destination = matchAt(DESTINATION, this.text, close + 1);
    const href = webUrl(destination?.[1] ?? destination?.[2] ?? '');
    if (destination === null || href === null) return unchanged;
    const label = this.text.slice(open + 1, close);
    this.addLink(href, label === '' ? href : label);
    return close + 1 + destination[0].length;
  }

  private addLink(href: string, label: string): void {
    const marks = [...this.marks.filter(({ type }) => type !== 'link'), linkMark(href)];
    this.add(new InlineReader(label, marks).read());
  }

  private readTag(index: number): number {
    const lineBreak = matchAt(LINE_BREAK, this.text, index);
    if (lineBreak !== null) {
      this.add([{ type: 'hardBreak' }]);
      return index + lineBreak[0].length;
    }
    const underline = matchAt(UNDERLINE, this.text, index);
    if (underline !== null) {
      this.addMarked(underline[1] ?? '', ['underline']);
      return index + underline[0].length;
    }
    const match = matchAt(ANGLE_URL, this.text, index);
    const href = webUrl(match?.[1] ?? '');
    if (match === null || href === null) return index;
    this.add([{ type: 'text', text: match[1] ?? href, marks: [...this.marks, linkMark(href)] }]);
    return index + match[0].length;
  }

  private readEntity(index: number): number {
    if (matchAt(LINE_BREAK, this.text, index) !== null) {
      this.add([{ type: 'hardBreak' }]);
      return index + '&#10;'.length;
    }
    const entity = matchAt(ENTITY, this.text, index)?.[0];
    if (entity === undefined) return index;
    this.pending += ENTITIES[entity] ?? entity;
    return index + entity.length;
  }

  private readUrl(index: number): number {
    if (isWord(this.text.charAt(index - 1)) || this.marks.some(({ type }) => type === 'link')) {
      return index;
    }
    const match = matchAt(BARE_URL, this.text, index)?.[0].replace(/[.,;:!?'"*_~)\]]+$/, '');
    const href = webUrl(match ?? '');
    if (match === undefined || href === null) return index;
    this.add([{ type: 'text', text: match, marks: [...this.marks, linkMark(href)] }]);
    return index + match.length;
  }

  private addMarked(text: string, types: readonly string[]): void {
    const added = types.filter((type) => !this.marks.some((mark) => mark.type === type));
    this.add(new InlineReader(text, [...this.marks, ...added.map((type) => ({ type }))]).read());
  }

  private readEmphasis(index: number): number {
    for (const { text: delimiter, marks } of DELIMITERS) {
      if (!this.text.startsWith(delimiter, index)) continue;
      const end = this.findClosing(delimiter, index);
      if (end === -1) continue;
      this.addMarked(this.text.slice(index + delimiter.length, end), marks);
      return end + delimiter.length;
    }
    const run = matchAt(/([*_~])\1*/y, this.text, index)?.[0] ?? '';
    return this.keep(index, run);
  }

  private findClosing(delimiter: string, index: number): number {
    const start = index + delimiter.length;
    const char = delimiter.charAt(0);
    const next = this.text.charAt(start);
    if (this.unclosed.has(delimiter) || next === '' || /\s/.test(next)) return -1;
    if (char === '_' && isWord(this.text.charAt(index - 1))) return -1;
    const { length } = delimiter;
    let from = start + 1;
    for (;;) {
      const run = this.text.indexOf(delimiter, from);
      if (run === -1) break;
      let end = run;
      while (this.text.charAt(end) === char) end += 1;
      from = end;
      if (/[\s\\]/.test(this.text.charAt(run - 1))) continue;
      if (char === '_' && isWord(this.text.charAt(end))) continue;
      // `***` closes two marks. The inner one is read later, so this one gets the last characters.
      if (end - run === length || end - run === 3) return end - length;
    }
    this.unclosed.add(delimiter);
    return -1;
  }
}

function linkMark(href: string): MarkJson {
  return { type: 'link', attrs: { href } };
}

/** Reads bold, italic, strike, underline, code and links. Everything else stays as text. */
export function parseInlineMarkdown(text: string): JSONContent[] {
  return new InlineReader(text, []).read();
}
