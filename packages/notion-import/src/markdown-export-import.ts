import { isSafeLink } from '@notnote/editor';
import type { EditorDocument, EditorNode } from '@notnote/editor';
import { NOTION_COLUMN_TYPE_MAP, isNotionColumnType } from './database-schema.js';
import type { DatabaseColumnType } from './database-schema.js';
import type {
  EditorColumn,
  EditorDocument as ImportEditorDocument,
  EditorInline,
  EditorListItem,
  EditorMark as ImportEditorMark,
  EditorNode as ImportEditorNode,
  EditorTableCell,
  EditorTableRow,
  EditorTaskItem,
  EditorText,
} from './editor-document.js';
import { exportReferenceId } from './markdown-export.js';
import type {
  MarkdownExportDatabase,
  MarkdownExportPlan,
  MarkdownExportRow,
} from './markdown-export.js';
import type { PagePropertyValue } from './page-properties.js';
import { normalizeNotionPropertyValue } from './property-values.js';
import type { NotionPropertyInput } from './property-values.js';
import type { ImportIssueStep, ImportTarget } from './run-import.js';
import { isSafeRichTextHref } from './rich-text.js';

export interface MarkdownExportImportOptions {
  /** Stops before the next call to the target. The result then holds what finished so far. */
  readonly signal?: AbortSignal;
}

export interface MarkdownExportImportFailure {
  /** The stable ID of the page, database or row of the plan. */
  readonly id: string;
  readonly step: ImportIssueStep;
  readonly kind: 'failed';
  /** The column name for a column that failed, the link target ID for a `urlOf` failure, else `null`. */
  readonly part: string | null;
  readonly reason: string;
}

export interface MarkdownExportImportLoss {
  /** The stable ID of the page, database or row of the plan. */
  readonly id: string;
  readonly step: ImportIssueStep;
  readonly kind: 'simplified' | 'left_out';
  /** The column name or the ID of a link target. */
  readonly part: string | null;
  readonly reason: string;
}

export interface MarkdownExportImportResult {
  readonly createdPages: number;
  readonly createdDatabases: number;
  readonly createdRows: number;
  readonly failures: readonly MarkdownExportImportFailure[];
  readonly losses: readonly MarkdownExportImportLoss[];
}

interface ValueConversion {
  readonly value: PagePropertyValue;
  /** Why the value became text instead of its column type, or `null` when it fit. */
  readonly reason: string | null;
}

interface RowEntry {
  readonly database: MarkdownExportDatabase;
  readonly row: MarkdownExportRow;
}

interface PendingDocument {
  readonly ownerId: string;
  readonly pageId: string;
  readonly document: EditorDocument;
}

interface LinkAnswer {
  readonly url: string | null;
  readonly reason: string;
}

interface LinkContext {
  readonly referenceIds: ReadonlySet<string>;
  readonly resolveRef: (refId: string) => LinkAnswer;
  readonly reportLost: (refId: string, reason: string) => void;
  readonly reportUnsupported: (nodeType: string) => void;
  readonly reportSimplified: (part: string, reason: string) => void;
}

const STOPPING_STATUSES: readonly number[] = [401, 429, 503];
const STOPPING_CODES: readonly string[] = ['target_unreachable', 'network_error'];
const DATABASE_COLUMN_TYPES: ReadonlySet<string> = new Set<string>(
  Object.values(NOTION_COLUMN_TYPE_MAP),
);
const CHECKBOX_TEXT: ReadonlyMap<string, boolean> = new Map([
  ['true', true],
  ['yes', true],
  ['false', false],
  ['no', false],
]);
const NUMBER_TEXT = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const UNSAFE_TEXT_CHARS = /[\0\p{Surrogate}]/gu;
const UNPAIRED_SURROGATE = /\p{Surrogate}/u;
const NUL = '\0';
const MAX_TEXT_LENGTH = 20_000;

