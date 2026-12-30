import { NotNoteError } from '@notnote/shared';
import type { ImportFidelityReport } from '@notnote/shared';
import { mapNotionBlocks } from './block-mapping.js';
import { comparableId, fetchBlockTree, untilAborted } from './block-tree.js';
import type { BlockTree } from './block-tree.js';
import { planImportResume } from './checkpoint-plan.js';
import type { ImportCheckpoint, ImportPass, ImportStep } from './checkpoint-plan.js';
import type { NotionClient, NotionObject } from './client.js';
import { isRecord, planDatabaseSchema } from './database-schema.js';
import type { DatabaseColumnType, PlannedDatabaseColumn } from './database-schema.js';
import { hashCanonical } from './delta-manifest.js';
import { blocksToEditorDocument } from './editor-document.js';
import type { EditorDocument } from './editor-document.js';
import { buildFidelityReport } from './fidelity-report.js';
import { planInventory, resolveBlockParents } from './inventory.js';
import type { Inventory, InventoryEntry } from './inventory.js';
import { notionPageKey, replacePageLinks, withAbsoluteLinks } from './page-links.js';
import type { NewPageLink } from './page-links.js';
import { readPageLook } from './page-look.js';
import type { PageLook } from './page-look.js';
import { mapPageProperties } from './page-properties.js';
import type { PagePropertyValue } from './page-properties.js';
import { isSafeRichTextHref } from './rich-text.js';

const CONCURRENCY = 3;
const COLUMN_HASH = 'added';
const NO_EDITOR_NODE = 'no_editor_node';
const NO_LOOK: PageLook = { icon: null, cover: null, losses: [] };
const STOPPING_CODES = [
  'invalid_token',
  'unauthorized',
  'network_error',
  'timeout',
  'target_unreachable',
];
/** The clients repeat 429 and 503 themselves, so these come only when that did not help. */
const STOPPING_STATUSES = [401, 429, 503];

export type ImportSource = Pick<
  NotionClient,
  'search' | 'listBlockChildren' | 'retrieveDatabase' | 'queryDatabase'
>;

/** Values by column name. `null` clears the value and only occurs in `updateRow`. */
export type ImportRowValues = ReadonlyMap<string, PagePropertyValue | null>;

/** `null` means that there is none, also if an earlier call with the same `key` gave one. */
export interface ImportLook {
  /** One emoji, as the API of NotNote accepts it. */
  readonly icon?: string | null;
  /** The http or https URL of an image, as the API of NotNote accepts it. */
  readonly cover?: string | null;
}

export interface CreatedImportObject {
  readonly id: string;
}

export interface CreatedRow extends CreatedImportObject {
  /** The page that belongs to the row. */
  readonly pageId: string;
}

/**
 * Where the import writes to.
 *
 * `key` identifies the object in Notion. When a call repeats a `key`, or the name of a column, the
 * target must not create another object. It applies the input to the one it created before and
 * returns that ID. This happens when the process ended, or an answer was lost, before the ID was
 * saved, and when an object that exists has a new title, parent, icon or cover.
 *
 * An error is about one object, and the import goes on without it. These errors stop the import:
 * a `status` of 401, 429 or 503, or the `code` `invalid_token`, `unauthorized`, `network_error`,
 * `timeout` or `target_unreachable`.
 */
export interface ImportTarget {
  /** `parentId` is the ID of a page, also of the page of a row, or `null` at the top level. */
  readonly createPage: (
    input: {
      readonly key: string;
      readonly parentId: string | null;
      readonly title: string;
    } & ImportLook,
  ) => Promise<CreatedImportObject>;
  readonly createDatabase: (
    input: {
      readonly key: string;
      readonly parentId: string | null;
      readonly title: string;
      /** The name of the title column, which `addProperty` does not get. */
      readonly titleColumn: string;
    } & ImportLook,
  ) => Promise<CreatedImportObject>;
  readonly addProperty: (input: {
    readonly databaseId: string;
    readonly name: string;
    readonly type: DatabaseColumnType;
  }) => Promise<unknown>;
  readonly addRow: (input: {
    readonly key: string;
    readonly databaseId: string;
    readonly values: ImportRowValues;
  }) => Promise<CreatedRow>;
  /** Changes only the given values. */
  readonly updateRow: (input: {
    readonly databaseId: string;
    readonly rowId: string;
    readonly values: ImportRowValues;
  }) => Promise<unknown>;
  /** Replaces the whole contents of the page. */
  readonly writePageDocument: (input: {
    readonly pageId: string;
    readonly document: EditorDocument;
  }) => Promise<unknown>;
  /** Returns the absolute http or https URL of a page or database that the target created. */
  readonly urlOf: (object: { readonly kind: 'page' | 'database'; readonly id: string }) => string;
}

