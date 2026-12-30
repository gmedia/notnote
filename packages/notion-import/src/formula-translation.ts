import { NotNoteError } from '@notnote/shared';

/*
 * Translates the text of a Notion formula to the syntax in `packages/db-engine/src/formula/README.md`.
 *
 * NotNote never converts types, so the translator follows the type of every part. All numbers in
 * NotNote are compared and shown with 15 significant digits. That is a rule for numbers and not for
 * one function, so it is not a reason here.
 */

type ValueType = 'number' | 'text' | 'checkbox' | 'date' | 'text_list';

/** A property of the Notion database. All of them belong in the list, also those without a column. */
export interface NotionFormulaProperty {
  /** The ID from the API, with or without URL encoding. Only `{{notion:block_property:…}}` uses it. */
  readonly id: string;
  /** The exact name in Notion. Only `prop("…")` uses it. */
  readonly name: string;
  /** The type as the Notion API names it, such as `rich_text` or `relation`, not a NotNote type. */
  readonly type: string;
  /** The name of the NotNote column if it is not `name`, or `null` if there is no column. */
  readonly columnName?: string | null;
}

export interface FormulaReason {
  /** The function, operator, reference or text that cannot be translated. */
  readonly part: string;
  readonly message: string;
}

export type FormulaTranslation =
  | { readonly ok: true; readonly expression: string }
  | { readonly ok: false; readonly reasons: readonly FormulaReason[] };

/** A translated part. `type` is `null` if something in it has a reason. */
interface Fragment {
  readonly text: string;
  readonly type: ValueType | null;
  /** How strongly the outermost operator binds, as in the README of the formulas. */
  readonly level: number;
  /**
   * The levels of nesting in `text`, as the parser of NotNote counts them: parentheses, arguments,
   * `not`, `-` before a value, the right side of `^` and the results of `? :`. A chain such as
   * `a + b + c` is not nested there, however long it is.
   */
  readonly depth: number;
  /** The value of a text in quotes. */
  readonly literal?: string;
  readonly isColumn?: boolean;
}

/** Returns a reason, another translation, or nothing if the call can stay as it is. */
type Special = (args: readonly Fragment[]) => string | Fragment | undefined;

export type NotionFunctionRule =
  | { readonly kind: 'reason'; readonly reason: string; readonly binds: boolean }
  | { readonly kind: 'operator'; readonly symbol: string }
  | { readonly kind: 'constant'; readonly text: string }
  | { readonly kind: 'choice'; readonly name: 'if' | 'ifs' }
  /** The argument itself is the result. */
  | { readonly kind: 'argument'; readonly type: ValueType }
  | {
      readonly kind: 'call';
      /** The name in NotNote. */
      readonly name: string;
      readonly returns: ValueType;
      readonly params: readonly (readonly ValueType[])[];
      /** How many arguments at the end can be left out. */
      readonly optional: number;
      /** The last parameter can be repeated. */
      readonly repeats: boolean;
      readonly special?: Special;
    };

const MAX_LENGTH = 10_000;
const MAX_NESTING = 100;
const MAX_PART_LENGTH = 100;

const CONDITION_LEVEL = 1;
const OR_LEVEL = 2;
const NOT_LEVEL = 4;
const NEGATE_LEVEL = 9;
const POWER_LEVEL = 10;
const VALUE_LEVEL = 12;

const UNKNOWN: Fragment = { text: '', type: null, level: VALUE_LEVEL, depth: 0 };

const LABELS: Readonly<Record<ValueType, string>> = {
  number: 'number',
  text: 'text',
  checkbox: 'checkbox',
  date: 'date',
  text_list: 'list of text',
};

const COLUMN_TYPES: ReadonlyMap<string, ValueType> = new Map([
  ['title', 'text'],
  ['rich_text', 'text'],
  ['select', 'text'],
  ['status', 'text'],
  ['url', 'text'],
  ['email', 'text'],
  ['phone_number', 'text'],
  ['number', 'number'],
  ['checkbox', 'checkbox'],
  ['date', 'date'],
  ['multi_select', 'text_list'],
]);

