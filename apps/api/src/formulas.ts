import {
  FORMULA_LIMITS,
  FormulaSyntaxError,
  PROPERTY_TYPES,
  checkFormula,
  evaluateFormula,
  parseFormula,
} from '@notnote/db-engine';
import type { FormulaCheck, FormulaColumn, FormulaIssue } from '@notnote/db-engine';
import { NotNoteError } from '@notnote/shared';
import { readFormulaConfig } from './database-rows.js';
import type {
  CreateDatabasePropertyInput,
  DatabaseRowDto,
  FormulaValueDto,
  RowValues,
} from './database-rows.js';

export const FORMULA_IN_USE_MESSAGE = 'Property is used by a formula';

/** A new expression that the engine refuses, with everything that it found. */
export class InvalidFormulaError extends NotNoteError {
  constructor(
    column: string,
    readonly issues: readonly FormulaIssue[],
  ) {
    const [first] = issues;
    const found = first === undefined ? '' : ` at position ${first.position}: ${first.message}`;
    super('invalid_body', `The formula of ${column} is not valid${found}`);
    this.name = 'InvalidFormulaError';
  }
}

/** The values of a row are stored by the name of the column, so the name is also the ID. */
function formulaColumns(types: ReadonlyMap<string, string>): FormulaColumn[] {
  return [...types].flatMap(([name, stored]) => {
    const type = PROPERTY_TYPES.find((known) => known === stored);
    return type === undefined ? [] : [{ id: name, name, type }];
  });
}

function checkExpression(expression: string, columns: readonly FormulaColumn[]): FormulaCheck {
  try {
    return checkFormula(parseFormula(expression), columns);
  } catch (error) {
    if (!(error instanceof FormulaSyntaxError)) throw error;
    return { ok: false, errors: [{ position: error.position, message: error.message }] };
  }
}

/** Checks new formulas. `types` are the columns of their data source, or those that it will have. */
export function requireFormulas(
  properties: readonly CreateDatabasePropertyInput[],
  types: ReadonlyMap<string, string>,
): void {
  for (const { name, type, config } of properties) {
    const formula = type === 'formula' ? readFormulaConfig(config) : undefined;
    if (formula === undefined) continue;
    const check = checkExpression(formula.expression, formulaColumns(types));
    if (!check.ok) throw new InvalidFormulaError(name, check.errors);
  }
}

/** Where the parsed formula names a column. An expression that does not parse names none. */
function columnPositions(expression: string, name: string): number[] {
  try {
    return parseFormula(expression).nodes.flatMap((node) =>
      node.kind === 'column' && node.name === name ? [node.position] : [],
    );
  } catch (error) {
    if (!(error instanceof FormulaSyntaxError)) throw error;
    return [];
  }
}

export function formulaUses(config: unknown, name: string): boolean {
  const formula = readFormulaConfig(config);
  return formula !== undefined && columnPositions(formula.expression, name).length > 0;
}

/** The expression after a rename of a column. Only the names inside of `prop("...")` change. */
export function renameInFormula(expression: string, from: string, to: string): string {
  const literal = `"${to.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  let renamed = '';
  let copied = 0;
  for (const position of columnPositions(expression, from).sort((a, b) => a - b)) {
    // Between `prop` and the quote there can be only spaces and the parenthesis.
    const start = expression.indexOf('"', position);
    let end = start + 1;
    while (end < expression.length && expression.charAt(end) !== '"')
      end += expression.charAt(end) === '\\' ? 2 : 1;
    renamed += expression.slice(copied, start) + literal;
    copied = end + 1;
  }
  renamed += expression.slice(copied);
  if (copied > 0 && renamed.length > FORMULA_LIMITS.sourceLength)
    throw new NotNoteError('invalid_body', 'The new name would make a formula too long');
  return renamed;
}

function formulaValue(
  check: FormulaCheck | undefined,
  values: RowValues,
  now: string,
): FormulaValueDto {
  if (!check?.ok) return { type: 'error', code: 'invalid_formula' };
  const result = evaluateFormula(check, values, { now });
  if (!result.ok) return { type: 'error', code: result.error.code };
  return { type: result.type === 'text_list' ? 'list' : result.type, value: result.value };
}

/**
 * Adds the value of every formula column to the rows of one answer. Both stores use it, so they always
 * agree. Every formula is parsed and checked once, and all rows share the time `now`. `rows` need the
 * values of their time columns, and `configs` has the stored configs by the name of the column.
 */
export function withFormulaValues(
  rows: readonly DatabaseRowDto[],
  types: ReadonlyMap<string, string>,
  configs: ReadonlyMap<string, unknown>,
  now: string,
): DatabaseRowDto[] {
  const columns = formulaColumns(types);
  const formulas = columns.flatMap(({ name, type }) => {
    if (type !== 'formula') return [];
    const config = readFormulaConfig(configs.get(name));
    return [[name, config && checkExpression(config.expression, columns)] as const];
  });
  return rows.map((row) => {
    const computed = formulas.map(
      ([name, check]) => [name, formulaValue(check, row.values, now)] as const,
    );
    return { ...row, values: { ...row.values, ...Object.fromEntries(computed) } };
  });
}
