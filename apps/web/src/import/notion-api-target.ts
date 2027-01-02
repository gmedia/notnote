import { NotNoteError } from '@notnote/shared';
import type { EditorDocument, EditorMark, EditorNode } from '@notnote/editor';
import type {
  DatabaseColumnType,
  EditorColumn as NotionEditorColumn,
  EditorDocument as NotionEditorDocument,
  EditorInline as NotionEditorInline,
  EditorListItem as NotionEditorListItem,
  EditorMark as NotionEditorMark,
  EditorNode as NotionEditorNode,
  EditorTableCell as NotionEditorTableCell,
  EditorTableRow as NotionEditorTableRow,
  EditorTaskItem as NotionEditorTaskItem,
  ImportLook,
  ImportRowValues,
  ImportTarget,
  PagePropertyValue,
} from '@notnote/notion-import';
import type { AddColumnType } from '../add-column-model.js';
import { ApiClientError, createHttpApiClient } from '../api.js';
import { createDatabaseClient } from '../database-client.js';
import type { PageAppearance } from '../types.js';
import { createHttpNotionExportTarget } from './http-target.js';
import { defaultDatabaseUrl, defaultPageUrl } from './runner.js';
import { indexImportedPage } from './search-text.js';
import { documentReplacementUpdates, documentToPageUpdates } from './yjs-content.js';

const API_COLUMN_TYPES: Readonly<Record<DatabaseColumnType, AddColumnType>> = {
  title: 'title',
  text: 'text',
  number: 'number',
  checkbox: 'checkbox',
  select: 'select',
  multi_select: 'multi_select',
  status: 'status',
  date: 'date',
  url: 'url',
  email: 'email',
  phone: 'phone',
};

function apiColumnType(type: DatabaseColumnType): AddColumnType {
  const mapped = API_COLUMN_TYPES[type];
  if (mapped === undefined) {
    throw new Error(`NotNote has no column type for "${String(type)}"`);
  }
  return mapped;
}

function convertMark(mark: NotionEditorMark): EditorMark {
  switch (mark.type) {
    case 'bold':
    case 'italic':
    case 'strike':
    case 'underline':
    case 'code':
      return { type: mark.type };
    case 'link':
      return { type: 'link', attrs: { href: mark.attrs.href } };
    case 'color':
      return { type: 'color', attrs: { color: mark.attrs.color } };
    default: {
      const unreachable: never = mark;
      throw new Error(`Unsupported Notion mark: ${String(unreachable)}`);
    }
  }
}

function convertInline(node: NotionEditorInline): EditorNode {
  switch (node.type) {
    case 'text':
      return {
        type: 'text',
        text: node.text,
        ...(node.marks === undefined || node.marks.length === 0
          ? {}
          : { marks: node.marks.map(convertMark) }),
      };
    case 'mention':
      return {
        type: 'mention',
        attrs: { id: node.attrs.id, kind: node.attrs.kind, label: node.attrs.label },
      };
    case 'hardBreak':
      return { type: 'hardBreak' };
    default: {
      const unreachable: never = node;
      throw new Error(`Unsupported Notion inline node: ${String(unreachable)}`);
    }
  }
}

type NotionChildNode =
  | NotionEditorNode
  | NotionEditorListItem
  | NotionEditorTaskItem
  | NotionEditorTableCell
  | NotionEditorTableRow
  | NotionEditorColumn;

function convertInlineContent(content: readonly NotionEditorInline[] | undefined): {
  readonly content?: EditorNode[];
} {
  if (content === undefined) return {};
  return { content: content.map(convertInline) };
}