interface Operator {
  readonly level: number;
  /** The types that all sides can have. They must have the same one. */
  readonly accepts: readonly ValueType[];
  /** Without it the result has the type of the sides. */
  readonly returns?: ValueType;
}

const EQUALITY: Operator = {
  level: 5,
  accepts: ['number', 'text', 'checkbox', 'date'],
  returns: 'checkbox',
};
/** Not for text: NotNote never puts an empty text before another one. */
const ORDER: Operator = { level: 6, accepts: ['number', 'date'], returns: 'checkbox' };
const PRODUCT: Operator = { level: 8, accepts: ['number'] };

const OPERATORS: ReadonlyMap<string, Operator> = new Map([
  ['or', { level: OR_LEVEL, accepts: ['checkbox'] }],
  ['and', { level: 3, accepts: ['checkbox'] }],
  ['==', EQUALITY],
  ['!=', EQUALITY],
  ['<', ORDER],
  ['<=', ORDER],
  ['>', ORDER],
  ['>=', ORDER],
  ['+', { level: 7, accepts: ['number', 'text'] }],
  ['-', { level: 7, accepts: ['number'] }],
  ['*', PRODUCT],
  ['/', PRODUCT],
  ['%', PRODUCT],
  ['^', { level: POWER_LEVEL, accepts: ['number'] }],
]);

const WORDS: ReadonlySet<string> = new Set(['and', 'or', 'not']);
const ALIASES: ReadonlyMap<string, string> = new Map([
  ['&&', 'and'],
  ['||', 'or'],
  ['!', 'not'],
  ['===', '=='],
  ['!==', '!='],
]);

const UNITS: ReadonlySet<string> = new Set(['year', 'quarter', 'month', 'week', 'day']);
const TIME_UNITS: ReadonlySet<string> = new Set(['hour', 'minute']);
const DATE_TOKENS: ReadonlySet<string> = new Set('YYYY MMMM MMM MM M DD D dddd ddd'.split(' '));
const REGEX_CHARACTERS = '\\^$.|?*+()[]{}';

function reason(text: string, binds = false): NotionFunctionRule {
  return { kind: 'reason', reason: text, binds };
}

function operator(symbol: string): NotionFunctionRule {
  return { kind: 'operator', symbol };
}

function call(
  name: string,
  returns: ValueType,
  params: readonly (ValueType | readonly ValueType[])[],
  options: { optional?: number; repeats?: boolean; special?: Special } = {},
): NotionFunctionRule {
  return {
    kind: 'call',
    name,
    returns,
    params: params.map((param) => (typeof param === 'string' ? [param] : param)),
    optional: 0,
    repeats: false,
    ...options,
  };
}

/** Notion counts 0 as empty and NotNote does not. */
const emptySpecial: Special = ([value]) => {
  if (value?.type === 'checkbox') return 'NotNote never counts a checkbox as empty';
  if (value?.type !== 'number') return undefined;
  if (value.isColumn !== true) {
    return 'Notion counts 0 as empty and NotNote does not. Only a number column can be translated';
  }
  const text = `empty(${value.text}) or ${value.text} == 0`;
  return { text, type: 'checkbox', level: OR_LEVEL, depth: 1 };
};

const searchSpecial: Special = ([, search]) =>
  search?.literal === undefined || search.literal === ''
    ? 'an empty search has another result, so the search must be a text in quotes that is not empty'
    : undefined;

const patternSpecial: Special = (args) => {
  const pattern = args[1]?.literal ?? '';
  return [...REGEX_CHARACTERS].some((character) => pattern.includes(character))
    ? 'NotNote has no regular expressions'
    : searchSpecial(args);
};

const replaceSpecial: Special = (args) => {
  const replacement = args[2]?.literal;
  return replacement === undefined || replacement.includes('$')
    ? 'the new text must be in quotes and without "$", which has a meaning in Notion'
    : patternSpecial(args);
};

const substringSpecial: Special = ([, ...positions]) =>
  positions.some(({ level }) => level === NEGATE_LEVEL)
    ? 'NotNote does not count positions from the end'
    : undefined;