/**
 * Writes a Markdown and CSV export plan to an `ImportTarget` in two phases.
 *
 * Phase 1 creates pages, databases with their columns, and rows in the order of `plan.order`, which
 * puts every parent before its children. Every `createPage`, `createDatabase` and `addRow` gets the
 * stable plan ID as `key`, so a target that applies `ImportTarget` idempotency creates nothing twice
 * when called again with the same plan. Within one run a finished `key` never runs again, a column
 * `addProperty` runs once per database and name, and `writePageDocument` runs at most once per page.
 *
 * Phase 2 writes each document once, after every target ID is known, so links to created pages,
 * databases and rows point to `target.urlOf` URLs in the same write. A link whose target was not
 * created becomes plain text and is reported in `losses`.
 *
 * An error on one object is recorded in `failures` by its plan ID and does not stop the rest, unless
 * its `status` is 401, 429 or 503 or its `code` is `target_unreachable` or `network_error`. A stopping
 * error (or an aborted `options.signal`) stops new calls and returns what finished. It never throws
 * for a plan from `planMarkdownExport`, and it never touches the network itself.
 */
export async function importMarkdownExport(
  plan: MarkdownExportPlan,
  target: ImportTarget,
  options: MarkdownExportImportOptions = {},
): Promise<MarkdownExportImportResult> {
  const signal = options.signal;
  const failures: MarkdownExportImportFailure[] = [];
  const losses: MarkdownExportImportLoss[] = [];

  const pageById = new Map(plan.pages.map((page) => [page.id, page]));
  const databaseById = new Map(plan.databases.map((database) => [database.id, database]));
  const rowById = new Map<string, RowEntry>();
  for (const database of plan.databases) {
    for (const row of database.rows) {
      if (!rowById.has(row.id)) rowById.set(row.id, { database, row });
    }
  }
  const referenceIds = new Set<string>([
    ...pageById.keys(),
    ...databaseById.keys(),
    ...rowById.keys(),
  ]);
  /** Target page IDs of created pages and of created rows by plan ID, and target database IDs. */
  const createdPageIds = new Map<string, string>();
  const createdDatabaseIds = new Map<string, string>();
  const usableColumns = new Map<string, Map<string, DatabaseColumnType>>();
  const finishedKeys = new Set<string>();
  const writtenPageIds = new Set<string>();
  const pending: PendingDocument[] = [];
  let createdPages = 0;
  let createdDatabases = 0;
  let createdRows = 0;
  let stopped = false;

  const aborted = (): boolean => signal?.aborted === true;
  const fail = (id: string, step: ImportIssueStep, part: string | null, reason: string): void => {
    failures.push({ id, step, kind: 'failed', part, reason });
  };
  const failError = (
    id: string,
    step: ImportIssueStep,
    part: string | null,
    error: unknown,
  ): void => {
    fail(id, step, part, error instanceof Error ? error.message : String(error));
    if (stopsImport(error)) stopped = true;
  };

  const parentFor = (id: string, planParentId: string | null): string | null => {
    if (planParentId === null) return null;
    const place = createdPageIds.get(planParentId) ?? null;
    if (place === null) {
      losses.push({
        id,
        step: 'create',
        kind: 'simplified',
        part: planParentId,
        reason: 'not_in_its_parent',
      });
    }
    return place;
  };

  for (const id of plan.order) {
    if (stopped || aborted()) break;
    if (finishedKeys.has(id)) continue;
    finishedKeys.add(id);

    const page = pageById.get(id);
    if (page !== undefined) {
      const parentId = parentFor(page.id, page.parentId);
      try {
        const created = await target.createPage({ key: page.id, parentId, title: page.title });
        const pageId = checkedId(created.id);
        createdPages += 1;
        createdPageIds.set(page.id, pageId);
        pending.push({ ownerId: page.id, pageId, document: page.document });
      } catch (error) {
        failError(page.id, 'create', null, error);
      }
      continue;
    }

    const database = databaseById.get(id);
    if (database !== undefined) {
      const columns = database.columns.map((column) => {
        const planned = planColumnType(column.type);
        if (planned.isFallback) {
          losses.push({
            id: database.id,
            step: 'columns',
            kind: 'simplified',
            part: column.name,
            reason: `unsupported_type: ${String(column.type)}`,
          });
        }
        return { name: column.name, type: planned.type };
      });

      const parentId = parentFor(database.id, database.parentId);
      let databaseId: string | undefined;
      try {
        const created = await target.createDatabase({
          key: database.id,
          parentId,
          title: database.title,
          titleColumn: columns[0]?.name ?? '',
        });
        databaseId = checkedId(created.id);
        createdDatabases += 1;
        createdDatabaseIds.set(database.id, databaseId);
      } catch (error) {
        failError(database.id, 'create', null, error);
      }
      if (databaseId === undefined) continue;

      const usable = new Map<string, DatabaseColumnType>();
      const titleColumn = columns[0];
      if (titleColumn !== undefined) usable.set(titleColumn.name, 'title');
      for (const column of columns) {
        if (stopped || aborted()) break;
        try {
          await target.addProperty({ databaseId, name: column.name, type: column.type });
          usable.set(column.name, column.type);
        } catch (error) {
          failError(database.id, 'columns', column.name, error);
        }
      }
      usableColumns.set(database.id, usable);
      continue;
    }

    const entry = rowById.get(id);
    if (entry === undefined) continue;
    const databaseId = createdDatabaseIds.get(entry.database.id);
    if (databaseId === undefined) {
      fail(entry.row.id, 'rows', null, 'The database of the row was not created');
      continue;
    }
    const usable = usableColumns.get(entry.database.id) ?? new Map<string, DatabaseColumnType>();
    const values = new Map<string, PagePropertyValue | null>();
    for (const column of entry.database.columns) {
      if (!Object.hasOwn(entry.row.values, column.name)) continue;
      const raw: unknown = entry.row.values[column.name];
      if (raw === undefined) continue;
      const type = usable.get(column.name);
      if (type === undefined) {
        losses.push({
          id: entry.row.id,
          step: 'rows',
          kind: 'left_out',
          part: column.name,
          reason: 'column_unavailable',
        });
        continue;
      }
      if (raw === null) {
        values.set(column.name, null);
        continue;
      }
      const converted = convertValue(type, raw);
      values.set(column.name, converted.value);
      if (converted.reason !== null) {
        losses.push({
          id: entry.row.id,
          step: 'rows',
          kind: 'simplified',
          part: column.name,
          reason: converted.reason,
        });
      }
    }
    try {
      const created = await target.addRow({ key: entry.row.id, databaseId, values });
      const rowPageId = checkedId(created.pageId);
      checkedId(created.id);
      createdRows += 1;
      createdPageIds.set(entry.row.id, rowPageId);
      if (entry.row.page !== null) {
        pending.push({
          ownerId: entry.row.id,
          pageId: rowPageId,
          document: entry.row.page.document,
        });
      }
    } catch (error) {
      failError(entry.row.id, 'rows', null, error);
    }
  }

  if (!stopped && !aborted()) {
    const urlCache = new Map<string, LinkAnswer>();

    for (const item of pending) {
      if (stopped || aborted()) break;
      if (writtenPageIds.has(item.pageId)) continue;
      writtenPageIds.add(item.pageId);
      const reported = new Set<string>();
      const context: LinkContext = {
        referenceIds,
        resolveRef: (refId) => {
          const cached = urlCache.get(refId);
          if (cached !== undefined) return cached;
          try {
            const answer = linkAnswerOf(refId, createdPageIds, createdDatabaseIds, target);
            urlCache.set(refId, answer);
            return answer;
          } catch (error) {
            // Only stopping `urlOf` errors leave `linkAnswerOf`; record once and unwind.
            failError(item.ownerId, 'links', refId, error);
            throw error;
          }
        },
        reportLost: (refId, reason) => {
          const key = `${reason}:${refId}`;
          if (reported.has(key)) return;
          reported.add(key);
          losses.push({
            id: item.ownerId,
            step: 'links',
            kind: 'left_out',
            part: refId,
            reason,
          });
        },
        reportUnsupported: (nodeType) => {
          const key = `block:${nodeType}`;
          if (reported.has(key)) return;
          reported.add(key);
          losses.push({
            id: item.ownerId,
            step: 'contents',
            kind: 'simplified',
            part: nodeType,
            reason: 'no_editor_node',
          });
        },
        reportSimplified: (part, reason) => {
          const key = `simplified:${reason}:${part}`;
          if (reported.has(key)) return;
          reported.add(key);
          losses.push({
            id: item.ownerId,
            step: 'contents',
            kind: 'simplified',
            part,
            reason,
          });
        },
      };
      try {
        const document = rewriteDocument(item.document, context);
        await target.writePageDocument({ pageId: item.pageId, document });
      } catch (error) {
        if (!stopped) failError(item.ownerId, 'contents', null, error);
      }
    }
  }

  return { createdPages, createdDatabases, createdRows, failures, losses };
}

