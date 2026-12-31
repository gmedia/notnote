import type { EditorDocument } from '@notnote/editor';
import { planDatabaseProperties } from './csv-columns.js';
import { isEmptyDocument, rewriteDocumentLinks } from './document-links.js';
import { createHttpNotionExportTarget } from './http-target.js';
import type { NotionExportTarget } from './http-target.js';
import { planMarkdownExport } from './plan-markdown-export.js';
import type {
  MarkdownExportFile,
  MarkdownExportLoss,
  MarkdownExportLossReason,
} from './plan-markdown-export.js';
import { documentToPageUpdates } from './yjs-content.js';

export const DEFAULT_MAX_FILES = 20_000;
export const DEFAULT_MAX_TEXT_BYTES = 50_000_000;

export interface NotionExportImportLimits {
  readonly maxFiles?: number;
  readonly maxTextBytes?: number;
}

export interface NotionExportImportSummary {
  readonly pagesCreated: number;
  readonly databasesCreated: number;
  readonly rowsCreated: number;
  readonly filesSkipped: number;
  readonly warnings: readonly string[];
  readonly firstPageId: string | null;
  readonly firstTopLevelPageId: string | null;
}

export interface RunNotionExportImportOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly files: readonly MarkdownExportFile[];
  readonly limits?: NotionExportImportLimits;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
  readonly target?: NotionExportTarget;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly pageUrl?: (pageId: string) => string;
  readonly databaseUrl?: (dataSourceId: string) => string;
}

const LOSS_LABELS: Readonly<Record<MarkdownExportLossReason, string>> = {
  invalid_path: 'skipped an invalid file path',
  duplicate_path: 'skipped a duplicate file path',
  not_in_its_parent: 'placed outside its original parent folder',
  database_not_read: 'could not read this CSV as a database',
  page_without_row: 'row page had no matching CSV row; added a row for it',
  several_rows_fit: 'matched several CSV rows; used the first one',
  value_left_out: 'value did not fit the column type and was left out',
  apostrophe_removed: 'removed the spreadsheet formula guard apostrophe',
  relation_as_text: 'relation shown as text',
  link_outside_export: 'link leading out of the export kept as text',
  link_target_missing: 'link target not in the export kept as text',
  link_not_allowed: 'unsafe link address kept as plain text',
  link_to_block: 'link to a block leads to the whole page',
  file_not_imported: 'attached file not uploaded',
  no_editor_node: 'block type shown as text',
  formatting: 'formatting simplified',
};

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : 'Request failed';
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw signal.reason ?? new DOMException('Import aborted', 'AbortError');
  }
}

function formatLoss(loss: MarkdownExportLoss): string {
  const detail = loss.part === null || loss.part === '' ? '' : ` (${loss.part.slice(0, 80)})`;
  return `${loss.path}: ${LOSS_LABELS[loss.reason]}${detail}`;
}

/** Removes NUL and lone surrogates and cuts to `max` UTF-16 units without splitting a pair. */
function cleanText(text: string, max: number): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0) continue;
    out += code >= 0xd800 && code <= 0xdfff ? '\uFFFD' : ch;
  }
  let cut = out.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

export function defaultPageUrl(pageId: string): string {
  const base =
    typeof window === 'undefined'
      ? 'http://localhost/'
      : `${window.location.origin}${window.location.pathname || '/'}`;
  const url = new URL(base);
  url.search = '';
  url.hash = '';
  url.searchParams.set('view', 'page');
  url.searchParams.set('page', pageId);
  return url.toString();
}

export function defaultDatabaseUrl(dataSourceId: string): string {
  const base =
    typeof window === 'undefined'
      ? 'http://localhost/'
      : `${window.location.origin}${window.location.pathname || '/'}`;
  const url = new URL(base);
  url.search = '';
  url.hash = '';
  url.searchParams.set('db', dataSourceId);
  return url.toString();
}

interface PageBodyJob {
  readonly pageId: string;
  readonly doc: EditorDocument;
  readonly label: string;
}

/**
 * Imports a planned Notion Markdown and CSV export into a workspace.
 *
 * Limits are checked by `planMarkdownExport` before any request is made. Every page is created
 * before its body updates are sent, and bodies wait until all link targets had a chance to be
 * created so links can point to real NotNote URLs. A failed page, database or row is reported in
 * `warnings` and never counted as created, and the rest of the import continues when safe.
 *
 * Throws on limit failures and when `signal` aborts.
 */