function convertNode(node: NotionChildNode): EditorNode {
  switch (node.type) {
    case 'paragraph':
      return { type: 'paragraph', ...convertInlineContent(node.content) };
    case 'heading':
      return {
        type: 'heading',
        attrs: { level: node.attrs.level },
        ...convertInlineContent(node.content),
      };
    case 'codeBlock':
      return {
        type: 'codeBlock',
        attrs: { language: node.attrs.language },
        ...convertInlineContent(node.content),
      };
    case 'blockquote':
      return { type: 'blockquote', content: node.content.map(convertNode) };
    case 'listItem':
      return { type: 'listItem', content: node.content.map(convertNode) };
    case 'bulletList':
    case 'orderedList':
      return { type: node.type, content: node.content.map(convertNode) };
    case 'taskItem':
      return {
        type: 'taskItem',
        attrs: { checked: node.attrs.checked },
        content: node.content.map(convertNode),
      };
    case 'taskList':
      return { type: 'taskList', content: node.content.map(convertNode) };
    case 'toggle':
      return { type: 'toggle', content: node.content.map(convertNode) };
    case 'callout':
      return {
        type: 'callout',
        attrs: { icon: node.attrs.icon },
        content: node.content.map(convertNode),
      };
    case 'tableCell':
    case 'tableHeader':
      return { type: node.type, content: node.content.map(convertNode) };
    case 'tableRow':
      return { type: 'tableRow', content: node.content.map(convertNode) };
    case 'table':
      return { type: 'table', content: node.content.map(convertNode) };
    case 'column':
      return { type: 'column', content: node.content.map(convertNode) };
    case 'columns':
      return { type: 'columns', content: node.content.map(convertNode) };
    case 'image':
      return { type: 'image', attrs: { src: node.attrs.src, alt: node.attrs.alt } };
    case 'file':
      return { type: 'file', attrs: { url: node.attrs.url, name: node.attrs.name } };
    case 'bookmark':
      return {
        type: 'bookmark',
        attrs: {
          url: node.attrs.url,
          title: node.attrs.title,
          description: node.attrs.description,
        },
      };
    case 'childPage':
      return {
        type: 'childPage',
        attrs: { pageId: node.attrs.pageId, title: node.attrs.title },
      };
    case 'equation':
      return { type: 'equation', attrs: { expression: node.attrs.expression } };
    case 'syncedBlock':
      return {
        type: 'syncedBlock',
        attrs: { sourceId: node.attrs.sourceId },
        content: node.content.map(convertNode),
      };
    case 'horizontalRule':
      return { type: 'horizontalRule' };
    default: {
      const unreachable: never = node;
      throw new Error(`Unsupported Notion node: ${String(unreachable)}`);
    }
  }
}

/** Converts the document shape of `@notnote/notion-import` to the editor JSON shape of the web app. */
export function toEditorDocument(document: NotionEditorDocument): EditorDocument {
  return { type: 'doc', content: document.content.map(convertNode) };
}

function convertRowValue(
  name: string,
  type: DatabaseColumnType,
  value: PagePropertyValue,
): unknown {
  switch (type) {
    case 'title':
    case 'text':
    case 'select':
    case 'status':
    case 'date':
    case 'url':
    case 'email':
    case 'phone':
      if (typeof value !== 'string') {
        throw new Error(`Invalid value for column "${name}": expected text`);
      }
      return value;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`Invalid value for column "${name}": expected a finite number`);
      }
      return value;
    case 'checkbox':
      if (typeof value !== 'boolean') {
        throw new Error(`Invalid value for column "${name}": expected true or false`);
      }
      return value;
    case 'multi_select': {
      if (!Array.isArray(value)) {
        throw new Error(`Invalid value for column "${name}": expected a list of options`);
      }
      const items: readonly unknown[] = value;
      const result: string[] = [];
      for (const item of items) {
        if (typeof item !== 'string') {
          throw new Error(`Invalid value for column "${name}": expected a list of text options`);
        }
        result.push(item);
      }
      return result;
    }
    default: {
      const unreachable: never = type;
      throw new Error(`Unsupported column type "${String(unreachable)}"`);
    }
  }
}

interface PageState {
  readonly id: string;
  title: string;
  icon: string | null;
  cover: string | null;
}

interface DatabaseState {
  readonly databaseId: string;
  readonly dataSourceId: string;
  title: string;
  readonly columns: Map<string, DatabaseColumnType>;
}

interface RowState {
  readonly rowId: string;
  readonly pageId: string;
  readonly databaseId: string;
  values: Record<string, unknown>;
}

function convertRowValues(
  database: DatabaseState,
  values: ImportRowValues,
  mode: 'add' | 'update',
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [name, value] of values) {
    const type = database.columns.get(name);
    if (value === null) {
      if (mode === 'update' && type !== undefined && type !== 'title' && type !== 'checkbox') {
        result[name] = null;
      }
      continue;
    }
    if (type === undefined) {
      throw new Error(`Unknown column "${name}" for database ${database.databaseId}`);
    }
    result[name] = convertRowValue(name, type, value);
  }
  return result;
}

function sameRowValues(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) => Object.hasOwn(right, key) && JSON.stringify(left[key]) === JSON.stringify(right[key]),
  );
}

