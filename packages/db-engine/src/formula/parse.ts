import { NotNoteError } from '@notnote/shared';
import { FORMULA_LIMITS } from './values.js';

/** `position` is the offset in the source, from 0. `args` are indexes in `FormulaAst.nodes`. */
export type FormulaNode =
  | {
      readonly kind: 'literal';
      readonly position: number;
      readonly value: number | string | boolean;
    }
  | { readonly kind: 'column'; readonly position: number; readonly name: string }
  | {
      readonly kind: 'operator' | 'call';
      readonly position: number;
      readonly name: string;
      readonly args: readonly number[];
    };

/** The nodes of a formula. Arguments come before the node that uses them, so the last is the root. */
export interface FormulaAst {
  readonly nodes: readonly FormulaNode[];
}

export class FormulaSyntaxError extends NotNoteError {
  constructor(
    code: 'formula_syntax' | 'formula_too_long' | 'formula_too_deep',
    message: string,
    readonly position: number,
  ) {
    super(code, message);
  }
}

/** Binary operators from weak to strong. The table in README.md documents the same levels. */
const BINARY_LEVELS: ReadonlyMap<string, number> = new Map([
  ['or', 2],
  ['and', 3],
  ['==', 5],
  ['!=', 5],
  ['<', 6],
  ['<=', 6],
  ['>', 6],
  ['>=', 6],
  ['+', 7],
  ['-', 7],
  ['*', 8],
  ['/', 8],
  ['%', 8],
  ['^', 10],
]);
const CONDITION_LEVEL = 1;
const NOT_LEVEL = 4;
const NEGATE_LEVEL = 9;
const POWER_LEVEL = 10;

const SPACE = /\s+/y;
const NUMBER = /(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const NAME = /[A-Za-z][A-Za-z0-9_]*/y;
const SYMBOL = /==|!=|<=|>=|[-+*/%^<>?:().,]/y;

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ['\\', '\\'],
  ['n', '\n'],
  ['t', '\t'],
]);
const HINTS: ReadonlyMap<string, string> = new Map([
  ['=', 'Use "==" to compare two values.'],
  ['&', 'Use "and" to join two conditions.'],
  ['|', 'Use "or" to join two conditions.'],
  ['!', 'Use "not" to reverse a condition.'],
  ["'", 'Put text between double quotes.'],
  ['“', 'Put text between straight double quotes.'],
]);

interface Token {
  readonly kind: 'number' | 'string' | 'name' | 'symbol' | 'end';
  /** The text of a string without quotes and escapes. Keywords are in lower case. */
  readonly text: string;
  readonly position: number;
}

const KEYWORDS: ReadonlySet<string> = new Set(['true', 'false', 'and', 'or', 'not', 'prop']);

function syntaxError(message: string, position: number): FormulaSyntaxError {
  return new FormulaSyntaxError('formula_syntax', message, position);
}

function readString(source: string, start: number): { text: string; end: number } {
  let text = '';
  for (let at = start + 1; at < source.length; at += 1) {
    const character = source.charAt(at);
    if (character === '"') return { text, end: at + 1 };
    if (character !== '\\') {
      text += character;
      continue;
    }
    at += 1;
    const escaped = ESCAPES.get(source.charAt(at));
    if (escaped === undefined) {
      throw syntaxError('After "\\" only ", \\, n and t are allowed.', at - 1);
    }
    text += escaped;
  }
  throw syntaxError('This text has no closing quote.', start);
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let position = 0;
  const match = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = position;
    return pattern.exec(source)?.[0];
  };
  while (position < source.length) {
    const space = match(SPACE);
    if (space !== undefined) {
      position += space.length;
      continue;
    }
    if (source.charAt(position) === '"') {
      const { text, end } = readString(source, position);
      tokens.push({ kind: 'string', text, position });
      position = end;
      continue;
    }
    const number = match(NUMBER);
    const name = match(NAME);
    const text = number ?? name ?? match(SYMBOL);
    if (text === undefined) {
      const character = String.fromCodePoint(source.codePointAt(position) ?? 0);
      const hint = HINTS.get(character) ?? `The character "${character}" is not allowed here.`;
      throw syntaxError(hint, position);
    }
    const lower = text.toLowerCase();
    tokens.push({
      kind: number !== undefined ? 'number' : name !== undefined ? 'name' : 'symbol',
      text: KEYWORDS.has(lower) ? lower : text,
      position,
    });
    position += text.length;
  }
  tokens.push({ kind: 'end', text: '', position });
  return tokens;
}

class Parser {
  readonly nodes: FormulaNode[] = [];
  private index = 0;
  private depth = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  parse(): void {
    this.expression(CONDITION_LEVEL);
    if (this.peek().kind !== 'end') throw this.unexpected();
  }

  private peek(): Token {
    const token = this.tokens[Math.min(this.index, this.tokens.length - 1)];
    return token ?? { kind: 'end', text: '', position: 0 };
  }

  private next(): Token {
    const token = this.peek();
    this.index += 1;
    return token;
  }