export const IMPORT_ISSUE_STEPS = [
  'inventory',
  'create',
  'columns',
  'rows',
  'contents',
  'links',
] as const;
export type ImportIssueStep = (typeof IMPORT_ISSUE_STEPS)[number];
export type ImportIssueKind = 'simplified' | 'left_out' | 'failed';

export interface ImportIssue {
  /** The Notion ID of the page, database or row. `null` if Notion gave none. */
  readonly id: string | null;
  readonly step: ImportIssueStep;
  readonly kind: ImportIssueKind;
  /** A column name, or the Notion ID of a block or of another page. */
  readonly part: string | null;
  /** The message of the error for `failed`, else a code that can have details after a colon. */
  readonly reason: string;
}

export interface PageContentsSummary {
  readonly blocksTotal: number;
  readonly blocksNative: number;
  readonly linksTotal: number;
  readonly linksResolved: number;
  /** Notion pages and databases that the contents link to. */
  readonly targets: readonly string[];
  readonly issues: readonly ImportIssue[];
}

/** What a store keeps for one step. It is plain JSON. */
export interface ImportRecord extends ImportCheckpoint {
  /** Pass 1, except for columns. */
  readonly created?: {
    readonly id: string;
    /** `null` for a database. */
    readonly pageId: string | null;
    /** The Notion ID of the parent. */
    readonly parentId: string | null;
    /** The block of the parent that Notion named as the parent, if it did. */
    readonly blockId: string | null;
  };
  /** Passes 2 and 3. */
  readonly contents?: PageContentsSummary;
}

export interface ImportCheckpointStore {
  readonly load: () => Promise<readonly ImportRecord[]>;
  /** Replaces the record with the same `objectKey` and `pass`. Calls for others can overlap. */
  readonly save: (record: ImportRecord) => Promise<void>;
}

export interface ImportProgress {
  readonly pass: ImportPass;
  /** Grows in pass 1 when a database has rows that the search did not list. */
  readonly total: number;
  /** Includes what an earlier run completed. */
  readonly completed: number;
  readonly failed: number;
}

export interface RunImportOptions {
  readonly source: ImportSource;
  readonly target: ImportTarget;
  readonly checkpoints: ImportCheckpointStore;
  /** Stops the import. The promise then rejects with the reason of this signal. */
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: ImportProgress) => void;
  /** Milliseconds since 1970. `Date.now` by default. */
  readonly clock?: () => number;
}

export interface ImportResult {
  readonly report: ImportFidelityReport;
  /** Everything that was simplified, left out or failed, ordered by step and ID. */
  readonly issues: readonly ImportIssue[];
}

type Created = NonNullable<ImportRecord['created']>;

/** A page or row that exists in the target. */
interface PageToFill {
  readonly key: string;
  readonly id: string;
  readonly pageId: string;
  readonly lastEditedTime: string | null;
  /** Only for rows. */
  readonly row: { readonly id: string; readonly databaseId: string } | null;
  /** Columns with the URL of a Notion page, with its key. */
  readonly linkColumns: ReadonlyMap<string, string>;
}

interface Progress {
  readonly add: (count: number) => void;
  readonly finish: (isComplete: boolean) => void;
}

interface Run {
  readonly options: RunImportOptions;
  readonly issues: ImportIssue[];
  readonly records: Map<string, ImportRecord>;
  /** All pages, databases and rows by key. */
  readonly objects: Map<string, { readonly id: string; readonly title: string }>;
  /** The icons and covers of what the search listed, by key. */
  readonly looks: Map<string, PageLook>;
  readonly completeDatabases: Set<string>;
  readonly pages: Map<string, PageToFill>;
  relationsTotal: number;
  /** Throws when the import has to stop. */
  readonly check: () => void;
  readonly read: <T>(call: () => Promise<T>) => Promise<T>;
  readonly write: <T>(call: () => Promise<T>) => Promise<T>;
  readonly save: (record: ImportRecord) => Promise<void>;
  /** Returns whether the work succeeded. Only an error that affects everything is thrown. */
  readonly attempt: (
    place: Pick<ImportIssue, 'id' | 'step' | 'part'>,
    work: () => Promise<void>,
    isReported?: boolean,
  ) => Promise<boolean>;
  readonly startPass: (pass: ImportPass, total: number, completed: number) => Progress;
}

/**
 * Imports everything that the source lists, in the three passes of ADR-007.
 *
 * Run it again with the same checkpoints to continue after a stop or to repeat what failed. A step
 * without a checkpoint runs again, and so does the content of a page that was edited in between.
 *
 * After a stop no new call starts. Calls to the target that are running are awaited, so the IDs
 * they return are saved.
 */
