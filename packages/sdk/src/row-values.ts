import { NotNoteError } from '@notnote/shared';
import { isListOf, isRecord } from './api-call.js';
import { isOneOf, type DatabasePropertyType } from './property-config.js';

export interface LinkedRow {
  readonly rowId: string;
  readonly title: string;
}

export interface RelationValue {
  /** The linked rows that the caller may see, in their stored order. */
  readonly items: readonly LinkedRow[];
  /** The number of links to rows that the caller may not see. */
  readonly hiddenCount: number;
}

/** `null` when there is nothing to compute. */
export type RollupValue =
  | { readonly type: 'number'; readonly value: number }
  | { readonly type: 'date'; readonly value: string }
  | { readonly type: 'list'; readonly value: readonly (string | number | boolean)[] }
  | null;

/** An empty number or date is `null`. */
export type FormulaValue =
  | { readonly type: 'number'; readonly value: number | null }
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'checkbox'; readonly value: boolean }
  | { readonly type: 'date'; readonly value: string | null }
  | { readonly type: 'list'; readonly value: readonly string[] }
  /** The formula has no value for this row, for example with the code `division_by_zero`. */
  | { readonly type: 'error'; readonly code: string };

export interface RowValueByType {
  readonly title: string;
  readonly text: string;
  readonly number: number;
  readonly checkbox: boolean;
  readonly select: string;
  readonly multi_select: readonly string[];
  readonly status: string;
  /** A calendar day, `YYYY-MM-DD`. */
  readonly date: string;
  readonly url: string;
  readonly email: string;
  readonly phone: string;
  /** A time in ISO 8601 in UTC with milliseconds. */
  readonly created_time: string;
  /** A time in ISO 8601 in UTC with milliseconds. */
  readonly last_edited_time: string;
  readonly relation: RelationValue;
  readonly rollup: RollupValue;
  readonly formula: FormulaValue;
}

/** The value of a property type, or `unknown` for a type that this version does not know. */
export type RowValueOf<T extends string> = T extends DatabasePropertyType
  ? RowValueByType[T]
  : unknown;

/** Every value of a type that this version knows. */
export type RowValue = RowValueByType[DatabasePropertyType];

/**
 * Values by property name, as the API answers them. A property without a value is left out. A row does
 * not tell the types of its properties, so read a value with `readRowValue`.
 */
export type RowValues = Readonly<Record<string, unknown>>;

/** A value that can be written. A relation takes the list of the row IDs to link. */
export type WritableRowValue = string | number | boolean | readonly string[];

/** The values of a new row by property name. Computed values cannot be written. */
export type NewRowValues = Readonly<Record<string, WritableRowValue>>;

/** New values by property name. `null` removes the value, except of a title or a checkbox. */
export type RowChanges = Readonly<Record<string, WritableRowValue | null>>;

/**
 * Returns the value of a property with the type that belongs to it, or `undefined` when the row has
 * none. `property` can be one of `Database.properties`. Throws `invalid_response` when the value does
 * not fit the type.
 */
export function readRowValue<T extends string>(
  row: { readonly values: RowValues },
  property: { readonly name: string; readonly type: T },
): RowValueOf<T> | undefined {
  const { name, type } = property;
  const value = Object.hasOwn(row.values, name) ? row.values[name] : undefined;
  if (value === undefined) {
    return undefined;
  }
  if (!isValueOf(type, value)) {
    throw new NotNoteError('invalid_response', `The value of a ${type} has an unknown shape`);
  }
  return value;
}

/**
 * Refuses only what has the form of a known value and breaks it. Everything else can be the value of a
 * type that this version does not know.
 */
export function isAnsweredValue(value: unknown): boolean {
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return !value.some(isText) || value.every(isText);
  }
  if (!isRecord(value)) {
    return true;
  }
  if ('hiddenCount' in value) {
    return isRelationValue(value);
  }
  return !isOneOf(value['type'], COMPUTED_FORMS) || isRollupValue(value) || isFormulaValue(value);
}

const COMPUTED_FORMS: readonly string[] = [
  'number',
  'text',
  'checkbox',
  'date',
  'list',
  'error',
] satisfies readonly FormulaValue['type'][];

function isValueOf<T extends string>(type: T, value: unknown): value is RowValueOf<T> {
  switch (type) {
    case 'title':
    case 'text':
    case 'select':
    case 'status':
    case 'date':
    case 'url':
    case 'email':
    case 'phone':
    case 'created_time':
    case 'last_edited_time':
      return isText(value);
    case 'number':
      return Number.isFinite(value);
    case 'checkbox':
      return typeof value === 'boolean';
    case 'multi_select':
      return isListOf(value, isText);
    case 'relation':
      return isRelationValue(value);
    case 'rollup':
      return isRollupValue(value);
    case 'formula':
      return isFormulaValue(value);
    default:
      return true;
  }
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}

function isRelationValue(value: unknown): value is RelationValue {
  return (
    isRecord(value) &&
    isListOf(value['items'], isLinkedRow) &&
    Number.isSafeInteger(value['hiddenCount']) &&
    Number(value['hiddenCount']) >= 0
  );
}

function isLinkedRow(value: unknown): value is LinkedRow {
  return isRecord(value) && isText(value['rowId']) && isText(value['title']);
}

function isRollupValue(value: unknown): value is RollupValue {
  if (value === null) {
    return true;
  }
  if (!isRecord(value)) {
    return false;
  }
  switch (value['type']) {
    case 'number':
      return Number.isFinite(value['value']);
    case 'date':
      return isText(value['value']);
    case 'list':
      return isListOf(value['value'], isRollupItem);
    default:
      return false;
  }
}

function isRollupItem(value: unknown): value is string | number | boolean {
  return isText(value) || typeof value === 'boolean' || Number.isFinite(value);
}

function isFormulaValue(value: unknown): value is FormulaValue {
  if (!isRecord(value)) {
    return false;
  }
  switch (value['type']) {
    case 'number':
      return value['value'] === null || Number.isFinite(value['value']);
    case 'text':
      return isText(value['value']);
    case 'checkbox':
      return typeof value['value'] === 'boolean';
    case 'date':
      return value['value'] === null || isText(value['value']);
    case 'list':
      return isListOf(value['value'], isText);
    case 'error':
      return isText(value['code']);
    default:
      return false;
  }
}