function linkAnswerOf(
  refId: string,
  createdPageIds: ReadonlyMap<string, string>,
  createdDatabaseIds: ReadonlyMap<string, string>,
  target: ImportTarget,
): LinkAnswer {
  const pageId = createdPageIds.get(refId);
  const databaseId = createdDatabaseIds.get(refId);
  const targetRef =
    pageId !== undefined
      ? { kind: 'page' as const, id: pageId }
      : databaseId !== undefined
        ? { kind: 'database' as const, id: databaseId }
        : null;
  if (targetRef === null) {
    return { url: null, reason: 'link_target_not_created' };
  }
  try {
    const url = target.urlOf(targetRef);
    return isSafeRichTextHref(url)
      ? { url, reason: '' }
      : { url: null, reason: 'link_url_invalid' };
  } catch (error) {
    if (stopsImport(error)) throw error;
    return { url: null, reason: 'link_url_failed' };
  }
}

function checkedId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('The target did not return an ID');
  }
  return value;
}

function stopsImport(error: unknown): boolean {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
    return false;
  }
  const status: unknown = Reflect.get(error, 'status');
  const code: unknown = Reflect.get(error, 'code');
  return (
    (typeof status === 'number' && STOPPING_STATUSES.includes(status)) ||
    (typeof code === 'string' && STOPPING_CODES.includes(code))
  );
}