export async function runImport(options: RunImportOptions): Promise<ImportResult> {
  const run = createRun(options);
  run.check();
  for (const record of await options.checkpoints.load()) {
    run.records.set(recordKey(record.objectKey, record.pass), record);
  }

  let inventory: Inventory | undefined;
  await run.attempt({ id: null, step: 'inventory', part: null }, async () => {
    const found = await run.read(() => options.source.search());
    inventory = planInventory(found);
    readLooks(run, found);
  });
  if (inventory === undefined) {
    const reason = run.issues.at(-1)?.reason ?? '';
    throw new NotNoteError('import_stopped', `The Notion workspace could not be listed: ${reason}`);
  }

  const blockOf = new Map(inventory.blockParents.map(({ id, blockId }) => [id, blockId]));
  inventory = await placeBlockChildren(run, inventory);
  await createContainers(run, inventory, blockOf);
  await writeContents(run);
  const newLinks = await replaceLinks(run);
  return buildResult(run, inventory, newLinks);
}

/** Uses the first object with an ID, as `planInventory` does. */
function readLooks(run: Run, found: readonly NotionObject[]): void {
  for (const object of found) {
    const { id, object: type } = object;
    if (typeof id !== 'string' || (type !== 'page' && type !== 'database')) {
      continue;
    }
    const key = comparableId(id);
    if (!run.looks.has(key)) {
      run.looks.set(key, readPageLook(object));
    }
  }
}

function recordKey(objectKey: string, pass: ImportPass): string {
  return `${pass}:${objectKey}`;
}

function createdRecord(run: Run, key: string): Created | undefined {
  return run.records.get(recordKey(key, 1))?.created;
}

function createRun(options: RunImportOptions): Run {
  const { checkpoints, signal, onProgress } = options;
  const issues: ImportIssue[] = [];
  const records = new Map<string, ImportRecord>();
  const reads = createLimiter(CONCURRENCY);
  const writes = createLimiter(CONCURRENCY);
  let stopped: { readonly reason: unknown } | null = null;

  const stop = (reason: unknown): never => {
    stopped ??= { reason };
    throw stopped.reason;
  };
  const check = (): void => {
    if (stopped !== null) {
      throw stopped.reason;
    }
    if (signal?.aborted === true) {
      stop(signal.reason);
    }
  };

  return {
    options,
    issues,
    records,
    objects: new Map(),
    looks: new Map(),
    completeDatabases: new Set(),
    pages: new Map(),
    relationsTotal: 0,
    check,
    read: (call) =>
      reads(async () => {
        check();
        return untilAborted(call(), signal);
      }),
    write: (call) =>
      writes(async () => {
        check();
        return call();
      }),
    // Has no check, because an ID that the target returned must be saved after a stop too.
    save: async (record) => {
      try {
        await checkpoints.save(record);
      } catch (error) {
        const message = `The import stopped, because a checkpoint was not saved: ${messageOf(error)}`;
        stop(new NotNoteError('checkpoint_failed', message, { cause: error }));
      }
      records.set(recordKey(record.objectKey, record.pass), record);
    },
    attempt: async (place, work, isReported = true) => {
      try {
        await work();
        return true;
      } catch (error) {
        check();
        const reason = messageOf(error);
        if (affectsEverything(error)) {
          const where = `at step "${place.step}"${place.id === null ? '' : ` of ${place.id}`}`;
          const message = `The import stopped ${where}: ${reason}. The checkpoints are kept, so it can continue.`;
          stop(new NotNoteError('import_stopped', message, { cause: error }));
        }
        if (isReported) {
          issues.push({ ...place, kind: 'failed', reason });
        }
        return false;
      }
    },
    startPass: (pass, firstTotal, firstCompleted) => {
      let total = firstTotal;
      let completed = firstCompleted;
      let failed = 0;
      const report = (): void => {
        try {
          onProgress?.({ pass, total, completed, failed });
        } catch (error) {
          stop(error);
        }
      };
      report();
      return {
        add: (count) => {
          total += count;
        },
        finish: (isComplete) => {
          if (isComplete) {
            completed += 1;
          } else {
            failed += 1;
          }
          report();
        },
      };
    },
  };
}

function createLimiter(limit: number): <T>(work: () => Promise<T>) => Promise<T> {
  const waiting: (() => void)[] = [];
  let active = 0;
  return async (work) => {
    if (active < limit) {
      active += 1;
    } else {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next === undefined) {
        active -= 1;
      } else {
        next();
      }
    }
  };
}

/** Waits for all running work before it throws, so nothing goes on after the import has ended. */
async function forEachItem<T>(
  items: readonly T[],
  work: (item: T) => Promise<void>,
): Promise<void> {
  const remaining = items.values();
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    for (const item of remaining) {
      await work(item);
    }
  });
  for (const result of await Promise.allSettled(workers)) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function affectsEverything(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code: unknown = Reflect.get(error, 'code');
  const status: unknown = Reflect.get(error, 'status');
  return (
    STOPPING_CODES.some((stopping) => stopping === code) ||
    STOPPING_STATUSES.some((stopping) => stopping === status)
  );
}

