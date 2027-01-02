import { runImport } from '@notnote/notion-import';
import type {
  ImportCheckpointStore,
  ImportIssueStep,
  ImportProgress,
  ImportRecord,
  ImportResult,
  ImportSource,
  ImportTarget,
} from '@notnote/notion-import';
import { createNotionProxySource, parseNotionPageIdOrUrl } from './notion-api-source.js';
import { createHttpNotionApiTarget } from './notion-api-target.js';

const PASS_STEPS: Readonly<Record<ImportProgress['pass'], ImportIssueStep>> = {
  1: 'create',
  2: 'contents',
  3: 'links',
};

const PASS_LABELS: Readonly<Record<ImportProgress['pass'], string>> = {
  1: 'pages and databases',
  2: 'page contents',
  3: 'links',
};

export interface NotionApiImportProgress {
  readonly pass: ImportProgress['pass'];
  readonly step: ImportIssueStep;
  readonly completed: number;
  readonly total: number;
  readonly failed: number;
  /** A stable sentence for the status area, such as "Importing pages and databases: 3 of 12". */
  readonly message: string;
}

export interface NotionApiImportCounts {
  readonly pagesImported: number;
  readonly pagesTotal: number;
  readonly blocksNative: number;
  readonly blocksTotal: number;
  readonly blocksPlaceholder: number;
  readonly linksResolved: number;
  readonly linksTotal: number;
  readonly relationsValid: number;
  readonly relationsTotal: number;
  readonly unsupportedCount: number;
  readonly issueCount: number;
  readonly pagesCreated: number;
  readonly databasesCreated: number;
  readonly rowsCreated: number;
}

export interface NotionApiImportResult {
  readonly result: ImportResult;
  readonly firstPageId: string | null;
  readonly counts: NotionApiImportCounts;
}

type RunnerTarget = ImportTarget & {
  readonly firstPageId?: () => string | null;
  readonly createdPageCount?: () => number;
  readonly createdDatabaseCount?: () => number;
  readonly createdRowCount?: () => number;
};

export interface NotionApiImportOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly token: string;
  /** A Notion page link or ID. Empty or missing imports everything shared with the integration. */
  readonly rootPageId?: string | null;
  readonly maxPages?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: NotionApiImportProgress) => void;
  readonly fetchImpl?: typeof fetch;
  readonly baseUrl?: string;
  readonly clock?: () => number;
  readonly pageUrl?: (pageId: string) => string;
  readonly databaseUrl?: (dataSourceId: string) => string;
  /** Test seams. The default source and target use the Notion proxy and the NotNote API. */
  readonly source?: ImportSource;
  readonly target?: RunnerTarget;
  readonly checkpoints?: ImportCheckpointStore;
}

export class NotionApiImportCancelledError extends Error {
  constructor(options?: ErrorOptions) {
    super('Import cancelled', options);
    this.name = 'NotionApiImportCancelledError';
  }
}

/** Keeps the records of one run in memory, replacing a record with the same object key and pass. */
export function createMemoryCheckpointStore(): ImportCheckpointStore {
  const records = new Map<string, ImportRecord>();
  const keyOf = (record: ImportRecord): string => `${String(record.pass)}:${record.objectKey}`;
  return {
    load: () => Promise.resolve([...records.values()]),
    save: (record) => {
      records.set(keyOf(record), record);
      return Promise.resolve();
    },
  };
}

function toUiProgress(progress: ImportProgress): NotionApiImportProgress {
  const step = PASS_STEPS[progress.pass];
  return {
    ...progress,
    step,
    message: `Importing ${PASS_LABELS[progress.pass]}: ${progress.completed} of ${progress.total}`,
  };
}

/**
 * Imports the Notion workspace or one root page through the Notion proxy into a NotNote workspace.
 *
 * Throws `NotionApiImportCancelledError` when `signal` aborts, including an abort that arrives
 * while a request is running. Other failures are rethrown with their original message and code.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export async function runNotionApiImport(
  options: NotionApiImportOptions,
): Promise<NotionApiImportResult> {
  const { signal } = options;
  if (isAborted(signal)) {
    throw new NotionApiImportCancelledError({ cause: signal?.reason });
  }
  const rootPageId =
    options.rootPageId === undefined ||
    options.rootPageId === null ||
    options.rootPageId.trim() === ''
      ? undefined
      : parseNotionPageIdOrUrl(options.rootPageId);
  const source: ImportSource =
    options.source ??
    createNotionProxySource({
      workspaceId: options.workspaceId,
      subject: options.subject,
      token: options.token,
      ...(rootPageId === undefined ? {} : { rootPageId }),
      ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(signal === undefined ? {} : { signal }),
    });
  const target: RunnerTarget =
    options.target ??
    createHttpNotionApiTarget({
      workspaceId: options.workspaceId,
      subject: options.subject,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(signal === undefined ? {} : { signal }),
      ...(options.pageUrl === undefined ? {} : { pageUrl: options.pageUrl }),
      ...(options.databaseUrl === undefined ? {} : { databaseUrl: options.databaseUrl }),
    });
  const checkpoints = options.checkpoints ?? createMemoryCheckpointStore();

  try {
    const result = await runImport({
      source,
      target,
      checkpoints,
      ...(signal === undefined ? {} : { signal }),
      ...(options.onProgress === undefined
        ? {}
        : {
            onProgress: (progress: ImportProgress) => options.onProgress?.(toUiProgress(progress)),
          }),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    });
    const { report, issues } = result;
    return {
      result,
      firstPageId: target.firstPageId?.() ?? null,
      counts: {
        pagesImported: report.pagesImported,
        pagesTotal: report.pagesTotal,
        blocksNative: report.blocksNative,
        blocksTotal: report.blocksTotal,
        blocksPlaceholder: report.blocksPlaceholder,
        linksResolved: report.linksResolved,
        linksTotal: report.linksTotal,
        relationsValid: report.relationsValid,
        relationsTotal: report.relationsTotal,
        unsupportedCount: report.unsupported.length,
        issueCount: issues.length,
        pagesCreated: target.createdPageCount?.() ?? 0,
        databasesCreated: target.createdDatabaseCount?.() ?? 0,
        rowsCreated: target.createdRowCount?.() ?? 0,
      },
    };
  } catch (error) {
    if (isAborted(signal)) {
      throw new NotionApiImportCancelledError({ cause: error });
    }
    throw error;
  }
}