function isDatabaseColumnType(value: string): value is DatabaseColumnType {
  return DATABASE_COLUMN_TYPES.has(value);
}

function planColumnType(columnType: string): { type: DatabaseColumnType; isFallback: boolean } {
  if (isDatabaseColumnType(columnType)) {
    return { type: columnType, isFallback: false };
  }
  if (isNotionColumnType(columnType)) {
    return { type: NOTION_COLUMN_TYPE_MAP[columnType], isFallback: false };
  }
  return { type: 'text', isFallback: true };
}

function isCleanString(value: unknown, min: number, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= min &&
    value.length <= max &&
    !value.includes(NUL) &&
    !UNPAIRED_SURROGATE.test(value)
  );
}

function isCleanLabel(value: unknown): value is string {
  return isCleanString(value, 1, 200) && value.trim() !== '';
}

function cleanText(value: string): string {
  return value.slice(0, MAX_TEXT_LENGTH).replaceAll(UNSAFE_TEXT_CHARS, '');
}

function textOfValue(raw: unknown): string {
  if (typeof raw === 'string') return cleanText(raw);
  if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint') {
    return cleanText(String(raw));
  }
  if (Array.isArray(raw)) {
    return cleanText(raw.map((item: unknown) => textOfValue(item)).join(', '));
  }
  if (raw === null || raw === undefined) return '';
  return cleanText(JSON.stringify(raw) ?? String(raw));
}

function normalizedText(input: NotionPropertyInput): string | null {
  const result = normalizeNotionPropertyValue(input);
  return result.ok && typeof result.value === 'string' ? result.value : null;
}