function checkedId(id: unknown): string {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new NotNoteError('invalid_response', 'The target did not return an ID');
  }
  return id;
}

function readTree(run: Run, pageId: string): Promise<BlockTree> {
  const { source } = run.options;
  return fetchBlockTree(
    { listBlockChildren: (id, options) => run.read(() => source.listBlockChildren(id, options)) },
    pageId,
  );
}

/**
 * Finds the pages of the blocks that contain pages or databases. Notion only names the block, so
 * the pages are read until every block is found. A checkpoint keeps what was found.
 */
async function placeBlockChildren(run: Run, inventory: Inventory): Promise<Inventory> {
  const owners = new Map<string, string>();
  const wanted = new Set<string>();
  for (const { id, blockId } of inventory.blockParents) {
    const created = createdRecord(run, comparableId(id));
    if (created?.blockId === blockId && created.parentId !== null) {
      owners.set(comparableId(blockId), created.parentId);
    } else {
      wanted.add(comparableId(blockId));
    }
  }
  for (const block of owners.keys()) {
    wanted.delete(block);
  }

  await forEachItem([...inventory.pages, ...inventory.rows], async ({ id }) => {
    if (wanted.size === 0) {
      return;
    }
    // Pass 2 reads the page again and reports it when that fails too.
    const place = { id, step: 'inventory', part: null } as const;
    await run.attempt(
      place,
      async () => {
        for (const block of ownBlocks(await readTree(run, id))) {
          if (wanted.delete(block)) {
            owners.set(block, id);
          }
        }
      },
      false,
    );
  });
  return resolveBlockParents(inventory, (blockId) => owners.get(comparableId(blockId)));
}

/** Leaves out the blocks in a synced copy, because they belong to the page of the original. */
function ownBlocks({ nodes }: BlockTree): string[] {
  const keys: string[] = [];
  let copyDepth = Infinity;
  for (const { id, depth, block } of nodes) {
    if (depth > copyDepth) {
      continue;
    }
    const synced = block['synced_block'];
    copyDepth = isRecord(synced) && isRecord(synced['synced_from']) ? depth : Infinity;
    keys.push(comparableId(id));
  }
  return keys;
}