export async function runNotionExportImport(
  options: RunNotionExportImportOptions,
): Promise<NotionExportImportSummary> {
  const { signal, onProgress } = options;
  throwIfAborted(signal);

  const plan = planMarkdownExport(options.files, {
    maxFiles: options.limits?.maxFiles ?? DEFAULT_MAX_FILES,
    maxTextBytes: options.limits?.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES,
  });
  throwIfAborted(signal);

  const pageUrl = options.pageUrl ?? defaultPageUrl;
  const databaseUrl = options.databaseUrl ?? defaultDatabaseUrl;
  const target =
    options.target ??
    createHttpNotionExportTarget({
      workspaceId: options.workspaceId,
      subject: options.subject,
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });

  const warnings: string[] = [];
  const warningSet = new Set<string>();
  const addWarning = (message: string): void => {
    if (warningSet.has(message)) return;
    warningSet.add(message);
    warnings.push(message);
  };

  for (const loss of plan.losses) addWarning(formatLoss(loss));

  const skippedPaths = new Set(plan.files.map((file) => file.path));
  let duplicatePaths = 0;
  for (const loss of plan.losses) {
    if (loss.kind !== 'left_out') continue;
    if (loss.reason === 'duplicate_path') duplicatePaths += 1;
    else if (loss.reason === 'invalid_path' || loss.reason === 'database_not_read') {
      skippedPaths.add(loss.path);
    }
  }

  const pagePlanById = new Map(plan.pages.map((page) => [page.id, page]));
  const planToPageId = new Map<string, string>();
  const urlByRefId = new Map<string, string>();
  const pageBodies: PageBodyJob[] = [];

  let pagesCreated = 0;
  let databasesCreated = 0;
  let rowsCreated = 0;
  let firstPageId: string | null = null;
  let firstTopLevelPageId: string | null = null;

  const nearestCreatedParent = (start: string | null): string | null => {
    let current = start;
    const seen = new Set<string>();
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      const created = planToPageId.get(current);
      if (created !== undefined) return created;
      current = pagePlanById.get(current)?.parentId ?? null;
    }
    return null;
  };

  for (const [index, page] of plan.pages.entries()) {
    throwIfAborted(signal);
    onProgress?.(`Importing page ${index + 1} of ${plan.pages.length}...`);
    const title = cleanText(page.title.trim() || 'Untitled', 500);
    const directCreated = page.parentId === null ? null : planToPageId.get(page.parentId);
    const parentId =
      page.parentId === null ? null : (directCreated ?? nearestCreatedParent(page.parentId));
    if (page.parentId !== null && directCreated === undefined) {
      addWarning(
        `Page "${title}" was moved higher in the tree because its parent page could not be created`,
      );
    }
    try {
      const created = await target.createPage({ title, parentId });
      pagesCreated += 1;
      planToPageId.set(page.id, created.id);
      urlByRefId.set(page.id, pageUrl(created.id));
      if (firstPageId === null) firstPageId = created.id;
      if (firstTopLevelPageId === null && parentId === null) firstTopLevelPageId = created.id;
      pageBodies.push({ pageId: created.id, doc: page.document, label: `page "${title}"` });
    } catch (error) {
      if (signal?.aborted === true) throw error;
      addWarning(`Could not create page "${title}" (${page.path}): ${messageOf(error)}`);
    }
  }

  for (const [dbIndex, database] of plan.databases.entries()) {
    throwIfAborted(signal);
    const dbTitle = cleanText(database.title.trim() || 'Untitled', 200);
    const { properties, fallbacks } = planDatabaseProperties(database.columns);
    onProgress?.(`Importing database ${dbIndex + 1} of ${plan.databases.length}... (${dbTitle})`);
    for (const fallback of fallbacks) {
      addWarning(
        `Database "${dbTitle}": column "${fallback.name}" has unsupported type "${fallback.sourceType}" and was imported as text`,
      );
    }
    if (properties.length === 0) {
      addWarning(`Database "${dbTitle}" has no columns and was skipped`);
      continue;
    }

    let createdDb: { readonly id: string; readonly dataSourceId: string };
    try {
      createdDb = await target.createDatabase({ title: dbTitle, properties });
    } catch (error) {
      if (signal?.aborted === true) throw error;
      addWarning(
        `Could not create database "${dbTitle}" (${String(database.rows.length)} row(s) skipped): ${messageOf(error)}`,
      );
      continue;
    }
    databasesCreated += 1;
    urlByRefId.set(database.id, databaseUrl(createdDb.dataSourceId));

    for (const [rowIndex, row] of database.rows.entries()) {
      throwIfAborted(signal);
      onProgress?.(
        `Importing rows of "${dbTitle}" (${rowIndex + 1} of ${database.rows.length})...`,
      );
      try {
        const createdRow = await target.addRow(createdDb.dataSourceId, { ...row.values });
        rowsCreated += 1;
        if (!urlByRefId.has(row.id)) urlByRefId.set(row.id, pageUrl(createdRow.pageId));
        if (row.page !== null) {
          pageBodies.push({
            pageId: createdRow.pageId,
            doc: row.page.document,
            label: `row "${row.title}" of "${dbTitle}"`,
          });
        }
      } catch (error) {
        if (signal?.aborted === true) throw error;
        addWarning(`Could not create row "${row.title}" in "${dbTitle}": ${messageOf(error)}`);
      }
    }
  }

  const nonEmptyBodies = pageBodies.filter((job) => !isEmptyDocument(job.doc));
  for (const [index, job] of nonEmptyBodies.entries()) {
    throwIfAborted(signal);
    onProgress?.(`Writing page ${index + 1} of ${nonEmptyBodies.length}...`);
    const rewritten = rewriteDocumentLinks(job.doc, urlByRefId);
    if (rewritten.unresolved.length > 0) {
      addWarning(
        `In ${job.label}, ${String(rewritten.unresolved.length)} link(s) pointed to items that were not imported and were kept as text`,
      );
    }
    let updates: readonly string[] | null;
    try {
      updates = documentToPageUpdates(rewritten.document);
    } catch (error) {
      if (signal?.aborted === true) throw error;
      addWarning(`Page text of ${job.label} could not be prepared: ${messageOf(error)}`);
      continue;
    }
    if (updates === null) {
      addWarning(`Page text of ${job.label} is too large to save and was left out`);
      continue;
    }
    try {
      for (const update of updates) {
        throwIfAborted(signal);
        await target.appendPageUpdate(job.pageId, update);
      }
    } catch (error) {
      if (signal?.aborted === true) throw error;
      addWarning(`Page text of ${job.label} could not be saved: ${messageOf(error)}`);
    }
  }

  return {
    pagesCreated,
    databasesCreated,
    rowsCreated,
    filesSkipped: skippedPaths.size + duplicatePaths,
    warnings,
    firstPageId,
    firstTopLevelPageId,
  };
}