function convertValue(type: DatabaseColumnType, raw: unknown): ValueConversion {
  const fallback = (reason: string): ValueConversion => ({ value: textOfValue(raw), reason });
  switch (type) {
    case 'title': {
      if (typeof raw === 'string') {
        if (isCleanString(raw, 1, 500)) return { value: raw, reason: null };
        return fallback('invalid_value: title');
      }
      const text = textOfValue(raw);
      return isCleanString(text, 1, 500)
        ? { value: text, reason: null }
        : fallback('invalid_value: title');
    }
    case 'text': {
      if (typeof raw !== 'string' || isCleanString(raw, 0, MAX_TEXT_LENGTH)) {
        return { value: textOfValue(raw), reason: null };
      }
      return fallback('invalid_value: text');
    }
    case 'number': {
      if (typeof raw === 'number' && Number.isFinite(raw)) return { value: raw, reason: null };
      if (typeof raw === 'string' && NUMBER_TEXT.test(raw.trim())) {
        const value = Number(raw.trim());
        if (Number.isFinite(value)) return { value, reason: null };
      }
      return fallback('invalid_value: number');
    }
    case 'checkbox': {
      if (typeof raw === 'boolean') return { value: raw, reason: null };
      if (typeof raw === 'string') {
        const found = CHECKBOX_TEXT.get(raw.trim().toLowerCase());
        if (found !== undefined) return { value: found, reason: null };
      }
      return fallback('invalid_value: checkbox');
    }
    case 'date': {
      if (typeof raw === 'string') {
        const date = normalizedText({ kind: 'date', start: raw });
        if (date !== null) return { value: date, reason: null };
      }
      return fallback('invalid_value: date');
    }
    case 'select':
    case 'status':
      return typeof raw === 'string' && isCleanLabel(raw)
        ? { value: raw, reason: null }
        : fallback(`invalid_value: ${type}`);
    case 'multi_select': {
      const items: readonly unknown[] = Array.isArray(raw)
        ? raw
        : typeof raw === 'string'
          ? raw.split(', ')
          : [];
      if (
        items.length > 0 &&
        items.length <= 20 &&
        items.every(isCleanLabel) &&
        new Set(items.map((item) => item.trim())).size === items.length
      ) {
        return { value: [...items], reason: null };
      }
      return fallback('invalid_value: multi_select');
    }
    case 'url': {
      if (typeof raw === 'string') {
        const url = normalizedText({ kind: 'url', text: raw });
        if (url !== null && isSafeRichTextHref(url)) return { value: url, reason: null };
      }
      return fallback('invalid_value: url');
    }
    case 'email': {
      if (typeof raw === 'string') {
        const email = normalizedText({ kind: 'email', text: raw });
        if (email !== null) return { value: email, reason: null };
      }
      return fallback('invalid_value: email');
    }
    case 'phone': {
      if (typeof raw === 'string') {
        const phone = normalizedText({ kind: 'phone', text: raw });
        if (phone !== null) return { value: phone, reason: null };
      }
      return fallback('invalid_value: phone');
    }
  }
}

function plainTextOf(node: EditorNode): string {
  return (node.text ?? '') + (node.content ?? []).map(plainTextOf).join('');
}

function rewriteDocument(document: EditorDocument, context: LinkContext): ImportEditorDocument {
  return { type: 'doc', content: (document.content ?? []).map((node) => toBlock(node, context)) };
}

function marksOf(node: EditorNode, context: LinkContext): { readonly marks?: ImportEditorMark[] } {
  const marks: ImportEditorMark[] = [];
  for (const mark of node.marks ?? []) {
    if (mark.type === 'link') {
      const href = mark.attrs?.['href'];
      if (typeof href !== 'string') continue;
      const exported = exportReferenceId(href);
      const refId = exported !== null ? exported : context.referenceIds.has(href) ? href : null;
      if (refId === null) {
        if (isSafeLink(href)) {
          marks.push({ type: 'link', attrs: { href } });
        } else {
          context.reportLost(href, 'link_not_allowed');
        }
        continue;
      }
      const { url, reason } = context.resolveRef(refId);
      if (url !== null) {
        marks.push({ type: 'link', attrs: { href: url } });
      } else {
        context.reportLost(refId, reason);
      }
      continue;
    }
    if (mark.type === 'color') {
      const color = mark.attrs?.['color'];
      if (typeof color === 'string') marks.push({ type: 'color', attrs: { color } });
      continue;
    }
    if (
      mark.type === 'bold' ||
      mark.type === 'italic' ||
      mark.type === 'strike' ||
      mark.type === 'underline' ||
      mark.type === 'code'
    ) {
      marks.push({ type: mark.type });
    }
  }
  return marks.length === 0 ? {} : { marks };
}