/** Pass 1. Rows are created with their database, and rows without a database as pages. */
async function createContainers(
  run: Run,
  inventory: Inventory,
  blockOf: ReadonlyMap<string, string>,
): Promise<void> {
  const { target } = run.options;
  const entries = new Map<string, InventoryEntry>();
  for (const list of [inventory.pages, inventory.databases, inventory.rows]) {
    for (const entry of list) {
      entries.set(entry.id, entry);
      run.objects.set(comparableId(entry.id), { id: entry.id, title: entry.title });
    }
  }
  const databaseIds = new Set(inventory.databases.map(({ id }) => id));
  const rowsOf = new Map<string, InventoryEntry[]>();
  const databaseOfRow = new Map<string, string>();
  for (const row of inventory.rows) {
    if (row.parentId === null) {
      run.issues.push({
        id: row.id,
        step: 'rows',
        kind: 'left_out',
        part: null,
        reason: 'values_without_database',
      });
      continue;
    }
    databaseOfRow.set(row.id, row.parentId);
    const siblings = rowsOf.get(row.parentId);
    if (siblings === undefined) {
      rowsOf.set(row.parentId, [row]);
    } else {
      siblings.push(row);
    }
  }

  const progress = run.startPass(1, entries.size, 0);
  const finished = new Map<string, Promise<unknown>>();

  /** The nearest ancestor that exists in the target and is a page. */
  const findPlace = (entry: InventoryEntry): { notionId: string; pageId: string } | null => {
    let notionId = entry.parentId;
    while (notionId !== null) {
      const pageId = createdRecord(run, comparableId(notionId))?.pageId;
      if (typeof pageId === 'string') {
        return { notionId, pageId };
      }
      notionId = entries.get(notionId)?.parentId ?? null;
    }
    return null;
  };

  /** Does nothing if the object exists as it should be. Saves the ID in the same slot for writes. */
  const create = async (
    entry: InventoryEntry,
    call: (input: {
      key: string;
      parentId: string | null;
      title: string;
      icon: string | null;
      cover: string | null;
    }) => Promise<CreatedImportObject>,
  ): Promise<Created> => {
    const { id: notionId, parentId, title } = entry;
    const key = comparableId(notionId);
    const place = findPlace(entry);
    if ((place?.notionId ?? null) !== parentId) {
      run.issues.push({
        id: notionId,
        step: 'create',
        kind: 'simplified',
        part: parentId,
        reason: 'not_in_its_parent',
      });
    }
    const { icon, cover, losses } = run.looks.get(key) ?? NO_LOOK;
    for (const { reason } of losses) {
      run.issues.push({ id: notionId, step: 'create', kind: 'left_out', part: null, reason });
    }
    const contentHash = hashCanonical({ title, place: place?.notionId ?? null, icon, cover });
    const saved = run.records.get(recordKey(key, 1));
    if (saved?.created !== undefined && saved.contentHash === contentHash) {
      return saved.created;
    }
    return run.write(async () => {
      const input = { key, parentId: place?.pageId ?? null, title, icon, cover };
      const id = checkedId((await call(input)).id);
      const pageId = databaseIds.has(notionId) ? null : id;
      const created = { id, pageId, parentId, blockId: blockOf.get(notionId) ?? null };
      await run.save({ objectKey: key, pass: 1, contentHash, created });
      return created;
    });
  };

  const createPage = (entry: InventoryEntry): Promise<boolean> =>
    run.attempt({ id: entry.id, step: 'create', part: null }, async () => {
      const { id: pageId } = await create(entry, target.createPage);
      const { id, lastEditedTime } = entry;
      const key = comparableId(id);
      run.pages.set(key, { key, id, pageId, lastEditedTime, row: null, linkColumns: new Map() });
    });

  const createDatabase = async (entry: InventoryEntry): Promise<boolean> => {
    let databaseId: string | undefined;
    const columns: PlannedDatabaseColumn[] = [];
    await run.attempt({ id: entry.id, step: 'create', part: null }, async () => {
      const schema = planDatabaseSchema(
        await run.read(() => run.options.source.retrieveDatabase(entry.id)),
      );
      for (const { sourceName, notionType, reason } of schema.skipped) {
        run.issues.push({
          id: entry.id,
          step: 'columns',
          kind: 'left_out',
          part: sourceName,
          reason: `${reason}: ${notionType}`,
        });
      }
      for (const column of schema.columns) {
        if (column.type !== 'formula') {
          columns.push(column);
          continue;
        }
        // The target has no way to create a formula yet.
        run.issues.push({
          id: entry.id,
          step: 'columns',
          kind: 'left_out',
          part: column.sourceName,
          reason: `unsupported_type: ${column.type}`,
        });
      }
      const titleColumn = columns[0]?.name ?? '';
      const created = await create(entry, (input) =>
        target.createDatabase({ ...input, titleColumn }),
      );
      databaseId = created.id;
    });

    const rows = new Set((rowsOf.get(entry.id) ?? []).map(({ id }) => comparableId(id)));
    const isComplete =
      databaseId !== undefined && (await fillDatabase(entry.id, databaseId, columns, rows));
    for (const { id } of rowsOf.get(entry.id) ?? []) {
      if (rows.has(comparableId(id))) {
        const reason = isComplete
          ? 'Notion did not return the row with its database'
          : 'The database or its list of rows could not be imported';
        run.issues.push({ id, step: 'rows', kind: 'failed', part: null, reason });
        progress.finish(false);
      }
    }
    return isComplete;
  };

  /** Removes the rows it has tried to import from `expectedRows`. */
  const fillDatabase = async (
    id: string,
    databaseId: string,
    columns: readonly PlannedDatabaseColumn[],
    expectedRows: Set<string>,
  ): Promise<boolean> => {
    const usable: PlannedDatabaseColumn[] = [];
    for (const [index, column] of columns.entries()) {
      const { sourceName, name, type } = column;
      const objectKey = `${comparableId(id)}/${sourceName}`;
      const isAdded =
        index === 0 ||
        run.records.has(recordKey(objectKey, 1)) ||
        (await run.attempt({ id, step: 'columns', part: sourceName }, () =>
          run.write(async () => {
            await target.addProperty({ databaseId, name, type });
            await run.save({ objectKey, pass: 1, contentHash: COLUMN_HASH });
          }),
        ));
      if (isAdded) {
        usable.push(column);
      }
    }

    return run.attempt({ id, step: 'rows', part: null }, async () => {
      const found = await run.read(() => run.options.source.queryDatabase(id));
      const seen = new Set<string>();
      await forEachItem(found, async (row) => {
        const rowId = row.id;
        const key = typeof rowId === 'string' ? comparableId(rowId) : '';
        // Every row without an ID counts, so it gets a key that no Notion object has.
        const objectKey = key.trim() === '' ? `${id}/row/${run.objects.size}` : key;
        const isPage = run.objects.has(key) && !expectedRows.has(key);
        if (seen.has(objectKey) || isPage) {
          return;
        }
        seen.add(objectKey);
        if (!expectedRows.delete(objectKey)) {
          run.objects.set(objectKey, { id: rowId ?? '', title: '' });
          progress.add(1);
        }
        progress.finish(await importRow(run, { id, databaseId }, usable, row));
      });
    });
  };

  const containers = inventory.order.flatMap((id) => {
    const entry = entries.get(id);
    return entry === undefined || databaseOfRow.has(id) ? [] : [entry];
  });
  await forEachItem(containers, async (entry) => {
    const work = async (): Promise<void> => {
      // Parents come first in `order`, so their work has started and this never waits forever.
      const { parentId } = entry;
      await finished.get(parentId === null ? '' : (databaseOfRow.get(parentId) ?? parentId));
      if (!databaseIds.has(entry.id)) {
        progress.finish(await createPage(entry));
        return;
      }
      const isComplete = await createDatabase(entry);
      if (isComplete) {
        run.completeDatabases.add(comparableId(entry.id));
      }
      progress.finish(isComplete);
    };
    const running = work();
    finished.set(
      entry.id,
      running.catch(() => undefined),
    );
    await running;
  });
}

