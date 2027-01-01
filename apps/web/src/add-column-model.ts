export const ADD_COLUMN_TYPES = [
  'title',
  'text',
  'number',
  'checkbox',
  'select',
  'multi_select',
  'status',
  'date',
  'url',
  'email',
  'phone',
  'created_time',
  'last_edited_time',
  'relation',
  'rollup',
  'formula',
] as const;

export type AddColumnType = (typeof ADD_COLUMN_TYPES)[number];

export const ADD_COLUMN_DESCRIPTIONS: Readonly<Record<AddColumnType, string>> = {
  title: 'The name of each row',
  text: 'Free text',
  number: 'A number, with an optional format',
  checkbox: 'True or false',
  select: 'One option from a list',
  multi_select: 'Several options from a list',
  status: 'One option that shows progress',
  date: 'A calendar day',
  url: 'A web address',
  email: 'An email address',
  phone: 'A phone number',
  created_time: 'When the row was created, read-only',
  last_edited_time: 'When the row last changed, read-only',
  relation: 'Links rows of another database, or of this one',
  rollup: 'Computes a value from the linked rows',
  formula: 'A value computed from other columns',
};

export const READ_ONLY_COLUMN_TYPES = [
  'created_time',
  'last_edited_time',
  'rollup',
  'formula',
] as const;

export function isReadOnlyColumnType(type: string): boolean {
  return READ_ONLY_COLUMN_TYPES.some((known) => known === type);
}

export type NewColumnDraftResult =
  | { readonly ok: true; readonly name: string; readonly type: AddColumnType }
  | { readonly ok: false; readonly message: string };

const MAX_NAME_LENGTH = 100;

export function isAddColumnType(value: unknown): value is AddColumnType {
  return ADD_COLUMN_TYPES.some((type) => type === value);
}

export function validateNewColumnDraft(
  name: string,
  type: string,
  existingNames: readonly string[],
  existingTypes: readonly string[],
): NewColumnDraftResult {
  const trimmed = name.trim();
  if (trimmed === '') return { ok: false, message: 'Column name is required' };
  if (trimmed.length > MAX_NAME_LENGTH) {
    return { ok: false, message: `Column name must be at most ${MAX_NAME_LENGTH} characters` };
  }
  if (existingNames.some((existing) => existing.trim() === trimmed)) {
    return { ok: false, message: 'Column name already exists' };
  }
  if (!isAddColumnType(type)) return { ok: false, message: 'Unknown column type' };
  if (type === 'title' && existingTypes.includes('title')) {
    return { ok: false, message: 'Database already has a title column' };
  }
  return { ok: true, name: trimmed, type };
}
