import { NotNoteError } from '@notnote/shared';
import type { NotionDatabase } from './client.js';

/** Notion property types that NotNote can create as columns, with their NotNote names. */
export const NOTION_COLUMN_TYPE_MAP = {
  title: 'title',
  rich_text: 'text',
  number: 'number',
  checkbox: 'checkbox',
  select: 'select',
  multi_select: 'multi_select',
  status: 'status',
  date: 'date',
  url: 'url',
  email: 'email',
  phone_number: 'phone',
} as const;

export type NotionColumnType = keyof typeof NOTION_COLUMN_TYPE_MAP;
export type DatabaseColumnType = (typeof NOTION_COLUMN_TYPE_MAP)[NotionColumnType];

export interface PlannedDatabaseColumn {
  /** The exact Notion property key, before trimming. */
  readonly sourceName: string;
  readonly name: string;
  readonly type: DatabaseColumnType;
}

export type SkippedPropertyReason =
  'unsupported_type' | 'invalid_name' | 'duplicate_name' | 'column_limit';

export interface SkippedDatabaseProperty {
  /** The exact Notion property key, before trimming. */
  readonly sourceName: string;
  readonly notionType: string;
  readonly reason: SkippedPropertyReason;
}

export interface DatabaseSchemaPlan {
  readonly columns: readonly PlannedDatabaseColumn[];
  readonly skipped: readonly SkippedDatabaseProperty[];
}

interface SourceProperty {
  readonly sourceName: string;
  readonly notionType: string;
}

const MAX_COLUMNS = 30;
const MAX_NAME_LENGTH = 100;
const FALLBACK_TITLE_NAME = 'Name';
const NUL = '\0';
const UNPAIRED_SURROGATE = /\p{Surrogate}/u;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isNotionColumnType(type: string): type is NotionColumnType {
  return Object.hasOwn(NOTION_COLUMN_TYPE_MAP, type);
}

function isValidColumnName(name: string): boolean {
  return (
    name.length >= 1 &&
    name.length <= MAX_NAME_LENGTH &&
    !name.includes(NUL) &&
    !UNPAIRED_SURROGATE.test(name)
  );
}

function readProperties(database: NotionDatabase): SourceProperty[] {
  const properties = database['properties'];
  if (!isRecord(properties)) {
    throw new NotNoteError('invalid_response', 'Notion database properties must be an object');
  }
  return Object.entries(properties).map(([sourceName, property], index) => {
    const notionType = isRecord(property) ? property['type'] : undefined;
    if (typeof notionType !== 'string') {
      throw new NotNoteError(
        'invalid_response',
        `Notion database property at index ${index} must have a string type`,
      );
    }
    return { sourceName, notionType };
  });
}

/**
 * Plans the columns NotNote can create for a Notion database and reports every other property.
 *
 * The title column comes first, so it also wins a name conflict with a property listed before it.
 * The other columns and `skipped` follow `Object.entries` order. A property gets the first reason
 * that applies: `unsupported_type`, `invalid_name`, `duplicate_name`, then `column_limit`. Only
 * planned columns reserve a name.
 */
export function planDatabaseSchema(database: NotionDatabase): DatabaseSchemaPlan {
  const properties = readProperties(database);
  const titles = properties.filter((property) => property.notionType === 'title');
  const title = titles[0];
  if (title === undefined || titles.length !== 1) {
    throw new NotNoteError(
      'invalid_response',
      `Notion database must have exactly one title property, found ${titles.length}`,
    );
  }

  const trimmedTitle = title.sourceName.trim();
  const titleName = isValidColumnName(trimmedTitle) ? trimmedTitle : FALLBACK_TITLE_NAME;
  const columns: PlannedDatabaseColumn[] = [
    { sourceName: title.sourceName, name: titleName, type: NOTION_COLUMN_TYPE_MAP.title },
  ];
  const skipped: SkippedDatabaseProperty[] = [];
  const usedNames = new Set([titleName]);

  for (const property of properties) {
    if (property === title) {
      continue;
    }
    const { sourceName, notionType } = property;
    const name = sourceName.trim();
    if (!isNotionColumnType(notionType)) {
      skipped.push({ sourceName, notionType, reason: 'unsupported_type' });
    } else if (!isValidColumnName(name)) {
      skipped.push({ sourceName, notionType, reason: 'invalid_name' });
    } else if (usedNames.has(name)) {
      skipped.push({ sourceName, notionType, reason: 'duplicate_name' });
    } else if (columns.length >= MAX_COLUMNS) {
      skipped.push({ sourceName, notionType, reason: 'column_limit' });
    } else {
      columns.push({ sourceName, name, type: NOTION_COLUMN_TYPE_MAP[notionType] });
      usedNames.add(name);
    }
  }

  return { columns, skipped };
}