const unitSpecial: Special = (args) => {
  const unit = args[2]?.literal;
  if (unit === undefined) return 'the unit must be a text in quotes';
  const name = unit.endsWith('s') ? unit.slice(0, -1) : unit;
  if (TIME_UNITS.has(name)) {
    return `"${unit}" depends on the time zone, and imported dates have no time of day`;
  }
  return UNITS.has(name) ? undefined : `NotNote has no unit "${unit}"`;
};

const formatDateSpecial: Special = ([, pattern]) => {
  const text = pattern?.literal;
  if (text === undefined) return 'the pattern must be a text in quotes';
  for (let at = 0; at < text.length;) {
    const character = text.charAt(at);
    let end = at + 1;
    while (text.charAt(end) === character) end += 1;
    const run = text.slice(at, end);
    if (/[A-Za-z[\]\\]/.test(character) && !DATE_TOKENS.has(run)) {
      return `"${run}" in the pattern does not exist in NotNote or has another result`;
    }
    at = end;
  }
  return undefined;
};

const NO_FUNCTION = 'NotNote has no such function';
const NO_LISTS = 'NotNote has no such function for lists';
const NO_VARIABLES = 'NotNote formulas have no variables';
const NO_STYLES = 'NotNote formulas have no styles or links';
const NO_PEOPLE = 'NotNote formulas cannot use people';
const NO_RANGES = 'a date in NotNote has no end';
const TIME_ZONE = 'Notion uses the time zone of the user and NotNote uses UTC';