function importRow(
  run: Run,
  database: { readonly id: string; readonly databaseId: string },
  columns: readonly PlannedDatabaseColumn[],
  row: NotionObject,
): Promise<boolean> {
  const { target } = run.options;
  const { databaseId } = database;
  const id = typeof row.id === 'string' ? row.id : null;
  return run.attempt({ id, step: 'rows', part: null }, async () => {
    if (id === null || id.trim() === '') {
      throw new NotNoteError('invalid_response', `A row of database ${database.id} has no ID`);
    }
    const key = comparableId(id);
    const { values, empty, missing, invalid, lossy } = mapPageProperties(row, columns);
    const report = (kind: ImportIssueKind, part: string, reason: string): void => {
      run.issues.push({ id, step: 'rows', kind, part, reason });
    };
    lossy.forEach(({ name, loss }) => report('simplified', name, loss));
    invalid.forEach(({ name, reason }) => report('left_out', name, `invalid_value: ${reason}`));
    missing.forEach((name) => report('left_out', name, 'missing_value'));
    for (const reason of rowLookLosses(row)) {
      run.issues.push({ id, step: 'rows', kind: 'left_out', part: null, reason });
    }
    run.relationsTotal += countRelations(row);

    const contentHash = hashCanonical([...values]);
    const saved = run.records.get(recordKey(key, 1));
    let created = saved?.created;
    if (created === undefined) {
      created = await run.write(async () => {
        const answer = await target.addRow({ key, databaseId, values });
        const made: Created = {
          id: checkedId(answer.id),
          pageId: checkedId(answer.pageId),
          parentId: database.id,
          blockId: null,
        };
        await run.save({ objectKey: key, pass: 1, contentHash, created: made });
        return made;
      });
    } else if (saved?.contentHash !== contentHash) {
      const { id: rowId } = created;
      const cleared = [...empty, ...missing, ...invalid.map(({ name }) => name)];
      const changes = new Map([...cleared.map((name) => [name, null] as const), ...values]);
      await run.write(() => target.updateRow({ databaseId, rowId, values: changes }));
      await run.save({ objectKey: key, pass: 1, contentHash, created });
    }

    const linkColumns = new Map<string, string>();
    for (const { name, type } of columns) {
      const value = values.get(name);
      const linked = type === 'url' && typeof value === 'string' ? notionPageKey(value) : null;
      if (linked !== null) {
        linkColumns.set(name, linked);
      }
    }
    const lastEditedTime = row['last_edited_time'];
    run.objects.set(key, { id, title: String(values.get(columns[0]?.name ?? '') ?? '') });
    run.pages.set(key, {
      key,
      id,
      pageId: created.pageId ?? created.id,
      lastEditedTime: typeof lastEditedTime === 'string' ? lastEditedTime : null,
      row: { id: created.id, databaseId },
      linkColumns,
    });
  });
}

/** The target has no way to set the icon or cover of a row yet, so what could be kept is lost too. */
function rowLookLosses(row: NotionObject): string[] {
  const { icon, cover, losses } = readPageLook(row);
  return [
    ...(icon === null ? [] : ['row_icon: the import cannot set the icon of a database row yet']),
    ...(cover === null ? [] : ['row_cover: the import cannot set the cover of a database row yet']),
    ...losses.map(({ reason }) => reason),
  ];
}

/** Notion lists at most 25 pages for each property, so this can be less than there are. */
function countRelations(row: NotionObject): number {
  const properties = isRecord(row['properties']) ? Object.values(row['properties']) : [];
  let count = 0;
  for (const property of properties) {
    const related = isRecord(property) && property['type'] === 'relation' && property['relation'];
    count += Array.isArray(related) ? related.length : 0;
  }
  return count;
}

/** The time is enough to continue an import. A later sync needs more (ADR-007). */
function contentsStep({ key, lastEditedTime }: PageToFill): ImportStep {
  return { objectKey: key, pass: 2, contentHash: hashCanonical({ lastEditedTime }) };
}

