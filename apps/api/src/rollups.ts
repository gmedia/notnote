import { NotNoteError } from '@notnote/shared';
import {
  DATABASE_PROPERTY_TYPES,
  isIsoCalendarDate,
  optionsInValue,
  readRelationConfig,
} from './database-rows.js';
import type { RollupConfigDto, RollupFunction, RollupValueDto } from './database-rows.js';

/**
 * The value of one linked row that the reader may see. `digits` is the exact text of a stored number,
 * which can have more digits than a JavaScript number.
 */
export type RollupLink = { readonly value: unknown; readonly digits?: string | null };
type Item = string | number | boolean;
/** The exact number `units / 10 ** scale`. */
type Decimal = { readonly units: bigint; readonly scale: number };

export const ROLLUP_IN_USE_MESSAGE = 'Property is used by a rollup';

/** Values that are computed for an answer. A rollup over links or rollups could lead in a circle. */
const TARGET_TYPES: readonly string[] = DATABASE_PROPERTY_TYPES.filter(
  (type) => type !== 'relation' && type !== 'rollup' && type !== 'formula',
);
const COMPARABLE_TYPES = ['number', 'date', 'created_time', 'last_edited_time'];
/** The types of the functions that do not take every type. */
const FUNCTION_TYPES: Partial<Record<RollupFunction, readonly string[]>> = {
  sum: ['number'],
  average: ['number'],
  min: COMPARABLE_TYPES,
  max: COMPARABLE_TYPES,
  percent_checked: ['checkbox'],
};

function canRollUp(name: RollupFunction, type: string | undefined): type is string {
  return type !== undefined && (FUNCTION_TYPES[name] ?? TARGET_TYPES).includes(type);
}

/** The data source that a new rollup reads. `columns` are those of its own data source. */
export function rollupTarget(
  { relation }: RollupConfigDto,
  columns: readonly { readonly name: string; readonly config?: unknown }[],
): string {
  const config = readRelationConfig(columns.find(({ name }) => name === relation)?.config);
  if (config === undefined)
    throw new NotNoteError('invalid_body', 'The relation of a rollup must be a relation column');
  return config.dataSourceId;
}

/** `type` is that of the target column. The caller must be allowed to read its data source. */
export function requireRollupType(
  { property, function: name }: RollupConfigDto,
  type: string | undefined,
): void {
  if (type === undefined)
    throw new NotNoteError('invalid_body', `The linked data source has no column ${property}`);
  if (!canRollUp(name, type))
    throw new NotNoteError('invalid_body', `A rollup cannot use ${name} for the type ${type}`);
}

/** The usable values in a stored one: the options of a `multi_select`, otherwise at most one. */
function itemsIn(type: string, value: unknown): readonly Item[] {
  switch (type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? [value] : [];
    case 'checkbox':
      return typeof value === 'boolean' ? [value] : [];
    case 'select':
    case 'status':
    case 'multi_select':
      return optionsInValue(value);
    case 'date':
      return isIsoCalendarDate(value) ? [value] : [];
    default:
      return typeof value === 'string' && value !== '' ? [value] : [];
  }
}

function toDecimal(text: string): Decimal {
  const [mantissa = '', exponent = '0'] = text.toLowerCase().split('e');
  const [whole = '', fraction = ''] = mantissa.split('.');
  const units = BigInt(whole + fraction);
  const scale = fraction.length - Number(exponent);
  return scale >= 0 ? { units, scale } : { units: units * 10n ** BigInt(-scale), scale: 0 };
}

function sumOf(numbers: readonly Decimal[]): Decimal {
  const scale = Math.max(0, ...numbers.map((number) => number.scale));
  const units = numbers.map((number) => number.units * 10n ** BigInt(scale - number.scale));
  return { units: units.reduce((sum, next) => sum + next, 0n), scale };
}

function isLess(a: Decimal, b: Decimal): boolean {
  const scale = Math.max(a.scale, b.scale);
  return a.units * 10n ** BigInt(scale - a.scale) < b.units * 10n ** BigInt(scale - b.scale);
}

/**
 * How many more digits a quotient gets. The middle between two JavaScript numbers has at most 1,075
 * binary digits after the point, so with more than about 330 the rounding never crosses one.
 */
const QUOTIENT_DIGITS = 400;

/** Rounds half to even in the last digit. */
function divide({ units, scale }: Decimal, count: number): Decimal {
  const divisor = BigInt(count);
  const scaled = (units < 0n ? -units : units) * 10n ** BigInt(QUOTIENT_DIGITS);
  const quotient = scaled / divisor;
  const twice = 2n * (scaled % divisor);
  const isUp = twice > divisor || (twice === divisor && quotient % 2n === 1n);
  const rounded = isUp ? quotient + 1n : quotient;
  return { units: units < 0n ? -rounded : rounded, scale: scale + QUOTIENT_DIGITS };
}

const toNumber = ({ units, scale }: Decimal): number => Number(`${units}e-${scale}`);

/** JSON has no infinity, so a result that is too large for a number has no value. */
const numberValue = (value: number): RollupValueDto =>
  Number.isFinite(value) ? { type: 'number', value } : null;

/**
 * The value of a rollup for the links of one row, in their order. Both stores use it, so they always
 * agree. `config` comes from `readRollupConfig`. Without it, because the stored config is not valid any
 * more, or without the target column, there is no value.
 */
export function computeRollup(
  config: RollupConfigDto | undefined,
  type: string | undefined,
  links: readonly RollupLink[],
): RollupValueDto {
  if (config === undefined || !canRollUp(config.function, type)) return null;
  const name = config.function;
  const items = links.flatMap(({ value }) => itemsIn(type, value));
  /** The numbers among the links, with every stored digit. */
  const decimals = () =>
    links
      .filter(({ value }) => itemsIn(type, value).length > 0)
      .map(({ value, digits }) => toDecimal(digits ?? String(value)));
  switch (name) {
    case 'count':
      return numberValue(links.length);
    case 'count_values':
      return numberValue(items.length);
    case 'count_unique':
      return numberValue(new Set(items).size);
    case 'show_values':
      return { type: 'list', value: items };
    case 'percent_checked':
      if (links.length === 0) return null;
      return numberValue((items.filter((item) => item === true).length * 100) / links.length);
    case 'sum':
    case 'average': {
      const used = decimals();
      const sum = sumOf(used);
      if (name === 'sum') return numberValue(toNumber(sum));
      return used.length === 0 ? null : numberValue(toNumber(divide(sum, used.length)));
    }
    case 'min':
    case 'max': {
      if (type === 'number') {
        let best: Decimal | undefined;
        for (const next of decimals())
          if (best === undefined || (name === 'min' ? isLess(next, best) : isLess(best, next)))
            best = next;
        return best === undefined ? null : numberValue(toNumber(best));
      }
      // Days and times are in ISO 8601, so their order is that of their texts.
      const found = items
        .map(String)
        .sort()
        .at(name === 'min' ? 0 : -1);
      return found === undefined ? null : { type: 'date', value: found };
    }
  }
}