function changedRowValues(
  database: DatabaseState,
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const name of Object.keys(previous)) {
    if (Object.hasOwn(next, name)) continue;
    const type = database.columns.get(name);
    if (type !== undefined && type !== 'title' && type !== 'checkbox') patch[name] = null;
  }
  for (const [name, value] of Object.entries(next)) {
    if (
      !Object.hasOwn(previous, name) ||
      JSON.stringify(previous[name]) !== JSON.stringify(value)
    ) {
      patch[name] = value;
    }
  }
  return patch;
}

function translateTargetError(error: unknown): unknown {
  if (error instanceof ApiClientError && error.status === 403) {
    return new NotNoteError('unauthorized', error.message, { cause: error });
  }
  return error;
}

export interface HttpNotionApiTargetOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly pageUrl?: (pageId: string) => string;
  readonly databaseUrl?: (dataSourceId: string) => string;
}

export interface HttpNotionApiTarget extends ImportTarget {
  /** The first non-row page created by this target, for an "Open imported page" link. */
  readonly firstPageId: () => string | null;
  readonly createdPageCount: () => number;
  readonly createdDatabaseCount: () => number;
  readonly createdRowCount: () => number;
}

/**
 * An `ImportTarget` that writes pages, databases and rows through the NotNote HTTP API.
 *
 * Every call is idempotent by its Notion key: a repeated key updates the object it created before
 * and returns the stored ID instead of creating another object. An API refusal with 403 stops the
 * import through the `unauthorized` code; 401, 429, 503 and `network_error` keep the status or code
 * that the import stop rules check. A row value that the API refuses fails that row; no value is
 * dropped without an error.
 */
