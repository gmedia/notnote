import { NotNoteError } from '@notnote/shared';
import type { NotionDatabase } from './client.js';
import { translateNotionFormula } from './formula-translation.js';
import type { FormulaReason } from './formula-translation.js';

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

/** A formula that has the same result in NotNote. */
export interface PlannedFormulaColumn {
  /** The exact Notion property key, before trimming. */
  readonly sourceName: string;
  readonly name: string;
  readonly type: 'formula';
  /** In the syntax of NotNote, with the names of the planned columns. */
  readonly expression: string;
}

export type SkippedPropertyReason =
  'unsupported_type' | 'invalid_name' | 'duplicate_name' | 'column_limit';

export interface SkippedDatabaseProperty {
  /** The exact Notion property key, before trimming. */
  readonly sourceName: string;
  readonly notionType: string;
  readonly reason: SkippedPropertyReason;
}

/** A formula with a text that does not become a column. Only `formulaReasons` is not in the others. */
export interface SkippedFormulaProperty extends SkippedDatabaseProperty {
  readonly notionType: 'formula';
  /** What cannot be translated, or why a translated formula has no column. Never empty. */
  readonly formulaReasons: readonly FormulaReason[];
}

export interface DatabaseSchemaPlan {
  readonly columns: readonly (PlannedDatabaseColumn | PlannedFormulaColumn)[];
  readonly skipped: readonly (SkippedDatabaseProperty | SkippedFormulaProperty)[];
}

interface SourceProperty {
  readonly sourceName: string;
  readonly notionType: string;
  /** An empty text if Notion gave none. */
  readonly id: string;
  /** The text of a formula. */
  readonly expression: string | null;
}

const MAX_COLUMNS = 30;
const MAX_NAME_LENGTH = 100;
const FALLBACK_TITLE_NAME = 'Name';
const NUL = '\0';
const UNPAIRED_SURROGATE = /\p{Surrogate}/u;
/** For a formula that has a translation. */
const NO_COLUMN_MESSAGES: Readonly<Record<SkippedPropertyReason, string>> = {
  unsupported_type: 'NotNote has no column for it',
  invalid_name: 'NotNote cannot use this name for a column',
  duplicate_name: 'another column has this name',
  column_limit: `a database can have at most ${MAX_COLUMNS} columns`,
};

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
    const { id, formula } = isRecord(property) ? property : {};
    const expression = isRecord(formula) ? formula['expression'] : undefined;
    return {
      sourceName,
      notionType,
      id: typeof id === 'string' ? id : '',
      expression: notionType === 'formula' && typeof expression === 'string' ? expression : null,
    };
  });
}

/**
 * Plans the columns NotNote can create for a Notion database and reports every other property.
 *
 * The title column comes first, so it also wins a name conflict with a property listed before it.
 * The other columns and `skipped` follow `Object.entries` order. A property gets the first reason
 * that applies: `unsupported_type`, `invalid_name`, `duplicate_name`, then `column_limit`. Only
 * planned columns reserve a name.
 *
 * Formulas that can be translated come after all other columns, because they use them. So they also
 * never take the name or the place of a column with values. Every formula that has a text and does not
 * become a column has `formulaReasons`.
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
  const columns: (PlannedDatabaseColumn | PlannedFormulaColumn)[] = [
    { sourceName: title.sourceName, name: titleName, type: NOTION_COLUMN_TYPE_MAP.title },
  ];
  const skipped = new Map<SourceProperty, SkippedDatabaseProperty | SkippedFormulaProperty>();
  const usedNames = new Set([titleName]);

  const skip = (
    property: SourceProperty,
    reason: SkippedPropertyReason,
    formulaReasons: readonly FormulaReason[] = [
      { part: `prop(${JSON.stringify(property.sourceName)})`, message: NO_COLUMN_MESSAGES[reason] },
    ],
  ): void => {
    const { sourceName, notionType, expression } = property;
    skipped.set(
      property,
      expression === null
        ? { sourceName, notionType, reason }
        : { sourceName, notionType: 'formula', reason, formulaReasons },
    );
  };
  const add = (
    property: SourceProperty,
    content:
      Pick<PlannedDatabaseColumn, 'type'> | Pick<PlannedFormulaColumn, 'type' | 'expression'>,
  ): void => {
    const { sourceName } = property;
    const name = sourceName.trim();
    if (!isValidColumnName(name)) {
      skip(property, 'invalid_name');
    } else if (usedNames.has(name)) {
      skip(property, 'duplicate_name');
    } else if (columns.length >= MAX_COLUMNS) {
      skip(property, 'column_limit');
    } else {
      columns.push({ sourceName, name, ...content });
      usedNames.add(name);
    }
  };

  for (const property of properties) {
    if (property === title) {
      continue;
    }
    const { notionType, expression } = property;
    if (isNotionColumnType(notionType)) {
      add(property, { type: NOTION_COLUMN_TYPE_MAP[notionType] });
    } else if (expression === null) {
      skip(property, 'unsupported_type');
    }
  }

  const columnNames = new Map(columns.map(({ sourceName, name }) => [sourceName, name]));
  const sources = properties.map(({ id, sourceName, notionType }) => ({
    id,
    name: sourceName,
    type: notionType,
    columnName: columnNames.get(sourceName) ?? null,
  }));
  for (const property of properties) {
    if (property.expression === null) {
      continue;
    }
    const translation = translateNotionFormula(property.expression, sources);
    if (translation.ok) {
      add(property, { type: 'formula', expression: translation.expression });
    } else {
      skip(property, 'unsupported_type', translation.reasons);
    }
  }

  return { columns, skipped: properties.flatMap((property) => skipped.get(property) ?? []) };
}