/** Every function in the Notion documentation, in its order, with its translation or its reason. */
export const NOTION_FORMULA_FUNCTIONS: ReadonlyMap<string, NotionFunctionRule> = new Map([
  ['and', operator('and')],
  ['or', operator('or')],
  ['not', operator('not')],
  ['if', { kind: 'choice', name: 'if' }],
  ['ifs', { kind: 'choice', name: 'ifs' }],
  [
    'empty',
    call('empty', 'checkbox', [['text', 'date', 'text_list', 'number', 'checkbox']], {
      special: emptySpecial,
    }),
  ],
  ['length', call('length', 'number', [['text', 'text_list']])],
  [
    'substring',
    call('substring', 'text', ['text', 'number', 'number'], {
      optional: 1,
      special: substringSpecial,
    }),
  ],
  ['contains', call('contains', 'checkbox', ['text', 'text'], { special: searchSpecial })],
  ['test', call('contains', 'checkbox', ['text', 'text'], { special: patternSpecial })],
  ['match', reason('NotNote has no regular expressions')],
  ['replace', call('replace', 'text', ['text', 'text', 'text'], { special: replaceSpecial })],
  ['replaceAll', call('replaceAll', 'text', ['text', 'text', 'text'], { special: replaceSpecial })],
  ['lower', call('lower', 'text', ['text'])],
  ['upper', call('upper', 'text', ['text'])],
  ['repeat', reason(NO_FUNCTION)],
  ['link', reason(NO_STYLES)],
  ['style', reason(NO_STYLES)],
  ['unstyle', reason(NO_STYLES)],
  // Notion writes a date as "August 30, 2023 17:55". It does not document checkboxes and lists.
  ['format', call('format', 'text', [['number', 'text']])],
  ['add', operator('+')],
  ['subtract', operator('-')],
  ['multiply', operator('*')],
  ['mod', operator('%')],
  ['pow', operator('^')],
  ['divide', operator('/')],
  ['min', call('min', 'number', ['number'], { repeats: true })],
  ['max', call('max', 'number', ['number'], { repeats: true })],
  ['sum', call('sum', 'number', ['number'], { repeats: true })],
  ['median', reason(NO_FUNCTION)],
  ['mean', call('mean', 'number', ['number'], { repeats: true })],
  ['abs', call('abs', 'number', ['number'])],
  ['round', reason('NotNote rounds a negative half away from zero, so -2.5 has another result')],
  ['ceil', call('ceil', 'number', ['number'])],
  ['floor', call('floor', 'number', ['number'])],
  ['sqrt', call('sqrt', 'number', ['number'])],
  ['cbrt', reason(NO_FUNCTION)],
  ['exp', reason(NO_FUNCTION)],
  ['ln', reason(NO_FUNCTION)],
  ['log10', reason(NO_FUNCTION)],
  ['log2', reason(NO_FUNCTION)],
  ['sign', reason(NO_FUNCTION)],
  ['pi', { kind: 'constant', text: String(Math.PI) }],
  ['e', { kind: 'constant', text: String(Math.E) }],
  // Both languages give 1 for `true`. A date is a number of milliseconds in Notion, so it is a reason.
  ['toNumber', call('toNumber', 'number', [['text', 'number', 'checkbox']])],
  ['now', reason(TIME_ZONE)],
  ['today', reason(TIME_ZONE)],
  ['minute', reason(NO_FUNCTION)],
  ['hour', reason(NO_FUNCTION)],
  ['day', call('day', 'number', ['date'])],
  ['date', call('date', 'number', ['date'])],
  ['week', reason(NO_FUNCTION)],
  ['month', call('month', 'number', ['date'])],
  ['year', call('year', 'number', ['date'])],
  ['dateAdd', call('dateAdd', 'date', ['date', 'number', 'text'], { special: unitSpecial })],
  [
    'dateSubtract',
    call('dateSubtract', 'date', ['date', 'number', 'text'], { special: unitSpecial }),
  ],
  [
    'dateBetween',
    call('dateBetween', 'number', ['date', 'date', 'text'], { special: unitSpecial }),
  ],
  ['dateRange', reason(NO_RANGES)],
  // The import writes only the start of a range to a date column (`mapPageProperties`).
  ['dateStart', { kind: 'argument', type: 'date' }],
  ['dateEnd', reason(NO_RANGES)],
  ['timestamp', reason(NO_FUNCTION)],
  ['fromTimestamp', reason(NO_FUNCTION)],
  ['formatDate', call('formatDate', 'text', ['date', 'text'], { special: formatDateSpecial })],
  ['formatNumber', reason(NO_FUNCTION)],
  ['parseDate', reason(NO_FUNCTION)],
  ['name', reason(NO_PEOPLE)],
  ['email', reason(NO_PEOPLE)],
  ['at', reason(NO_LISTS)],
  ['first', reason(NO_LISTS)],
  ['last', reason(NO_LISTS)],
  ['slice', reason(NO_LISTS)],
  ['concat', call('concat', 'text', ['text'], { repeats: true })],
  ['sort', reason(NO_LISTS)],
  ['reverse', reason(NO_LISTS)],
  ['join', call('join', 'text', ['text_list', 'text'])],
  ['split', reason(NO_LISTS)],
  ['unique', reason(NO_LISTS)],
  ['includes', call('contains', 'checkbox', ['text_list', 'text'])],
  ['find', reason(NO_LISTS, true)],
  ['findIndex', reason(NO_LISTS, true)],
  ['filter', reason(NO_LISTS, true)],
  ['some', reason(NO_LISTS, true)],
  ['every', reason(NO_LISTS, true)],
  ['map', reason(NO_LISTS, true)],
  ['flat', reason(NO_LISTS)],
  ['id', reason('NotNote formulas cannot use the ID of a page')],
  ['equal', operator('==')],
  ['unequal', operator('!=')],
  ['let', reason(NO_VARIABLES, true)],
  ['lets', reason(NO_VARIABLES, true)],
  ['trim', call('trim', 'text', ['text'])],
] satisfies [string, NotionFunctionRule][]);

/** Ends the translation, because the rest of the formula cannot be read. */
class UnreadableFormula extends NotNoteError {
  constructor(
    readonly part: string,
    message: string,
  ) {
    super('formula_unreadable', message);
  }
}

interface Token {
  readonly kind: 'number' | 'text' | 'reference' | 'name' | 'symbol' | 'end';
  /** The value of a text, the inside of a reference, and otherwise the source. */
  readonly text: string;
}

const END: Token = { kind: 'end', text: '' };
const SPACE = /\s+/y;
const NUMBER = /(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const NAME = /[\p{L}_][\p{L}\p{N}_]*/uy;
const SYMBOL = /===|!==|==|!=|<=|>=|&&|\|\||[-+*/%^<>?:().,![\]]/y;
const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ['\\', '\\'],
  ['n', '\n'],
  ['t', '\t'],
]);