export function createHttpNotionApiTarget(
  options: HttpNotionApiTargetOptions,
): HttpNotionApiTarget {
  const rawFetch: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const requestFetch: typeof fetch = (input, init) => {
    const signal = options.signal;
    if (signal === undefined) return rawFetch(input, init);
    const existing = init?.signal;
    const combined =
      existing === undefined || existing === null ? signal : AbortSignal.any([signal, existing]);
    return rawFetch(input, { ...(init ?? {}), signal: combined });
  };
  const api = createHttpApiClient({
    subject: options.subject,
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    fetchImpl: requestFetch,
  });
  const databases = createDatabaseClient({
    workspaceId: options.workspaceId,
    subject: options.subject,
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    fetchImpl: requestFetch,
  });
  const exportTarget = createHttpNotionExportTarget({
    workspaceId: options.workspaceId,
    subject: options.subject,
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    fetchImpl: requestFetch,
  });
  const pageUrl = options.pageUrl ?? defaultPageUrl;
  const databaseUrl = options.databaseUrl ?? defaultDatabaseUrl;

  const pages = new Map<string, PageState>();
  const pageOrder: string[] = [];
  const databasesByKey = new Map<string, DatabaseState>();
  const databasesById = new Map<string, DatabaseState>();
  const rowsByKey = new Map<string, RowState>();
  const pageUpdates = new Map<string, readonly string[]>();
  let databaseCount = 0;
  let rowCount = 0;

  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw translateTargetError(error);
    }
  };

  const requireDatabase = (databaseId: string): DatabaseState => {
    const database = databasesById.get(databaseId);
    if (database === undefined) throw new Error(`Unknown database ${databaseId}`);
    return database;
  };

  const applyPageLook = async (state: PageState, look: ImportLook): Promise<void> => {
    const icon = look.icon !== undefined && look.icon !== state.icon ? look.icon : undefined;
    const cover = look.cover !== undefined && look.cover !== state.cover ? look.cover : undefined;
    if (icon === undefined && cover === undefined) return;
    const appearance: PageAppearance = {
      ...(icon === undefined ? {} : { icon }),
      ...(cover === undefined ? {} : { cover }),
    };
    const updateAppearance = api.updatePageAppearance;
    if (updateAppearance === undefined) {
      throw new Error('The API cannot change the icon or cover of a page');
    }
    await updateAppearance(state.id, appearance);
    if (icon !== undefined) state.icon = icon;
    if (cover !== undefined) state.cover = cover;
  };

  return {
    createPage: (input) =>
      guard(async () => {
        const existing = pages.get(input.key);
        if (existing !== undefined) {
          if (existing.title !== input.title) {
            await api.renamePage(existing.id, input.title);
            existing.title = input.title;
          }
          await applyPageLook(existing, input);
          return { id: existing.id };
        }
        const icon = input.icon ?? null;
        const cover = input.cover ?? null;
        const created = await api.createPage(options.workspaceId, {
          title: input.title,
          parentId: input.parentId,
          ...(icon === null ? {} : { icon }),
          ...(cover === null ? {} : { cover }),
        });
        pages.set(input.key, { id: created.id, title: input.title, icon, cover });
        pageOrder.push(created.id);
        return { id: created.id };
      }),
    createDatabase: (input) =>
      guard(async () => {
        const existing = databasesByKey.get(input.key);
        if (existing !== undefined) {
          if (existing.title !== input.title) {
            await databases.renameDatabase(existing.databaseId, input.title);
            existing.title = input.title;
          }
          return { id: existing.databaseId };
        }
        if (input.titleColumn.trim() === '') {
          throw new Error('The database has no title column name');
        }
        const created = await databases.createDatabase({
          title: input.title,
          properties: [{ name: input.titleColumn, type: 'title' }],
          ...(input.parentId === null ? {} : { parentId: input.parentId }),
        });
        const state: DatabaseState = {
          databaseId: created.id,
          dataSourceId: created.dataSourceId,
          title: input.title,
          columns: new Map<string, DatabaseColumnType>([[input.titleColumn, 'title']]),
        };
        databasesByKey.set(input.key, state);
        databasesById.set(created.id, state);
        databaseCount += 1;
        return { id: created.id };
      }),
    addProperty: (input) =>
      guard(async () => {
        const database = requireDatabase(input.databaseId);
        const type = apiColumnType(input.type);
        const existingType = database.columns.get(input.name);
        if (existingType !== undefined) {
          if (existingType === input.type) return { name: input.name, type };
          throw new Error(`Column "${input.name}" already exists with type "${existingType}"`);
        }
        if (input.type === 'title') {
          throw new Error('A database can only have one title column');
        }
        await databases.addProperty(database.dataSourceId, { name: input.name, type });
        database.columns.set(input.name, input.type);
        return { name: input.name, type };
      }),
    addRow: (input) =>
      guard(async () => {
        const database = requireDatabase(input.databaseId);
        const values = convertRowValues(database, input.values, 'add');
        const existing = rowsByKey.get(input.key);
        if (existing !== undefined) {
          if (existing.databaseId !== database.databaseId) {
            throw new Error(`Row "${input.key}" was already created in another database`);
          }
          if (!sameRowValues(existing.values, values)) {
            const patch = changedRowValues(database, existing.values, values);
            if (Object.keys(patch).length > 0) {
              await databases.updateRow(database.dataSourceId, existing.rowId, patch);
            }
            existing.values = values;
          }
          return { id: existing.rowId, pageId: existing.pageId };
        }
        const created = await databases.addRow(database.dataSourceId, values);
        rowsByKey.set(input.key, {
          rowId: created.id,
          pageId: created.pageId,
          databaseId: database.databaseId,
          values,
        });
        rowCount += 1;
        return { id: created.id, pageId: created.pageId };
      }),
    updateRow: (input) =>
      guard(async () => {
        const database = requireDatabase(input.databaseId);
        const patch = convertRowValues(database, input.values, 'update');
        if (Object.keys(patch).length === 0) return null;
        const updated = await databases.updateRow(database.dataSourceId, input.rowId, patch);
        for (const row of rowsByKey.values()) {
          if (row.rowId !== input.rowId || row.databaseId !== database.databaseId) continue;
          for (const [name, value] of Object.entries(patch)) {
            if (value === null) delete row.values[name];
            else row.values[name] = value;
          }
        }
        return updated;
      }),
    writePageDocument: (input) =>
      guard(async () => {
        const document = toEditorDocument(input.document);
        const previous = pageUpdates.get(input.pageId);
        const updates =
          previous === undefined
            ? documentToPageUpdates(document)
            : documentReplacementUpdates(previous, document);
        if (updates === null) {
          throw new Error('The page content is too large to save');
        }
        const posted = previous === undefined ? [] : [...previous];
        for (const update of updates) {
          await exportTarget.appendPageUpdate(input.pageId, update);
          posted.push(update);
          pageUpdates.set(input.pageId, posted);
        }
        const searchable = await indexImportedPage(exportTarget, input.pageId, document);
        return { updates: updates.length, searchable };
      }),
    urlOf: (object) => {
      if (object.kind === 'page') return pageUrl(object.id);
      const database = databasesById.get(object.id);
      if (database === undefined) {
        throw new Error(`Unknown database ${object.id}`);
      }
      return databaseUrl(database.dataSourceId);
    },
    firstPageId: () => pageOrder[0] ?? null,
    createdPageCount: () => pageOrder.length,
    createdDatabaseCount: () => databaseCount,
    createdRowCount: () => rowCount,
  };
}