/** Runs the steps without a valid checkpoint. */
async function runSteps(
  run: Run,
  pass: 2 | 3,
  steps: readonly ImportStep[],
  work: (page: PageToFill, step: ImportStep) => Promise<void>,
): Promise<void> {
  const { pending, completed } = planImportResume(steps, [...run.records.values()]);
  const progress = run.startPass(pass, steps.length, completed.length);
  await forEachItem(pending, async ({ step }) => {
    const page = run.pages.get(step.objectKey);
    if (page !== undefined) {
      const place = { id: page.id, step: pass === 2 ? 'contents' : 'links', part: null } as const;
      progress.finish(await run.attempt(place, () => work(page, step)));
    }
  });
}

/** Pass 2. Links to Notion pages stay as they are. */
async function writeContents(run: Run): Promise<void> {
  const steps = [...run.pages.values()].map(contentsStep);
  await runSteps(run, 2, steps, async (page, step) => {
    const contents = await copyContents(run, page, new Map());
    await run.save({ ...step, contents });
  });
}

/** Reads one page and writes it, so its contents are in memory only during this call. */
async function copyContents(
  run: Run,
  { id, pageId }: PageToFill,
  newLinks: ReadonlyMap<string, NewPageLink>,
): Promise<PageContentsSummary> {
  const tree = await readTree(run, id);
  const mapping = mapNotionBlocks({ nodes: tree.nodes.map(withAbsoluteLinks) });
  const links = replacePageLinks(mapping.blocks, newLinks);
  const { document, simplified } = blocksToEditorDocument(links.blocks);
  await run.write(() => run.options.target.writePageDocument({ pageId, document }));

  const issues: ImportIssue[] = [];
  const report = (kind: ImportIssueKind, part: string, reason: string): void => {
    issues.push({ id, step: 'contents', kind, part, reason });
  };
  for (const { id: part, type, reason } of mapping.placeholders) {
    report('left_out', part, `unsupported_block: ${type}, ${reason}`);
  }
  for (const { id: part, reason } of tree.skipped) {
    // The other two are no loss: the page has its own contents, and the block is a placeholder.
    if (reason !== 'separate_page' && reason !== 'unsupported') {
      report('left_out', part, `blocks_not_read: ${reason}`);
    }
  }
  for (const { blockId } of mapping.files) {
    report('left_out', blockId, 'file_not_downloaded');
  }
  mapping.lossy.forEach(({ id: part, loss }) => report('simplified', part, loss));
  links.lostAnchors.forEach((part) => report('simplified', part, 'link_to_block'));
  let withoutNode = 0;
  for (const { id: part, type, reason } of simplified) {
    const hasNoNode = reason === NO_EDITOR_NODE;
    withoutNode += hasNoNode ? 1 : 0;
    if (type !== 'unsupported' || !hasNoNode) {
      report('simplified', part, `${reason}: ${type}`);
    }
  }

  // A block that the editor shows as something else is not native. This includes placeholders.
  const blocksTotal = mapping.blocks.length;
  const { linksTotal, linksResolved } = mapping.links;
  return {
    blocksTotal,
    blocksNative: blocksTotal - withoutNode,
    linksTotal: linksTotal + links.uncounted,
    linksResolved: linksResolved + links.uncounted - links.unresolved,
    targets: links.targets,
    issues,
  };
}

function summaryOf(run: Run, page: PageToFill): PageContentsSummary | undefined {
  const step = contentsStep(page);
  const record = run.records.get(recordKey(page.key, 2));
  return record?.contentHash === step.contentHash ? record.contents : undefined;
}

function linkTargets(page: PageToFill, summary: PageContentsSummary): Set<string> {
  return new Set([...summary.targets, ...page.linkColumns.values()]);
}

/** `null` if the page has no link that can be replaced. */
function linksStep(
  run: Run,
  page: PageToFill,
  newLinks: ReadonlyMap<string, NewPageLink>,
): ImportStep | null {
  const summary = summaryOf(run, page);
  if (summary === undefined) {
    return null;
  }
  const links = [...linkTargets(page, summary)].sort().flatMap((target) => {
    const link = newLinks.get(target);
    return link === undefined ? [] : [[target, link.url, link.title]];
  });
  // A link that can be replaced only now, or a row that was written again, repeats the step.
  const written = ([1, 2] as const).map(
    (pass) => run.records.get(recordKey(page.key, pass))?.contentHash ?? null,
  );
  return links.length === 0
    ? null
    : { objectKey: page.key, pass: 3, contentHash: hashCanonical({ written, links }) };
}