function readText(source: string, start: number): { readonly text: string; readonly end: number } {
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
      throw new UnreadableFormula(`\\${source.charAt(at)}`, 'this escape in a text is not known');
    }
    text += escaped;
  }
  throw new UnreadableFormula(source.slice(start), 'this text has no closing quote');
}

function quote(text: string): string {
  const escaped = text
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\t', '\\t');
  return `"${escaped}"`;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let position = 0;
  const match = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = position;
    return pattern.exec(source)?.[0];
  };
  const endOf = (closing: string): number => {
    const end = source.indexOf(closing, position + 2);
    if (end < 0) throw new UnreadableFormula(source.slice(position), `"${closing}" is missing`);
    return end;
  };
  while (position < source.length) {
    const space = match(SPACE);
    if (space !== undefined) {
      position += space.length;
    } else if (source.startsWith('/*', position)) {
      position = endOf('*/') + 2;
    } else if (source.startsWith('{{', position)) {
      const end = endOf('}}');
      tokens.push({ kind: 'reference', text: source.slice(position + 2, end) });
      position = end + 2;
    } else if (source.charAt(position) === '"') {
      const { text, end } = readText(source, position);
      tokens.push({ kind: 'text', text });
      position = end;
    } else {
      const number = match(NUMBER);
      const name = match(NAME);
      const text = number ?? name ?? match(SYMBOL);
      if (text === undefined) {
        const character = String.fromCodePoint(source.codePointAt(position) ?? 0);
        throw new UnreadableFormula(character, 'this character is not expected');
      }
      const isName = name !== undefined && !WORDS.has(name);
      const kind = number !== undefined ? 'number' : isName ? 'name' : 'symbol';
      tokens.push({ kind, text: ALIASES.get(text) ?? text });
      position += text.length;
    }
  }
  return tokens;
}

