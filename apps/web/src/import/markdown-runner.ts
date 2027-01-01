import type { EditorDocument } from '@notnote/editor';
import { createHttpNotionExportTarget } from './http-target.js';
import { isEmptyDocument } from './document-links.js';
import { planMarkdownImportAsync } from './markdown-files.js';
import type {
  MarkdownImportInput,
  MarkdownImportLimits,
  MarkdownImportPlannedFile,
  MarkdownImportUnsupported,
} from './markdown-files.js';
import type { SearchTextResult } from '../search-text-client.js';
import { indexImportedPage } from './search-text.js';
import { documentToPageUpdates } from './yjs-content.js';

/** A new imported page sends every part at once, so it can allow more parts than a live edit. */
export const MAX_MARKDOWN_UPDATE_PARTS = 128;

export interface MarkdownImportTarget {
  readonly createPage: (input: {
    readonly title: string;
    readonly parentId: string | null;
  }) => Promise<{ readonly id: string }>;
  readonly appendPageUpdate: (pageId: string, encodedUpdate: string) => Promise<void>;
  readonly setSearchText: (pageId: string, text: string) => Promise<SearchTextResult>;
}

export type MarkdownImportFileStatus = 'created' | 'refused' | 'failed' | 'cancelled';

export interface MarkdownImportFileResult {
  readonly name: string;
  readonly title: string | null;
  readonly status: MarkdownImportFileStatus;
  readonly pageId: string | null;
  readonly message: string | null;
  readonly unsupported: readonly MarkdownImportUnsupported[];
}

export interface MarkdownImportSummary {
  /** Set when the whole selection was refused before anything was created. */
  readonly batchError: string | null;
  readonly cancelled: boolean;
  readonly files: readonly MarkdownImportFileResult[];
  readonly createdCount: number;
  readonly refusedCount: number;
  readonly failedCount: number;
  readonly cancelledCount: number;
  readonly firstPageId: string | null;
}

export interface RunMarkdownImportOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly files: readonly MarkdownImportInput[];
  readonly parentId: string | null;
  readonly limits?: MarkdownImportLimits;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
  readonly target?: MarkdownImportTarget;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : 'Request failed';
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function refusedResult(name: string, message: string): MarkdownImportFileResult {
  return {
    name,
    title: null,
    status: 'refused',
    pageId: null,
    message,
    unsupported: [],
  };
}

function failedResult(name: string, message: string): MarkdownImportFileResult {
  return {
    name,
    title: null,
    status: 'failed',
    pageId: null,
    message,
    unsupported: [],
  };
}

function batchRefusedSummary(
  batchError: string,
  files: readonly MarkdownImportPlannedFile[],
): MarkdownImportSummary {
  const results: MarkdownImportFileResult[] = [];
  for (const entry of files) {
    if (!entry.ok) results.push(refusedResult(entry.name, entry.message));
  }
  return {
    batchError,
    cancelled: false,
    files: results,
    createdCount: 0,
    refusedCount: results.length,
    failedCount: 0,
    cancelledCount: 0,
    firstPageId: null,
  };
}

function cancelledPlanningSummary(
  inputs: readonly MarkdownImportInput[],
  planned: readonly MarkdownImportPlannedFile[],
): MarkdownImportSummary {
  const results: MarkdownImportFileResult[] = [];
  let refusedCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  for (let index = 0; index < inputs.length; index += 1) {
    const entry = planned[index];
    if (entry !== undefined && !entry.ok) {
      if (entry.reason === 'conversion_failed') {
        failedCount += 1;
        results.push(failedResult(entry.name, entry.message));
      } else {
        refusedCount += 1;
        results.push(refusedResult(entry.name, entry.message));
      }
      continue;
    }
    const file = entry !== undefined && entry.ok ? entry.file : null;
    cancelledCount += 1;
    results.push({
      name: inputs[index]?.name ?? '',
      title: file?.title ?? null,
      status: 'cancelled',
      pageId: null,
      message: 'Import cancelled before this file started.',
      unsupported: file?.unsupported ?? [],
    });
  }
  return {
    batchError: null,
    cancelled: true,
    files: results,
    createdCount: 0,
    refusedCount,
    failedCount,
    cancelledCount,
    firstPageId: null,
  };
}

/**
 * Creates one page per Markdown file and writes its text through the same schema as typed text.
 *
 * Limits and per-file refusals are decided before the first request. A refused or failed file does
 * not stop the others. Aborting keeps every page that was already created, stops sending further
 * requests and reports what happened to every file.
 */