function toInline(node: EditorNode, context: LinkContext): EditorInline {
  if (node.type === 'hardBreak') return { type: 'hardBreak' };
  if (node.type === 'mention') {
    return {
      type: 'mention',
      attrs: {
        id: nullableAttr(node.attrs, 'id'),
        kind: nullableAttr(node.attrs, 'kind'),
        label: stringAttr(node.attrs, 'label') ?? node.text ?? null,
      },
    };
  }
  if (node.type !== 'text') context.reportUnsupported(node.type);
  return {
    type: 'text',
    text: node.text ?? plainTextOf(node),
    ...marksOf(node, context),
  };
}

/** The code block schema allows no marks (`marks: ''`), so every mark on code text is reported. */
function toCodeText(node: EditorNode, context: LinkContext): EditorText {
  const text = node.text ?? plainTextOf(node);
  if (text !== '') {
    for (const mark of node.marks ?? []) {
      context.reportSimplified(mark.type, 'formatting');
    }
  }
  return { type: 'text', text };
}

function sameImportMark(left: ImportEditorMark, right: ImportEditorMark): boolean {
  if (left.type !== right.type) return false;
  if (left.type === 'link' && right.type === 'link') return left.attrs.href === right.attrs.href;
  if (left.type === 'color' && right.type === 'color') {
    return left.attrs.color === right.attrs.color;
  }
  return true;
}

function sameImportMarks(
  left: readonly ImportEditorMark[] | undefined,
  right: readonly ImportEditorMark[] | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  return (
    a.length === b.length &&
    a.every((mark, index) => {
      const other = b[index];
      return other !== undefined && sameImportMark(mark, other);
    })
  );
}

function inlineList(
  nodes: readonly EditorNode[] | undefined,
  context: LinkContext,
): EditorInline[] {
  const out: EditorInline[] = [];
  for (const node of nodes ?? []) {
    const inline = toInline(node, context);
    if (inline.type === 'text' && inline.text === '') continue;
    const last = out.at(-1);
    if (
      inline.type === 'text' &&
      last?.type === 'text' &&
      sameImportMarks(last.marks, inline.marks)
    ) {
      out[out.length - 1] = { ...last, text: last.text + inline.text };
    } else {
      out.push(inline);
    }
  }
  return out;
}

function blockList(
  nodes: readonly EditorNode[] | undefined,
  context: LinkContext,
): ImportEditorNode[] {
  return (nodes ?? []).map((node) => toBlock(node, context));
}

function toListItem(node: EditorNode, context: LinkContext): EditorListItem {
  if (node.type !== 'listItem') return { type: 'listItem', content: [toBlock(node, context)] };
  return { type: 'listItem', content: blockList(node.content, context) };
}

function toTaskItem(node: EditorNode, context: LinkContext): EditorTaskItem {
  const checked = node.type === 'taskItem' && node.attrs?.['checked'] === true;
  return { type: 'taskItem', attrs: { checked }, content: blockList(node.content, context) };
}

function toTableRow(node: EditorNode, context: LinkContext): EditorTableRow {
  if (node.type !== 'tableRow') {
    return {
      type: 'tableRow',
      content: [{ type: 'tableCell', content: [toBlock(node, context)] }],
    };
  }
  return {
    type: 'tableRow',
    content: (node.content ?? []).map((cell): EditorTableCell => {
      const type = cell.type === 'tableHeader' ? 'tableHeader' : 'tableCell';
      return { type, content: blockList(cell.content, context) };
    }),
  };
}

function toColumn(node: EditorNode, context: LinkContext): EditorColumn {
  return {
    type: 'column',
    content: node.type === 'column' ? blockList(node.content, context) : [toBlock(node, context)],
  };
}

function headingLevel(value: unknown): 1 | 2 | 3 | 4 {
  return value === 2 || value === 3 || value === 4 ? value : 1;
}