function decoded(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

function wrap(fragment: Fragment, level: number): Fragment {
  return fragment.level >= level
    ? fragment
    : { ...fragment, text: `(${fragment.text})`, level: VALUE_LEVEL, depth: fragment.depth + 1 };
}

function callText(name: string, args: readonly Fragment[], type: ValueType | null): Fragment {
  const text = `${name}(${args.map((arg) => arg.text).join(', ')})`;
  const depth = args.reduce((most, arg) => Math.max(most, arg.depth + 1), 0);
  return { text, type, level: VALUE_LEVEL, depth };
}

function describe(types: readonly (ValueType | null)[], word: string): string {
  return types.map((type) => (type === null ? 'unknown' : LABELS[type])).join(` ${word} `);
}

/** Reads a Notion formula and writes the NotNote formula in the same pass. */
class Translator {
  readonly reasons = new Map<string, FormulaReason>();
  private readonly names = new Map<string, NotionFormulaProperty>();
  private readonly ids: (readonly [id: string, property: NotionFormulaProperty])[] = [];
  private tokens: readonly Token[] = [];
  private index = 0;
  private depth = 0;
  /** Greater than 0 inside a function that gives names to values. */
  private scopes = 0;

  constructor(properties: readonly NotionFormulaProperty[]) {
    for (const property of properties) {
      this.names.set(property.name, property);
      if (property.id !== '') {
        this.ids.push([property.id, property], [decoded(property.id), property]);
      }
    }
    this.ids.sort(([a], [b]) => b.length - a.length);
  }

  translate(source: string): string {
    try {
      if (source.length > MAX_LENGTH) {
        throw new UnreadableFormula(source, `it has more than ${MAX_LENGTH} characters`);
      }
      this.tokens = tokenize(source);
      const { text, depth } = this.expression(CONDITION_LEVEL);
      if (this.peek().kind !== 'end') throw this.unexpected();
      if (depth > MAX_NESTING) throw this.tooDeep();
      if (text.length > MAX_LENGTH) {
        throw new UnreadableFormula(text, `the result has more than ${MAX_LENGTH} characters`);
      }
      return text;
    } catch (error) {
      // From `tokenize`, the parser and the limits: all of them become a reason.
      if (!(error instanceof UnreadableFormula)) throw error;
      this.fail(error.part, error.message);
      return '';
    }
  }

  private fail(part: string, message: string): Fragment {
    const short = part.length > MAX_PART_LENGTH ? `${part.slice(0, MAX_PART_LENGTH)}…` : part;
    this.reasons.set(`${short}\n${message}`, { part: short, message });
    return UNKNOWN;
  }

  private peek(): Token {
    return this.tokens[this.index] ?? END;
  }

  private accept(symbol: string): boolean {
    const { kind, text } = this.peek();
    const isFound = kind === 'symbol' && text === symbol;
    if (isFound) this.index += 1;
    return isFound;
  }

  private expect(symbol: string): void {
    if (!this.accept(symbol)) throw this.unexpected(`, but "${symbol}" is`);
  }

  private unexpected(instead = ''): UnreadableFormula {
    const { kind, text } = this.peek();
    return new UnreadableFormula(
      kind === 'end' ? 'end of the formula' : text === '' ? '""' : text,
      `this is not expected here${instead}`,
    );
  }

  private tooDeep(): UnreadableFormula {
    return new UnreadableFormula('nesting', `it has more than ${MAX_NESTING} levels`);
  }

  private nested(level: number): Fragment {
    if (this.depth >= MAX_NESTING) throw this.tooDeep();
    this.depth += 1;
    const result = this.expression(level);
    this.depth -= 1;
    return result;
  }

  private expression(minimum: number): Fragment {
    let left = this.prefix();
    for (;;) {
      const { kind, text } = this.peek();
      if (kind !== 'symbol') return left;
      if (text === '?' && minimum <= CONDITION_LEVEL) {
        this.index += 1;
        const yes = this.nested(CONDITION_LEVEL);
        this.expect(':');
        left = this.choose('? :', [left, yes, this.nested(CONDITION_LEVEL)]);
        continue;
      }
      const level = OPERATORS.get(text)?.level;
      if (level === undefined || level < minimum) return left;
      this.index += 1;
      const right = text === '^' ? this.nested(level) : this.expression(level + 1);
      left = this.operate(text, [left, right]);
    }
  }

  /** `not` binds as strongly as `-` before a value in Notion, and weaker than `==` in NotNote. */
  private prefix(): Fragment {
    for (const symbol of ['not', '-', '+']) {
      if (this.accept(symbol)) return this.unary(symbol, this.nested(NEGATE_LEVEL));
    }
    let result = this.primary();
    while (this.accept('.')) {
      const { kind, text } = this.peek();
      if (kind !== 'name' && !WORDS.has(text)) throw this.unexpected();
      this.index += 1;
      result = this.invoke(text, [result]);
    }
    return result;
  }

  private primary(): Fragment {
    const { kind, text } = this.peek();
    if (this.accept('(')) {
      const inner = this.nested(CONDITION_LEVEL);
      this.expect(')');
      return inner;
    }
    if (this.accept('[')) {
      this.list(']');
      return this.fail('[ ]', 'NotNote formulas cannot contain a list');
    }
    if (kind === 'end' || (kind === 'symbol' && !WORDS.has(text))) throw this.unexpected();
    this.index += 1;
    const value = { text, level: VALUE_LEVEL, depth: 0 };
    if (kind === 'number') {
      return Number.isFinite(Number(text))
        ? { ...value, type: 'number' }
        : this.fail(text, 'this number is too large');
    }
    if (kind === 'text') return { ...value, text: quote(text), type: 'text', literal: text };
    if (kind === 'reference') return this.reference(text);
    if (text === 'true' || text === 'false') return { ...value, type: 'checkbox' };
    const next = this.peek();
    if (next.kind !== 'symbol' || next.text !== '(') {
      if (kind === 'symbol') throw this.unexpected();
      return this.scopes > 0 ? UNKNOWN : this.fail(text, 'this name is not known');
    }
    if (text !== 'prop') return this.invoke(text, []);
    this.index += 1;
    const name = this.peek();
    if (name.kind !== 'text') throw this.unexpected();
    this.index += 1;
    this.expect(')');
    return this.column(`prop(${quote(name.text)})`, this.names.get(name.text));
  }

  private list(closing: string): Fragment[] {
    const items: Fragment[] = [];
    if (this.accept(closing)) return items;
    do items.push(this.nested(CONDITION_LEVEL));
    while (this.accept(','));
    this.expect(closing);
    return items;
  }

  private reference(inside: string): Fragment {
    const prefix = 'notion:block_property:';
    if (!inside.startsWith(prefix)) {
      return this.fail(`{{${inside}}}`, 'only references to properties can be translated');
    }
    const rest = inside.slice(prefix.length);
    const found = this.ids.find(([id]) => rest === id || rest.startsWith(`${id}:`));
    const label = found === undefined ? `{{${inside}}}` : `prop(${quote(found[1].name)})`;
    return this.column(label, found?.[1]);
  }

  private column(label: string, property: NotionFormulaProperty | undefined): Fragment {
    if (property === undefined) return this.fail(label, 'the database has no such property');
    const { name, type: notionType, columnName = name } = property;
    const type = COLUMN_TYPES.get(notionType);
    if (type === undefined) {
      return this.fail(label, `NotNote formulas cannot use a property of the type ${notionType}`);
    }
    if (columnName === null) return this.fail(label, 'this property does not become a column');
    const text = `prop(${quote(columnName)})`;
    return { text, type, level: VALUE_LEVEL, depth: 0, isColumn: true };
  }

  /** Reads the arguments of a function. `first` has the value before the dot of a method. */
  private invoke(name: string, first: readonly Fragment[]): Fragment {
    const rule = NOTION_FORMULA_FUNCTIONS.get(name);
    const scope = rule?.kind === 'reason' && rule.binds ? 1 : 0;
    this.scopes += scope;
    const args = this.accept('(') ? [...first, ...this.list(')')] : first;
    this.scopes -= scope;
    if (name === 'prop') {
      return this.fail('.prop()', 'NotNote formulas cannot use the properties of another page');
    }
    if (rule === undefined) return this.fail(name, 'this function is not known');
    if (rule.kind === 'reason') return this.fail(name, rule.reason);
    if (args.some(({ type }) => type === null)) return UNKNOWN;
    if (rule.kind === 'choice') return this.choose(name, args);
    if (rule.kind === 'operator') return this.operatorCall(name, rule.symbol, args);
    if (rule.kind === 'constant') {
      return args.length > 0
        ? this.wrongCount(name, args)
        : { text: rule.text, type: 'number', level: VALUE_LEVEL, depth: 0 };
    }
    if (rule.kind === 'argument') {
      return this.checkArguments(name, args, [[rule.type]]) ?? args[0] ?? UNKNOWN;
    }
    const { params, optional, repeats, special } = rule;
    const problem = this.checkArguments(name, args, params, optional, repeats);
    if (problem !== undefined) return problem;
    const result = special?.(args) ?? callText(rule.name, args, rule.returns);
    return typeof result === 'string' ? this.fail(name, result) : result;
  }

  private checkArguments(
    name: string,
    args: readonly Fragment[],
    params: readonly (readonly ValueType[])[],
    optional = 0,
    repeats = false,
  ): Fragment | undefined {
    if (args.length < params.length - optional || (args.length > params.length && !repeats)) {
      return this.wrongCount(name, args);
    }
    for (const [index, { type }] of args.entries()) {
      const allowed = params[index] ?? params.at(-1) ?? [];
      if (type !== null && !allowed.includes(type)) {
        const labels = describe(allowed, 'or');
        return this.fail(name, `only ${labels} can be translated here, not ${LABELS[type]}`);
      }
    }
    return undefined;
  }

  private wrongCount(name: string, args: readonly Fragment[]): Fragment {
    return this.fail(name, `it cannot be translated with ${args.length} arguments`);
  }

  private operatorCall(name: string, symbol: string, args: readonly Fragment[]): Fragment {
    const [first, second, ...others] = args;
    if (symbol === 'not') {
      return first === undefined || second !== undefined
        ? this.wrongCount(name, args)
        : this.unary(symbol, first);
    }
    if (first === undefined || second === undefined || (others.length > 0 && !WORDS.has(symbol))) {
      return this.wrongCount(name, args);
    }
    return [second, ...others].reduce((left, right) => this.operate(symbol, [left, right]), first);
  }

  private unary(symbol: string, value: Fragment): Fragment {
    if (symbol === '+') return this.fail('+', 'NotNote has no "+" before a value');
    if (value.type === null) return UNKNOWN;
    const type = symbol === 'not' ? 'checkbox' : 'number';
    if (value.type !== type) {
      return this.fail(symbol, `it needs a ${type} after it, not ${LABELS[value.type]}`);
    }
    if (symbol === 'not') {
      const { text, depth } = wrap(value, NOT_LEVEL);
      return { text: `not ${text}`, type, level: NOT_LEVEL, depth: depth + 1 };
    }
    const { text, depth } = wrap(value, POWER_LEVEL);
    return { text: `-${text}`, type, level: NEGATE_LEVEL, depth: depth + 1 };
  }

  private operate(symbol: string, sides: readonly [Fragment, Fragment]): Fragment {
    const rule = OPERATORS.get(symbol);
    let [left, right] = sides;
    if (rule === undefined || left.type === null || right.type === null) return UNKNOWN;
    if (symbol === '+' && left.type !== right.type) {
      // Notion makes text of a number that is added to a text.
      if (left.type === 'number') left = callText('format', [left], 'text');
      else if (right.type === 'number') right = callText('format', [right], 'text');
    }
    const { type } = left;
    if (type === null || type !== right.type || !rule.accepts.includes(type)) {
      const types = describe([sides[0].type, sides[1].type], 'and');
      return this.fail(symbol, `NotNote cannot use it with ${types}, or has another result`);
    }
    const isPower = symbol === '^';
    const before = wrap(left, isPower ? rule.level + 1 : rule.level);
    const after = wrap(right, isPower ? rule.level : rule.level + 1);
    return {
      text: `${before.text} ${symbol} ${after.text}`,
      type: rule.returns ?? type,
      level: rule.level,
      depth: Math.max(before.depth, after.depth + (isPower ? 1 : 0)),
    };
  }

  /** `if`, `ifs` and `? :`. All conditions are checkboxes and all results have one type. */
  private choose(name: string, args: readonly Fragment[]): Fragment {
    if (args.some(({ type }) => type === null)) return UNKNOWN;
    if (name === 'ifs' ? args.length < 3 || args.length % 2 === 0 : args.length !== 3) {
      return this.wrongCount(name, args);
    }
    const isCondition = (index: number): boolean => index % 2 === 0 && index < args.length - 1;
    const condition = args.find(({ type }, index) => isCondition(index) && type !== 'checkbox');
    if (condition !== undefined) {
      return this.fail(
        name,
        `the condition must be a checkbox, not ${describe([condition.type], '')}`,
      );
    }
    const types = new Set(args.flatMap(({ type }, index) => (isCondition(index) ? [] : [type])));
    const [type = null] = types;
    if (types.size > 1) {
      return this.fail(name, `all results must have one type, not ${describe([...types], 'and')}`);
    }
    const [test, yes, no] = args;
    if (name !== '? :' || test === undefined || yes === undefined || no === undefined) {
      return callText(name, args, type);
    }
    const before = wrap(test, OR_LEVEL);
    return {
      text: `${before.text} ? ${yes.text} : ${no.text}`,
      type,
      level: CONDITION_LEVEL,
      depth: Math.max(before.depth, yes.depth + 1, no.depth + 1),
    };
  }
}

/**
 * Translates a Notion formula, or says which parts have no translation with the same result.
 *
 * `prop("…")` is found by `name` and `{{notion:block_property:…}}` by `id`. For both, a property that
 * is not in `properties` is a reason, and so is one with a type that formulas cannot use, such as
 * `relation`, `rollup` or `people`. The type is checked before `columnName`.
 *
 * It never throws. If the text cannot be read to its end, the reasons cover the part before.
 */
export function translateNotionFormula(
  expression: string,
  properties: readonly NotionFormulaProperty[],
): FormulaTranslation {
  const translator = new Translator(properties);
  const text = translator.translate(expression);
  const reasons = [...translator.reasons.values()];
  return reasons.length === 0 ? { ok: true, expression: text } : { ok: false, reasons };
}