  private accept(symbol: string): boolean {
    const token = this.peek();
    const found = token.kind === 'symbol' && token.text === symbol;
    if (found) this.index += 1;
    return found;
  }

  private expect(symbol: string, reason: string): void {
    if (!this.accept(symbol)) {
      throw syntaxError(`A "${symbol}" is missing ${reason}.`, this.peek().position);
    }
  }

  private unexpected(): FormulaSyntaxError {
    const { kind, text, position } = this.peek();
    if (kind === 'end') return syntaxError('The formula is not complete.', position);
    return syntaxError(`"${text.slice(0, 40)}" is not expected here.`, position);
  }

  private add(node: FormulaNode): number {
    return this.nodes.push(node) - 1;
  }

  /** Parses a part that counts as one more level of nesting. */
  private nested(level: number): number {
    if (this.depth >= FORMULA_LIMITS.nesting) {
      throw new FormulaSyntaxError(
        'formula_too_deep',
        `A formula can have at most ${FORMULA_LIMITS.nesting} levels of nesting.`,
        this.peek().position,
      );
    }
    this.depth += 1;
    const result = this.expression(level);
    this.depth -= 1;
    return result;
  }

  private expression(minimum: number): number {
    let left = this.prefix();
    for (;;) {
      const { kind, text, position } = this.peek();
      if (kind !== 'symbol' && kind !== 'name') return left;
      if (text === '?' && minimum <= CONDITION_LEVEL) {
        this.next();
        const yes = this.nested(CONDITION_LEVEL);
        this.expect(':', 'between the two results of "?"');
        const no = this.nested(CONDITION_LEVEL);
        left = this.add({ kind: 'call', position, name: 'if', args: [left, yes, no] });
        continue;
      }
      const level = BINARY_LEVELS.get(text);
      if (level === undefined || level < minimum) return left;
      this.next();
      const right = level === POWER_LEVEL ? this.nested(level) : this.expression(level + 1);
      left = this.add({ kind: 'operator', position, name: text, args: [left, right] });
    }
  }

  private prefix(): number {
    const { kind, text, position } = this.peek();
    if (kind === 'name' && text === 'not') {
      this.next();
      const operand = this.nested(NOT_LEVEL);
      return this.add({ kind: 'operator', position, name: 'not', args: [operand] });
    }
    if (this.accept('-')) {
      const operand = this.nested(NEGATE_LEVEL);
      return this.add({ kind: 'operator', position, name: 'negate', args: [operand] });
    }
    let result = this.primary();
    while (this.accept('.')) {
      const method = this.peek();
      if (method.kind !== 'name') throw this.unexpected();
      this.next();
      this.expect('(', `after "${method.text.slice(0, 40)}"`);
      result = this.call(method, [result]);
    }
    return result;
  }

  private primary(): number {
    const token = this.peek();
    const { kind, text, position } = token;
    if (this.accept('(')) {
      const inner = this.nested(CONDITION_LEVEL);
      this.expect(')', 'to close the parenthesis');
      return inner;
    }
    if (kind === 'string') {
      this.next();
      return this.add({ kind: 'literal', position, value: text });
    }
    if (kind === 'symbol' || kind === 'end' || BINARY_LEVELS.has(text)) throw this.unexpected();
    this.next();
    if (kind === 'number') {
      const value = Number(text);
      if (!Number.isFinite(value)) throw syntaxError('This number is too large.', position);
      return this.add({ kind: 'literal', position, value });
    }
    if (text === 'true' || text === 'false') {
      return this.add({ kind: 'literal', position, value: text === 'true' });
    }
    if (!this.accept('(')) {
      const name = text.slice(0, 40);
      throw syntaxError(`"${name}" is not known. Write prop("${name}") for a column.`, position);
    }
    if (text !== 'prop') return this.call(token, []);
    const name = this.next();
    if (name.kind !== 'string') {
      throw syntaxError('prop needs the name of a column in double quotes.', name.position);
    }
    this.expect(')', 'after the name of the column');
    return this.add({ kind: 'column', position, name: name.text });
  }

  private call(name: Token, args: number[]): number {
    if (!this.accept(')')) {
      do {
        args.push(this.nested(CONDITION_LEVEL));
      } while (this.accept(','));
      this.expect(')', `to close "${name.text.slice(0, 40)}"`);
    }
    return this.add({ kind: 'call', position: name.position, name: name.text, args });
  }
}

/** Parses a formula. Throws only `FormulaSyntaxError`, which is a `NotNoteError`. */
export function parseFormula(source: string): FormulaAst {
  if (typeof source !== 'string') throw syntaxError('A formula must be text.', 0);
  if (source.length > FORMULA_LIMITS.sourceLength) {
    throw new FormulaSyntaxError(
      'formula_too_long',
      `A formula can have at most ${FORMULA_LIMITS.sourceLength} characters.`,
      FORMULA_LIMITS.sourceLength,
    );
  }
  const parser = new Parser(tokenize(source));
  parser.parse();
  return { nodes: parser.nodes };
}