function stringAttr(
  attrs: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | undefined {
  const value = attrs?.[key];
  return typeof value === 'string' ? value : undefined;
}

function textAttr(attrs: Readonly<Record<string, unknown>> | undefined, key: string): string {
  return stringAttr(attrs, key) ?? '';
}

function nullableAttr(
  attrs: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | null {
  return stringAttr(attrs, key) ?? null;
}

function safeNodeUrl(
  attrs: Readonly<Record<string, unknown>> | undefined,
  key: string,
  isSafe: (url: string) => boolean,
  nodeType: string,
  context: LinkContext,
): string {
  const value = attrs?.[key];
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'string' && isSafe(value)) return value;
  context.reportSimplified(nodeType, 'unsafe_url');
  return '';
}

function toBlock(node: EditorNode, context: LinkContext): ImportEditorNode {
  switch (node.type) {
    case 'text':
    case 'hardBreak':
      return { type: 'paragraph', content: [toInline(node, context)] };
    case 'paragraph': {
      const content = inlineList(node.content, context);
      return { type: 'paragraph', ...(content.length === 0 ? {} : { content }) };
    }
    case 'heading':
      return {
        type: 'heading',
        attrs: { level: headingLevel(node.attrs?.['level']) },
        content: inlineList(node.content, context),
      };
    case 'codeBlock':
      return {
        type: 'codeBlock',
        attrs: { language: stringAttr(node.attrs, 'language') ?? null },
        content: (node.content ?? []).map((n) => toCodeText(n, context)),
      };
    case 'blockquote':
      return { type: 'blockquote', content: blockList(node.content, context) };
    case 'bulletList':
    case 'orderedList':
      return { type: node.type, content: (node.content ?? []).map((n) => toListItem(n, context)) };
    case 'taskList':
      return { type: 'taskList', content: (node.content ?? []).map((n) => toTaskItem(n, context)) };
    case 'toggle':
      return { type: 'toggle', content: blockList(node.content, context) };
    case 'callout':
      return {
        type: 'callout',
        attrs: { icon: textAttr(node.attrs, 'icon') },
        content: blockList(node.content, context),
      };
    case 'table':
      return { type: 'table', content: (node.content ?? []).map((n) => toTableRow(n, context)) };
    case 'tableRow':
      return { type: 'table', content: [toTableRow(node, context)] };
    case 'columns':
      return { type: 'columns', content: (node.content ?? []).map((n) => toColumn(n, context)) };
    case 'column':
      return { type: 'columns', content: [toColumn(node, context)] };
    case 'syncedBlock': {
      const content = blockList(node.content, context);
      return {
        type: 'syncedBlock',
        attrs: { sourceId: nullableAttr(node.attrs, 'sourceId') },
        content: content.length === 0 ? [{ type: 'paragraph' }] : content,
      };
    }
    case 'image':
      return {
        type: 'image',
        attrs: {
          src: safeNodeUrl(node.attrs, 'src', isSafeRichTextHref, node.type, context),
          alt: nullableAttr(node.attrs, 'alt'),
        },
      };
    case 'file':
      return {
        type: 'file',
        attrs: {
          url: safeNodeUrl(node.attrs, 'url', isSafeLink, node.type, context),
          name: nullableAttr(node.attrs, 'name'),
        },
      };
    case 'bookmark':
      return {
        type: 'bookmark',
        attrs: {
          url: safeNodeUrl(node.attrs, 'url', isSafeLink, node.type, context),
          title: nullableAttr(node.attrs, 'title'),
          description: nullableAttr(node.attrs, 'description'),
        },
      };
    case 'childPage':
      return {
        type: 'childPage',
        attrs: {
          pageId: nullableAttr(node.attrs, 'pageId'),
          title: nullableAttr(node.attrs, 'title'),
        },
      };
    case 'equation':
      return { type: 'equation', attrs: { expression: nullableAttr(node.attrs, 'expression') } };
    case 'horizontalRule':
      return { type: 'horizontalRule' };
    default:
      return unsupportedPlaceholder(node, context);
  }
}

function describeAttr(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || typeof value === 'object') {
    try {
      return JSON.stringify(value) ?? '';
    } catch {
      return '';
    }
  }
  return '';
}

function unsupportedPlaceholder(node: EditorNode, context: LinkContext): ImportEditorNode {
  context.reportUnsupported(node.type);
  const attributes = Object.keys(node.attrs ?? {})
    .sort()
    .flatMap((key) => {
      const text = describeAttr(node.attrs?.[key]);
      return text === '' ? [] : [`${key}=${text}`];
    });
  const prefix = [`[${node.type}]`, ...attributes].join(' ');
  const text = plainTextOf(node);
  const label = cleanText(text === '' ? prefix : `${prefix} ${text}`);
  return { type: 'paragraph', content: [{ type: 'text', text: label }] };
}
