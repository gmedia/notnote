import { NotNoteError } from '@notnote/shared';
import type { NotionPage } from './client.js';
import { NOTION_COLUMN_TYPE_MAP, isNotionColumnType, isRecord } from './database-schema.js';
import type {
  DatabaseColumnType,
  PlannedDatabaseColumn,
  PlannedFormulaColumn,
} from './database-schema.js';
import { normalizeNotionPropertyValue } from './property-values.js';
import type { NotionPropertyInput } from './property-values.js';

export type PagePropertyValue = string | number | boolean | readonly string[];

export type PagePropertyLoss = 'date_end' | 'date_time' | 'text_formatting';

export interface InvalidPageProperty {
  /** The column name, not the Notion property key. */
  readonly name: string;
  readonly reason: string;
}

export interface LossyPageProperty {
  /** The column name, not the Notion property key. */
  readonly name: string;
  readonly loss: PagePropertyLoss;
}

export interface PagePropertyMapping {
  readonly values: ReadonlyMap<string, PagePropertyValue>;
  readonly empty: readonly string[];
  readonly missing: readonly string[];
  readonly invalid: readonly InvalidPageProperty[];
  readonly lossy: readonly LossyPageProperty[];
}

type PropertyReading =
  | { readonly status: 'empty' }
  | { readonly status: 'invalid'; readonly reason: string }
  | {
      readonly status: 'present';
      readonly input: NotionPropertyInput;
      readonly losses: readonly PagePropertyLoss[];
    };

const EMPTY: PropertyReading = { status: 'empty' };
const ISO_DATE_LENGTH = 10;

function invalid(reason: string): PropertyReading {
  return { status: 'invalid', reason };
}

function present(
  input: NotionPropertyInput,
  losses: readonly PagePropertyLoss[] = [],
): PropertyReading {
  return { status: 'present', input, losses };
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function hasFormatting(href: string | null, annotations: Record<string, unknown>): boolean {
  const color = annotations['color'];
  return (
    (href !== null && href.trim() !== '') ||
    Object.values(annotations).includes(true) ||
    (color !== undefined && color !== 'default')
  );
}

function readRichText(kind: 'title' | 'text', content: unknown): PropertyReading {
  if (!Array.isArray(content)) {
    return invalid(`${kind} content must be an array of rich text objects`);
  }
  const parts: readonly unknown[] = content;
  let plainText = '';
  let formatted = false;
  for (const part of parts) {
    if (!isRecord(part)) {
      return invalid(`${kind} content must contain only rich text objects`);
    }
    const { plain_text: text, href, annotations } = part;
    if (typeof text !== 'string' || !isStringOrNull(href) || !isRecord(annotations)) {
      return invalid(`${kind} content must have plain_text, href and annotations in every part`);
    }
    plainText += text;
    formatted ||= hasFormatting(href, annotations);
  }
  if (plainText === '' || (kind === 'title' && plainText.trim() === '')) {
    return EMPTY;
  }
  return present({ kind, plainText }, formatted ? ['text_formatting'] : []);
}

function readMultiSelect(content: unknown): PropertyReading {
  if (!Array.isArray(content)) {
    return invalid('multi_select content must be an array of options');
  }
  const options: readonly unknown[] = content;
  const names: string[] = [];
  for (const option of options) {
    const name = isRecord(option) ? option['name'] : undefined;
    if (typeof name !== 'string') {
      return invalid('multi_select content must have a string name in every option');
    }
    names.push(name);
  }
  return names.length === 0 ? EMPTY : present({ kind: 'multi_select', names });
}

function hasTime(date: string | null): boolean {
  return date !== null && date.charAt(ISO_DATE_LENGTH) === 'T';
}

function readDate(content: unknown): PropertyReading {
  if (!isRecord(content)) {
    return invalid('date content must be an object');
  }
  const { start, end, time_zone: timeZone } = content;
  if (typeof start !== 'string' || !isStringOrNull(end) || !isStringOrNull(timeZone)) {
    return invalid('date content must have a string start and a string or null end and time_zone');
  }
  const losses: PagePropertyLoss[] = [];
  if (end !== null) {
    losses.push('date_end');
  }
  if (hasTime(start) || hasTime(end)) {
    losses.push('date_time');
  }
  return present({ kind: 'date', start }, losses);
}

function readContent(type: DatabaseColumnType, content: unknown): PropertyReading {
  if (content === null) {
    return EMPTY;
  }
  switch (type) {
    case 'title':
    case 'text':
      return readRichText(type, content);
    case 'number':
      return typeof content === 'number'
        ? present({ kind: type, value: content })
        : invalid('number content must be a number');
    case 'checkbox':
      return typeof content === 'boolean'
        ? present({ kind: type, value: content })
        : invalid('checkbox content must be a boolean');
    case 'select':
    case 'status': {
      const name = isRecord(content) ? content['name'] : undefined;
      return typeof name === 'string'
        ? present({ kind: type, name })
        : invalid(`${type} content must be an object with a string name`);
    }
    case 'multi_select':
      return readMultiSelect(content);
    case 'date':
      return readDate(content);
    case 'url':
    case 'email':
    case 'phone':
      if (typeof content !== 'string') {
        return invalid(`${type} content must be a string`);
      }
      return content === '' ? EMPTY : present({ kind: type, text: content });
  }
}

function readProperty(type: DatabaseColumnType, property: unknown): PropertyReading {
  const notionType = isRecord(property) ? property['type'] : undefined;
  if (!isRecord(property) || typeof notionType !== 'string') {
    return invalid('property must be an object with a string type');
  }
  if (!isNotionColumnType(notionType) || NOTION_COLUMN_TYPE_MAP[notionType] !== type) {
    return invalid(`property type "${notionType}" does not match the ${type} column`);
  }
  return readContent(type, property[notionType]);
}

/**
 * Maps the properties of one Notion page to row values for the columns of `planDatabaseSchema`.
 *
 * Every column ends up in exactly one of `values`, `empty`, `missing` or `invalid`, in column order.
 * Only formulas are in none of them, because NotNote computes their values.
 * `lossy` lists what was dropped from columns that are in `values`. `null` is empty for every type.
 * A time on the end date also counts as `date_time`, because it is dropped with that date.
 */
export function mapPageProperties(
  page: NotionPage,
  columns: readonly (PlannedDatabaseColumn | PlannedFormulaColumn)[],
): PagePropertyMapping {
  const properties = page['properties'];
  if (!isRecord(properties)) {
    throw new NotNoteError('invalid_response', 'Notion page properties must be an object');
  }

  const values = new Map<string, PagePropertyValue>();
  const empty: string[] = [];
  const missing: string[] = [];
  const invalidProperties: InvalidPageProperty[] = [];
  const lossy: LossyPageProperty[] = [];

  for (const { sourceName, name, type } of columns) {
    if (type === 'formula') {
      continue;
    }
    if (!Object.hasOwn(properties, sourceName)) {
      missing.push(name);
      continue;
    }
    const reading = readProperty(type, properties[sourceName]);
    if (reading.status === 'empty') {
      empty.push(name);
      continue;
    }
    if (reading.status === 'invalid') {
      invalidProperties.push({ name, reason: reading.reason });
      continue;
    }
    const result = normalizeNotionPropertyValue(reading.input);
    if (!result.ok) {
      invalidProperties.push({ name, reason: result.reason });
      continue;
    }
    values.set(name, result.value);
    lossy.push(...reading.losses.map((loss) => ({ name, loss })));
  }

  return { values, empty, missing, invalid: invalidProperties, lossy };
}