/** Pass 3. Reads the pages with links again, because pass 2 does not keep their contents. */
async function replaceLinks(run: Run): Promise<ReadonlyMap<string, NewPageLink>> {
  const { target } = run.options;
  const newLinks = new Map<string, NewPageLink>();
  const targets = new Set<string>();
  for (const page of run.pages.values()) {
    const summary = summaryOf(run, page);
    for (const key of summary === undefined ? [] : linkTargets(page, summary)) {
      targets.add(key);
    }
  }
  for (const key of targets) {
    const object = run.objects.get(key);
    const created = createdRecord(run, key);
    if (object === undefined || created === undefined) {
      continue;
    }
    await run.attempt({ id: object.id, step: 'links', part: null }, async () => {
      const { id, pageId } = created;
      const url = target.urlOf(
        pageId === null ? { kind: 'database', id } : { kind: 'page', id: pageId },
      );
      if (!isSafeRichTextHref(url)) {
        throw new NotNoteError(
          'invalid_response',
          'The target did not return an http or https URL',
        );
      }
      newLinks.set(key, { url, title: object.title, ...(pageId === null ? {} : { pageId }) });
    });
  }

  const steps = [...run.pages.values()].flatMap((page) => linksStep(run, page, newLinks) ?? []);
  await runSteps(run, 3, steps, async (page, step) => {
    const summary = summaryOf(run, page);
    const values = new Map<string, string>();
    for (const [column, key] of page.linkColumns) {
      const link = newLinks.get(key);
      if (link !== undefined) {
        values.set(column, link.url);
      }
    }
    const { row } = page;
    if (row !== null && values.size > 0) {
      const { id: rowId, databaseId } = row;
      await run.write(() => target.updateRow({ databaseId, rowId, values }));
    }
    const hasLinks = summary?.targets.some((key) => newLinks.has(key)) === true;
    const contents = hasLinks ? await copyContents(run, page, newLinks) : summary;
    await run.save({ ...step, ...(contents === undefined ? {} : { contents }) });
  });
  return newLinks;
}

function buildResult(
  run: Run,
  inventory: Inventory,
  newLinks: ReadonlyMap<string, NewPageLink>,
): ImportResult {
  const issues = [...run.issues];
  let invalidObjects = 0;
  for (const { id, reason, parentId } of inventory.problems) {
    const kind =
      reason === 'invalid_object' ? 'failed' : reason === 'duplicate' ? 'left_out' : 'simplified';
    invalidObjects += kind === 'failed' ? 1 : 0;
    issues.push({ id, step: 'inventory', kind, part: parentId, reason });
  }

  const totals = { blocksTotal: 0, blocksNative: 0, linksTotal: 0, linksResolved: 0 };
  let pagesImported = run.completeDatabases.size;
  for (const page of run.pages.values()) {
    totals.linksTotal += page.linkColumns.size;
    const written = summaryOf(run, page);
    if (written === undefined) {
      continue;
    }
    pagesImported += 1;
    const step = linksStep(run, page, newLinks);
    const record = run.records.get(recordKey(page.key, 3));
    const isLinked = step !== null && record?.contentHash === step.contentHash;
    const summary = (isLinked ? record?.contents : undefined) ?? written;
    totals.blocksTotal += summary.blocksTotal;
    totals.blocksNative += summary.blocksNative;
    totals.linksTotal += summary.linksTotal;
    totals.linksResolved += summary.linksResolved;
    for (const issue of summary.issues) {
      issues.push(issue);
    }
    for (const key of page.linkColumns.values()) {
      totals.linksResolved += isLinked && newLinks.has(key) ? 1 : 0;
    }
    for (const part of linkTargets(page, summary)) {
      if (!newLinks.has(part)) {
        const reason = 'link_target_not_imported';
        issues.push({ id: page.id, step: 'links', kind: 'left_out', part, reason });
      }
    }
  }

  const unsupported = new Set<string>();
  for (const { step, kind, part, reason } of issues) {
    if (kind === 'left_out' || reason.startsWith(NO_EDITOR_NODE)) {
      unsupported.add(step === 'columns' ? `column "${part}", ${reason}` : reason);
    }
  }
  issues.sort(compareIssues);
  const clock = run.options.clock ?? Date.now;
  return {
    report: buildFidelityReport({
      pagesTotal: run.objects.size + invalidObjects,
      pagesImported,
      ...totals,
      relationsTotal: run.relationsTotal,
      relationsValid: 0,
      unsupported: [...unsupported].sort(),
      generatedAt: new Date(clock()).toISOString(),
    }),
    issues,
  };
}

/** Issues of one step of one object keep their order. */
function compareIssues(a: ImportIssue, b: ImportIssue): number {
  const steps = IMPORT_ISSUE_STEPS.indexOf(a.step) - IMPORT_ISSUE_STEPS.indexOf(b.step);
  const [first, second] = [a.id ?? '', b.id ?? ''];
  return steps || (first < second ? -1 : first > second ? 1 : 0);
}