export async function runMarkdownImport(
  options: RunMarkdownImportOptions,
): Promise<MarkdownImportSummary> {
  const signal = options.signal;
  const asyncPlan = await planMarkdownImportAsync(options.files, options.limits, {
    ...(signal !== undefined ? { signal } : {}),
  });
  if (asyncPlan.batchError !== null) {
    return batchRefusedSummary(asyncPlan.batchError, asyncPlan.files);
  }
  if (asyncPlan.cancelled) {
    return cancelledPlanningSummary(options.files, asyncPlan.files);
  }
  const plan = { batchError: null, files: asyncPlan.files };

  const target: MarkdownImportTarget =
    options.target ??
    createHttpNotionExportTarget({
      workspaceId: options.workspaceId,
      subject: options.subject,
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(signal !== undefined ? { signal } : {}),
      createSignal: null,
    });

  const results: MarkdownImportFileResult[] = [];
  let cancelled = isAborted(signal);
  let createdCount = 0;
  let refusedCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  let firstPageId: string | null = null;
  const readyTotal = plan.files.filter((entry) => entry.ok).length;
  let readyIndex = 0;

  for (const entry of plan.files) {
    if (!entry.ok) {
      if (entry.reason === 'conversion_failed') {
        failedCount += 1;
        results.push(failedResult(entry.name, entry.message));
      } else {
        refusedCount += 1;
        results.push(refusedResult(entry.name, entry.message));
      }
      continue;
    }
    const { file } = entry;
    if (isAborted(signal)) cancelled = true;
    if (cancelled) {
      cancelledCount += 1;
      results.push({
        name: file.name,
        title: file.title,
        status: 'cancelled',
        pageId: null,
        message: 'Import cancelled before this file started.',
        unsupported: file.unsupported,
      });
      continue;
    }
    readyIndex += 1;
    options.onProgress?.(`Importing ${readyIndex} of ${readyTotal}: ${file.name}...`);

    let pageId: string;
    try {
      const created = await target.createPage({ title: file.title, parentId: options.parentId });
      pageId = created.id;
    } catch (error) {
      if (isAborted(signal)) {
        cancelled = true;
        cancelledCount += 1;
        results.push({
          name: file.name,
          title: file.title,
          status: 'cancelled',
          pageId: null,
          message: 'Import cancelled.',
          unsupported: file.unsupported,
        });
      } else {
        failedCount += 1;
        results.push({
          name: file.name,
          title: file.title,
          status: 'failed',
          pageId: null,
          message: `Could not create page "${file.title}": ${messageOf(error)}`,
          unsupported: file.unsupported,
        });
      }
      continue;
    }

    if (firstPageId === null) firstPageId = pageId;
    if (isAborted(signal)) {
      cancelled = true;
      createdCount += 1;
      results.push({
        name: file.name,
        title: file.title,
        status: 'created',
        pageId,
        message: 'Created, but the import was cancelled before its text was saved.',
        unsupported: file.unsupported,
      });
      continue;
    }

    let updates: readonly string[] | null = null;
    if (!isEmptyDocument(file.document)) {
      try {
        updates = documentToPageUpdates(file.document, { maxParts: MAX_MARKDOWN_UPDATE_PARTS });
      } catch (error) {
        failedCount += 1;
        results.push({
          name: file.name,
          title: file.title,
          status: 'failed',
          pageId,
          message: `Page "${file.title}" was created, but its text could not be prepared: ${messageOf(error)}`,
          unsupported: file.unsupported,
        });
        continue;
      }
      if (updates === null) {
        failedCount += 1;
        results.push({
          name: file.name,
          title: file.title,
          status: 'failed',
          pageId,
          message: `Page "${file.title}" was created, but its text is too large to save.`,
          unsupported: file.unsupported,
        });
        continue;
      }
    }

    let sentAll = true;
    let saveError: unknown = null;
    try {
      for (const update of updates ?? []) {
        if (isAborted(signal)) {
          sentAll = false;
          break;
        }
        await target.appendPageUpdate(pageId, update);
      }
    } catch (error) {
      if (isAborted(signal)) sentAll = false;
      else saveError = error;
    }
    if (isAborted(signal)) sentAll = false;
    if (saveError !== null) {
      failedCount += 1;
      results.push({
        name: file.name,
        title: file.title,
        status: 'failed',
        pageId,
        message: `Page "${file.title}" was created, but its text could not be saved: ${messageOf(saveError)}`,
        unsupported: file.unsupported,
      });
      continue;
    }
    if (!sentAll) {
      cancelled = true;
      createdCount += 1;
      results.push({
        name: file.name,
        title: file.title,
        status: 'created',
        pageId,
        message: 'Created, but the import was cancelled while saving its text.',
        unsupported: file.unsupported,
      });
      continue;
    }
    const isSearchable =
      updates === null || (await indexImportedPage(target, pageId, file.document));
    createdCount += 1;
    results.push({
      name: file.name,
      title: file.title,
      status: 'created',
      pageId,
      message: isSearchable
        ? null
        : 'the search does not find its text yet. Opening the page adds it.',
      unsupported: file.unsupported,
    });
  }

  return {
    batchError: null,
    cancelled,
    files: results,
    createdCount,
    refusedCount,
    failedCount,
    cancelledCount,
    firstPageId,
  };
}
