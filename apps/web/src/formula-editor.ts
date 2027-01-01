import { FORMULA_FUNCTIONS } from './formula-functions.js';

export const FORMULA_COLUMN_TYPES: ReadonlySet<string> = new Set([
  'title',
  'text',
  'number',
  'checkbox',
  'select',
  'status',
  'multi_select',
  'date',
  'url',
  'email',
  'phone',
  'created_time',
  'last_edited_time',
]);

export interface FormulaColumnChoice {
  readonly name: string;
  readonly type: string;
}

export interface FormulaSuggestion {
  readonly kind: 'column' | 'function';
  readonly name: string;
  readonly detail: string;
}

export interface FormulaSuggestionSet {
  readonly start: number;
  readonly end: number;
  readonly insideColumn: boolean;
  readonly hasClosingQuote: boolean;
  readonly items: readonly FormulaSuggestion[];
}

interface FormulaContext {
  readonly start: number;
  readonly end: number;
  readonly prefix: string;
  readonly insideColumn: boolean;
  readonly insideString: boolean;
  readonly hasClosingQuote: boolean;
}

export interface FormulaIssueMark {
  readonly before: string;
  readonly at: string;
  readonly after: string;
  readonly position: number;
}

export function formulaColumnChoices(
  columns: readonly { readonly name: string; readonly type: string }[],
): readonly FormulaColumnChoice[] {
  return columns.flatMap(({ name, type }) =>
    FORMULA_COLUMN_TYPES.has(type) ? [{ name, type }] : [],
  );
}

function isWordCharacter(character: string): boolean {
  if (character === '') return false;
  const code = character.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    character === '_'
  );
}

function clampCaret(expression: string, caret: number): number {
  if (!Number.isFinite(caret)) return expression.length;
  return Math.min(expression.length, Math.max(0, Math.trunc(caret)));
}

function contextAt(expression: string, rawCaret: number): FormulaContext {
  const caret = clampCaret(expression, rawCaret);
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  for (let index = 0; index < caret; index += 1) {
    const character = expression.charAt(index);
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      stringStart = index + 1;
    }
  }
  if (inString) {
    const quoteIndex = stringStart - 1;
    const beforeQuote = expression.slice(0, quoteIndex);
    const insideColumn = /prop\s*\(\s*$/i.test(beforeQuote);
    let closing = caret;
    let hasClosingQuote = false;
    let closeEscaped = false;
    for (let index = caret; index < expression.length; index += 1) {
      const character = expression.charAt(index);
      if (closeEscaped) {
        closeEscaped = false;
      } else if (character === '\\') {
        closeEscaped = true;
      } else if (character === '"') {
        closing = index;
        hasClosingQuote = true;
        break;
      }
    }
    return {
      start: stringStart,
      end: hasClosingQuote ? closing : caret,
      prefix: expression.slice(stringStart, caret),
      insideColumn,
      insideString: true,
      hasClosingQuote,
    };
  }
  let start = caret;
  while (start > 0 && isWordCharacter(expression.charAt(start - 1))) start -= 1;
  return {
    start,
    end: caret,
    prefix: expression.slice(start, caret),
    insideColumn: false,
    insideString: false,
    hasClosingQuote: false,
  };
}

function matchesPrefix(name: string, prefix: string): boolean {
  if (prefix === '') return true;
  return name.toLowerCase().startsWith(prefix.toLowerCase());
}

export function formulaSuggestions(
  expression: string,
  rawCaret: number,
  columns: readonly { readonly name: string; readonly type: string }[],
): FormulaSuggestionSet {
  const context = contextAt(expression, rawCaret);
  if (context.insideString && !context.insideColumn) {
    return {
      start: context.start,
      end: context.end,
      insideColumn: context.insideColumn,
      hasClosingQuote: context.hasClosingQuote,
      items: [],
    };
  }
  const columnItems: FormulaSuggestion[] = formulaColumnChoices(columns)
    .filter(({ name }) => matchesPrefix(name, context.prefix))
    .map(({ name }) => ({
      kind: 'column',
      name,
      detail: `prop("${name}")`,
    }));
  if (context.insideColumn) {
    return {
      start: context.start,
      end: context.end,
      insideColumn: true,
      hasClosingQuote: context.hasClosingQuote,
      items: columnItems,
    };
  }
  const functionItems: FormulaSuggestion[] = FORMULA_FUNCTIONS.filter(({ name }) =>
    matchesPrefix(name, context.prefix),
  ).map(({ name, example }) => ({ kind: 'function', name, detail: example }));
  return {
    start: context.start,
    end: context.end,
    insideColumn: false,
    hasClosingQuote: false,
    items: [...columnItems, ...functionItems],
  };
}

function escapeFormulaText(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

export function applyFormulaSuggestion(
  expression: string,
  rawCaret: number,
  suggestion: FormulaSuggestion,
): { readonly expression: string; readonly caret: number } {
  const context = contextAt(expression, rawCaret);
  const before = expression.slice(0, context.start);
  const after = expression.slice(context.end);
  if (suggestion.kind === 'column') {
    const escaped = escapeFormulaText(suggestion.name);
    if (context.insideColumn) {
      if (context.hasClosingQuote) {
        const replacement = escaped;
        return {
          expression: before + replacement + after,
          caret: context.start + replacement.length,
        };
      }
      const replacement = `${escaped}")`;
      return {
        expression: before + replacement + after,
        caret: context.start + replacement.length,
      };
    }
    const replacement = `prop("${escaped}")`;
    return {
      expression: before + replacement + after,
      caret: context.start + replacement.length,
    };
  }
  if (context.insideString) return { expression, caret: context.start };
  const replacement = `${suggestion.name}()`;
  return {
    expression: before + replacement + after,
    caret: context.start + suggestion.name.length + 1,
  };
}

function displayCharacter(character: string): string {
  if (character === '') return '▏';
  if (character === '\n' || character === '\r') return '\u21b5';
  if (character === '\t') return '→';
  return character;
}

export function markFormulaError(expression: string, rawPosition: number): FormulaIssueMark {
  const position = Number.isFinite(rawPosition)
    ? Math.min(expression.length, Math.max(0, Math.trunc(rawPosition)))
    : 0;
  const character = expression.charAt(position);
  return {
    before: expression.slice(0, position),
    at: displayCharacter(character),
    after: character === '' ? '' : expression.slice(position + 1),
    position,
  };
}
