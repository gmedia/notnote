import type { CheckedFormula, PlanStep } from './check.js';
import {
  CHARACTERS_PER_STEP,
  FORMULA_LIMITS,
  Failure,
  TOO_MANY_STEPS,
  TYPE_LABELS,
  checkNumber,
  parseDate,
  tidy,
  toText,
} from './values.js';
import type { FormulaErrorCode, FormulaType, Value } from './values.js';

/** The values of a row by the `id` of the column, as they are stored in `rows.values`. */
export type FormulaRow = Readonly<Record<string, unknown>>;

export interface FormulaContext {
  /** The time for `now` and `today`, as an ISO timestamp. */
  readonly now: string;
}

export interface FormulaError {
  readonly code: FormulaErrorCode;
  readonly message: string;
  /** The offset in the source of the part that failed, from 0. */
  readonly position: number;
}

/**
 * The result for one row. A date is an ISO timestamp in UTC. An empty number or date is `null`, and
 * an empty text is `''`. `text` is what a cell shows.
 */
export type FormulaResult =
  | {
      readonly ok: true;
      readonly type: FormulaType;
      readonly value: Value;
      readonly text: string;
    }
  | { readonly ok: false; readonly error: FormulaError };

interface Frame {
  readonly step: PlanStep;
  /** The values of the arguments that were needed so far. */
  readonly values: Value[];
  /** The index of the argument that was computed last. */
  last: number;
}

function emptyValue(type: FormulaType): Value {
  if (type === 'text') return '';
  if (type === 'checkbox') return false;
  return type === 'text_list' ? [] : null;
}

function readColumn(row: FormulaRow, id: string, type: FormulaType): Value | Failure {
  const stored = Object.hasOwn(row, id) ? row[id] : undefined;
  if (stored === undefined || stored === null) return emptyValue(type);
  if (type === 'number' && typeof stored === 'number') return checkNumber(stored);
  if (type === 'text' && typeof stored === 'string') return stored;
  if (type === 'checkbox' && typeof stored === 'boolean') return stored;
  if (type === 'date' && typeof stored === 'string')
    return stored === '' ? null : parseDate(stored);
  if (type === 'text_list' && Array.isArray(stored)) {
    const items: readonly unknown[] = stored;
    const texts = items.filter((item) => typeof item === 'string');
    if (texts.length === items.length) return texts;
  }
  return new Failure('invalid_value', `The stored value is not a ${TYPE_LABELS[type]}.`);
}

/** The argument that must be computed next, or -1. Only the needed branches are computed. */
function nextArgument({ step, values, last }: Frame): number {
  const next = last + 1;
  if (next >= step.args.length) return -1;
  if (step.kind === 'call' || last < 0) return next;
  const value = values.at(-1);
  if (step.kind === 'choose') {
    if (last % 2 === 1) return -1;
    return value === true ? next : next + 1;
  }
  return value === (step.kind === 'or') ? -1 : next;
}

function finish({ step, values }: Frame, row: FormulaRow, now: string): Value | Failure {
  switch (step.kind) {
    case 'literal':
      return step.value;
    case 'column':
      return readColumn(row, step.column.id, step.type);
    case 'call':
      if (!step.spec.takesEmpty && values.includes(null)) return emptyValue(step.type);
      return step.spec.run(values, { types: step.types, now });
    default:
      return values.at(-1) ?? null;
  }
}

function sizeOf(value: Value): number {
  if (typeof value === 'string') return value.length / CHARACTERS_PER_STEP;
  if (typeof value !== 'object' || value === null) return 0;
  return value.reduce((sum, item) => sum + 1 + item.length / CHARACTERS_PER_STEP, 0);
}

function toResult(value: Value, type: FormulaType): FormulaResult {
  const text = toText(value, type);
  if (typeof value !== 'number') return { ok: true, type, value, text };
  const stable = type === 'date' ? new Date(value).toISOString() : tidy(value);
  return { ok: true, type, value: stable, text };
}

/** Computes a checked formula for one row. It never throws, and only `context` has a clock. */
export function evaluateFormula(
  checked: CheckedFormula,
  row: FormulaRow,
  context: FormulaContext,
): FormulaResult {
  const parents: Frame[] = [];
  let frame: Frame = { step: checked.root, values: [], last: -1 };
  let steps = 0;
  for (;;) {
    const index = nextArgument(frame);
    const argument = frame.step.args[index];
    if (argument !== undefined) {
      frame.last = index;
      parents.push(frame);
      frame = { step: argument, values: [], last: -1 };
      continue;
    }
    const isCall = frame.step.kind === 'call';
    steps += 1;
    if (isCall) for (const value of frame.values) steps += sizeOf(value);
    let value = steps > FORMULA_LIMITS.steps ? TOO_MANY_STEPS : finish(frame, row, context.now);
    if (isCall && !(value instanceof Failure)) steps += sizeOf(value);
    if (steps > FORMULA_LIMITS.steps) value = TOO_MANY_STEPS;
    if (value instanceof Failure) {
      const { code, message } = value;
      return { ok: false, error: { code, message, position: frame.step.position } };
    }
    const parent = parents.pop();
    if (parent === undefined) return toResult(value, checked.type);
    parent.values.push(value);
    frame = parent;
  }
}
