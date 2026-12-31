import { documentToBlocks } from '@notnote/editor';
import type { CsvColumnType, EditorDocument, EditorMark, EditorNode } from '@notnote/editor';
import { NotNoteError } from '@notnote/shared';
import { describe, expect, it } from 'vitest';
import { importMarkdownExport, planMarkdownExport } from '../src/index.js';
import type {
  DatabaseColumnType,
  ImportTarget,
  MarkdownExportFile,
  MarkdownExportPlan,
  PagePropertyValue,
} from '../src/index.js';

type WriteInput = Parameters<ImportTarget['writePageDocument']>[0];
type WrittenDocument = WriteInput['document'];

interface FakePage {
  readonly id: string;
  readonly key: string;
  parentId: string | null;
  title: string;
}

interface FakeDatabase {
  readonly id: string;
  readonly key: string;
  readonly title: string;
  readonly titleColumn: string;
  readonly columns: Map<string, DatabaseColumnType>;
}

interface FakeRow {
  readonly id: string;
  readonly pageId: string;
  readonly key: string;
  readonly databaseId: string;
  values: Map<string, PagePropertyValue | null>;
}

/** A recording `ImportTarget` that honours the interface's idempotency by `key` and column name. */
function createFakeTarget() {
  const pages = new Map<string, FakePage>();
  const pageIdByKey = new Map<string, string>();
  const databases = new Map<string, FakeDatabase>();
  const databaseIdByKey = new Map<string, string>();
  const rows = new Map<string, FakeRow>();
  const rowIdByKey = new Map<string, string>();
  const documents: { pageId: string; document: WrittenDocument }[] = [];
  const documentByPage = new Map<string, WrittenDocument>();
  const writeCounts = new Map<string, number>();
  const createPageInputs: { key: string; parentId: string | null; title: string }[] = [];
  const createDatabaseInputs: {
    key: string;
    parentId: string | null;
    title: string;
    titleColumn: string;
  }[] = [];
  const addPropertyInputs: { databaseId: string; name: string; type: DatabaseColumnType }[] = [];
  const addRowKeys: string[] = [];
  const addRowInputs: {
    key: string;
    databaseId: string;
    values: Map<string, PagePropertyValue | null>;
  }[] = [];
  const urlOfCalls: { kind: 'page' | 'database'; id: string }[] = [];
  let newPages = 0;
  let newDatabases = 0;
  let newRows = 0;
  let newColumns = 0;

  const hooks = {
    before: (_method: string, _subject: string): void => {},
  };

  const target: ImportTarget = {
    async createPage(input) {
      createPageInputs.push({ key: input.key, parentId: input.parentId, title: input.title });
      hooks.before('createPage', input.key);
      const existingId = pageIdByKey.get(input.key);
      const existing = existingId === undefined ? undefined : pages.get(existingId);
      if (existing !== undefined) {
        existing.parentId = input.parentId;
        existing.title = input.title;
        return { id: existing.id };
      }
      const id = `page-${newPages + 1}`;
      newPages += 1;
      pages.set(id, { id, key: input.key, parentId: input.parentId, title: input.title });
      pageIdByKey.set(input.key, id);
      return { id };
    },
    async createDatabase(input) {
      createDatabaseInputs.push({
        key: input.key,
        parentId: input.parentId,
        title: input.title,
        titleColumn: input.titleColumn,
      });
      hooks.before('createDatabase', input.key);
      const existingId = databaseIdByKey.get(input.key);
      if (existingId !== undefined) return { id: existingId };
      const id = `db-${newDatabases + 1}`;
      newDatabases += 1;
      databases.set(id, {
        id,
        key: input.key,
        title: input.title,
        titleColumn: input.titleColumn,
        columns: new Map([[input.titleColumn, 'title']]),
      });
      databaseIdByKey.set(input.key, id);
      return { id };
    },
    async addProperty(input) {
      addPropertyInputs.push({ ...input });
      hooks.before('addProperty', `${input.databaseId}:${input.name}`);
      const database = databases.get(input.databaseId);
      if (database === undefined) throw new Error(`Missing database ${input.databaseId}`);
      if (!database.columns.has(input.name)) newColumns += 1;
      database.columns.set(input.name, input.type);
      return {};
    },
    async addRow(input) {
      addRowKeys.push(input.key);
      addRowInputs.push({
        key: input.key,
        databaseId: input.databaseId,
        values: new Map(input.values),
      });
      hooks.before('addRow', input.key);
      const existingId = rowIdByKey.get(input.key);
      const existing = existingId === undefined ? undefined : rows.get(existingId);
      if (existing !== undefined) {
        existing.values = new Map(input.values);
        return { id: existing.id, pageId: existing.pageId };
      }
      const id = `row-${newRows + 1}`;
      const pageId = `row-page-${newRows + 1}`;
      newRows += 1;
      rows.set(id, {
        id,
        pageId,
        key: input.key,
        databaseId: input.databaseId,
        values: new Map(input.values),
      });
      rowIdByKey.set(input.key, id);
      return { id, pageId };
    },
    updateRow() {
      throw new Error('updateRow is not part of this import');
    },
    async writePageDocument(input) {
      documents.push({ pageId: input.pageId, document: input.document });
      hooks.before('writePageDocument', input.pageId);
      documentByPage.set(input.pageId, input.document);
      writeCounts.set(input.pageId, (writeCounts.get(input.pageId) ?? 0) + 1);
      return {};
    },
    urlOf(object) {
      urlOfCalls.push({ ...object });
      return `https://notnote.example/${object.kind}/${object.id}`;
    },
  };

  const pageTargetId = (key: string): string => {
    const id = pageIdByKey.get(key);
    if (id === undefined) throw new Error(`No page for ${key}`);
    return id;
  };
  const rowByKey = (key: string): FakeRow => {
    const id = rowIdByKey.get(key);
    const row = id === undefined ? undefined : rows.get(id);
    if (row === undefined) throw new Error(`No row for ${key}`);
    return row;
  };
  const databaseTargetId = (key: string): string => {
    const id = databaseIdByKey.get(key);
    if (id === undefined) throw new Error(`No database for ${key}`);
    return id;
  };
  const databaseByKey = (key: string): FakeDatabase => {
    const database = databases.get(databaseTargetId(key));
    if (database === undefined) throw new Error(`No database object for ${key}`);
    return database;
  };
  const stateSize = (): { pages: number; databases: number; rows: number; columns: number } => ({
    pages: pages.size,
    databases: databases.size,
    rows: rows.size,
    columns: [...databases.values()].reduce((sum, database) => sum + database.columns.size, 0),
  });
  const totals = () => ({ newPages, newDatabases, newRows, newColumns });

  return {
    target,
    pages,
    databases,
    rows,
    documents,
    documentByPage,
    writeCounts,
    createPageInputs,
    createDatabaseInputs,
    addPropertyInputs,
    addRowKeys,
    addRowInputs,
    urlOfCalls,
    hooks,
    pageTargetId,
    rowByKey,
    databaseTargetId,
    databaseByKey,
    stateSize,
    totals,
  };
}

const hex = (number: number): string => number.toString(16).padStart(32, '0');
const P1 = hex(1);
const P2 = hex(2);
const P3 = hex(3);
const DB = hex(4);
const R1 = hex(5);
const DB2 = hex(6);

const file = (path: string, ...lines: readonly string[]): MarkdownExportFile => ({
  path,
  text: lines.join('\n'),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textList(document: unknown): { text: string; hrefs: string[] }[] {
  const out: { text: string; hrefs: string[] }[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isRecord(value)) return;
    if (value['type'] === 'text' && typeof value['text'] === 'string') {
      const marks = Array.isArray(value['marks']) ? value['marks'] : [];
      const hrefs = marks.flatMap((mark: unknown): string[] => {
        if (!isRecord(mark) || mark['type'] !== 'link') return [];
        const attrs = mark['attrs'];
        const href = isRecord(attrs) ? attrs['href'] : undefined;
        return typeof href === 'string' ? [href] : [];
      });
      out.push({ text: value['text'], hrefs });
    }
    visit(value['content']);
  };
  visit(isRecord(document) ? document['content'] : []);
  return out;
}

function singleDatabase(plan: MarkdownExportPlan) {
  const [database] = plan.databases;
  if (database === undefined || plan.databases.length !== 1) {
    throw new Error('Expected exactly one database');
  }
  return database;
}

describe('importMarkdownExport', () => {
  it('is exported from the package index', () => {
    expect(typeof importMarkdownExport).toBe('function');
  });

  it('creates nested pages in plan order with created parent IDs and writes each document once', async () => {
    const plan = planMarkdownExport([
      file(`Plan ${P1}/Child ${P2}/Grand ${P3}.md`, '# Grand', '', 'Grand body'),
      file(`Plan ${P1}/Child ${P2}.md`, '# Child', '', 'Child body'),
      file(`Plan ${P1}.md`, '# Plan', '', 'Root body'),
    ]);
    expect(plan.order).toEqual([P1, P2, P3]);

    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result).toEqual({
      createdPages: 3,
      createdDatabases: 0,
      createdRows: 0,
      failures: [],
      losses: [],
    });
    expect(fake.createPageInputs).toEqual([
      { key: P1, parentId: null, title: 'Plan' },
      { key: P2, parentId: fake.pageTargetId(P1), title: 'Child' },
      { key: P3, parentId: fake.pageTargetId(P2), title: 'Grand' },
    ]);
    expect(fake.documents.map(({ pageId }) => pageId)).toEqual([
      fake.pageTargetId(P1),
      fake.pageTargetId(P2),
      fake.pageTargetId(P3),
    ]);
    for (const page of plan.pages) {
      expect(fake.documentByPage.get(fake.pageTargetId(page.id))).toEqual(page.document);
    }
    expect(fake.writeCounts.size).toBe(3);
    expect([...fake.writeCounts.values()]).toEqual([1, 1, 1]);
  });

  it('creates a database with columns in order, typed row values, and row page documents', async () => {
    const plan = planMarkdownExport([
      file(`Home ${P1}.md`, '# Home'),
      file(
        `Home ${P1}/Tasks ${DB}.csv`,
        'Name,Points,Done,Due',
        'First,3,Yes,2026-05-01',
        'Second,0,No,2026-05-02',
      ),
      file(
        `Home ${P1}/Tasks ${DB}/First ${R1}.md`,
        '# First',
        '',
        'Points: 3',
        'Done: Yes',
        'Due: 2026-05-01',
        '',
        'Row body text',
      ),
    ]);
    const database = singleDatabase(plan);
    const [firstRow, secondRow] = database.rows;
    if (firstRow === undefined || secondRow === undefined) throw new Error('Expected two rows');
    expect(firstRow.page).not.toBeNull();
    expect(secondRow.page).toBeNull();

    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.createdPages).toBe(1);
    expect(result.createdDatabases).toBe(1);
    expect(result.createdRows).toBe(2);
    expect(result.failures).toEqual([]);
    expect(result.losses).toEqual([]);
    expect(fake.databaseByKey(DB).titleColumn).toBe('Name');
    expect(fake.createDatabaseInputs).toEqual([
      {
        key: DB,
        parentId: fake.pageTargetId(P1),
        title: 'Tasks',
        titleColumn: 'Name',
      },
    ]);
    expect(fake.addPropertyInputs).toEqual([
      { databaseId: fake.databaseTargetId(DB), name: 'Name', type: 'title' },
      { databaseId: fake.databaseTargetId(DB), name: 'Points', type: 'number' },
      { databaseId: fake.databaseTargetId(DB), name: 'Done', type: 'checkbox' },
      { databaseId: fake.databaseTargetId(DB), name: 'Due', type: 'date' },
    ]);
    expect(fake.addRowKeys).toEqual([firstRow.id, secondRow.id]);
    expect(fake.rowByKey(firstRow.id).values.get('Name')).toBe('First');
    expect(Object.fromEntries(fake.rowByKey(firstRow.id).values)).toEqual({
      Name: 'First',
      Points: 3,
      Done: true,
      Due: '2026-05-01',
    });
    expect(Object.fromEntries(fake.rowByKey(secondRow.id).values)).toEqual({
      Name: 'Second',
      Points: 0,
      Done: false,
      Due: '2026-05-02',
    });

    const rowPageId = fake.rowByKey(firstRow.id).pageId;
    expect(rowPageId).not.toBe(fake.rowByKey(firstRow.id).id);
    expect(fake.documentByPage.get(rowPageId)).toEqual(firstRow.page?.document);
    expect(fake.documentByPage.has(fake.rowByKey(secondRow.id).pageId)).toBe(false);
    expect(fake.documents).toHaveLength(2);
  });

  it('rewrites links to created pages, databases and row pages to urlOf URLs and keeps web links', async () => {
    const plan = planMarkdownExport([
      file(
        `Start ${P1}.md`,
        '# Start',
        '',
        `[B](Page%20${P2}.md) [D](Db%20${DB}.csv) [R](Db%20${DB}/Row%20${R1}.md) [Web](https://example.com/keep)`,
      ),
      file(`Page ${P2}.md`, '# Page', '', `Back [start](Start%20${P1}.md)`),
      file(`Db ${DB}.csv`, 'Name', 'Row'),
      file(`Db ${DB}/Row ${R1}.md`, '# Row'),
    ]);
    const start = plan.pages.find(({ id }) => id === P1);
    const page = plan.pages.find(({ id }) => id === P2);
    if (start === undefined || page === undefined) throw new Error('Expected pages');
    expect(start.references).toEqual([P2, DB, R1]);

    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.failures).toEqual([]);
    expect(result.losses).toEqual([]);
    expect(textList(fake.documentByPage.get(fake.pageTargetId(P1)))).toEqual([
      { text: 'B', hrefs: [`https://notnote.example/page/${fake.pageTargetId(P2)}`] },
      { text: ' ', hrefs: [] },
      { text: 'D', hrefs: [`https://notnote.example/database/${fake.databaseTargetId(DB)}`] },
      { text: ' ', hrefs: [] },
      { text: 'R', hrefs: [`https://notnote.example/page/${fake.rowByKey(R1).pageId}`] },
      { text: ' ', hrefs: [] },
      { text: 'Web', hrefs: ['https://example.com/keep'] },
    ]);
    expect(textList(fake.documentByPage.get(fake.pageTargetId(P2)))).toEqual([
      { text: 'Back ', hrefs: [] },
      { text: 'start', hrefs: [`https://notnote.example/page/${fake.pageTargetId(P1)}`] },
    ]);
    expect(JSON.stringify(fake.documents)).not.toContain('notnote-export:');
  });

  it('rewrites bare reference IDs in link hrefs as well as notnote-export: hrefs', async () => {
    const base = planMarkdownExport([
      file(`One ${P1}.md`, '# One', '', `[Go](Two%20${P2}.md)`),
      file(`Two ${P2}.md`, '# Two'),
    ]);
    const bareHrefNode = (node: EditorNode): EditorNode => ({
      ...node,
      ...(node.marks === undefined
        ? {}
        : {
            marks: node.marks.map((mark: EditorMark): EditorMark =>
              mark.type === 'link' && mark.attrs?.['href'] === `notnote-export:${P2}`
                ? { ...mark, attrs: { href: P2 } }
                : mark,
            ),
          }),
      ...(node.content === undefined ? {} : { content: node.content.map(bareHrefNode) }),
    });
    const plan: MarkdownExportPlan = {
      ...base,
      pages: base.pages.map((page) =>
        page.id === P1
          ? {
              ...page,
              document: { ...page.document, content: page.document.content.map(bareHrefNode) },
            }
          : page,
      ),
    };
    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);
    expect(result.losses).toEqual([]);
    expect(textList(fake.documentByPage.get(fake.pageTargetId(P1)))).toEqual([
      { text: 'Go', hrefs: [`https://notnote.example/page/${fake.pageTargetId(P2)}`] },
    ]);
  });

  it('records a failing page by its plan ID, continues others, and turns its links into plain text', async () => {
    const plan = planMarkdownExport([
      file(`One ${P1}.md`, '# One', '', `See [Broken](Broken%20${P2}.md) now`),
      file(`Broken ${P2}.md`, '# Broken', '', 'Broken body'),
      file(`Broken ${P2}/Child ${P3}.md`, '# Child', '', 'Child body'),
    ]);
    const one = plan.pages.find(({ id }) => id === P1);
    const child = plan.pages.find(({ id }) => id === P3);
    if (one === undefined || child === undefined) throw new Error('Expected pages');
    expect(child.parentId).toBe(P2);

    const fake = createFakeTarget();
    fake.hooks.before = (method, subject) => {
      if (method === 'createPage' && subject === P2) throw new Error('create failed for broken');
    };
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.createdPages).toBe(2);
    expect(result.createdDatabases).toBe(0);
    expect(result.failures).toEqual([
      { id: P2, step: 'create', kind: 'failed', part: null, reason: 'create failed for broken' },
    ]);
    expect(fake.createPageInputs.find(({ key }) => key === P3)).toEqual({
      key: P3,
      parentId: null,
      title: 'Child',
    });
    expect(fake.documentByPage.has(fake.pageTargetId(P3))).toBe(true);
    expect(result.losses).toContainEqual({
      id: P1,
      step: 'links',
      kind: 'left_out',
      part: P2,
      reason: 'link_target_not_created',
    });
    expect(textList(fake.documentByPage.get(fake.pageTargetId(P1)))).toEqual([
      { text: 'See Broken now', hrefs: [] },
    ]);
    expect(JSON.stringify(fake.documentByPage.get(fake.pageTargetId(P1)))).not.toContain(
      'notnote-export:',
    );
  });

  it('records writePageDocument failures and goes on writing other pages once each', async () => {
    const plan = planMarkdownExport([
      file(`A ${P1}.md`, '# A', '', 'Alpha'),
      file(`B ${P2}.md`, '# B', '', 'Beta'),
      file(`C ${P3}.md`, '# C', '', 'Gamma'),
    ]);
    const fake = createFakeTarget();
    fake.hooks.before = (method, subject) => {
      if (method === 'writePageDocument' && subject === fake.pageTargetId(P2)) {
        throw new Error('write refused');
      }
    };
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.createdPages).toBe(3);
    expect(result.failures).toEqual([
      { id: P2, step: 'contents', kind: 'failed', part: null, reason: 'write refused' },
    ]);
    expect(fake.documents).toHaveLength(3);
    expect(fake.writeCounts.get(fake.pageTargetId(P1))).toBe(1);
    expect(fake.writeCounts.get(fake.pageTargetId(P2))).toBeUndefined();
    expect(fake.writeCounts.get(fake.pageTargetId(P3))).toBe(1);
  });

  it('maps a column type without a DatabaseColumnType to text and reports the loss', async () => {
    const base = planMarkdownExport([file(`Db ${DB}.csv`, 'Name,Points', 'First,3')]);
    const unsupportedType: CsvColumnType = 'files' as CsvColumnType;
    const plan: MarkdownExportPlan = {
      ...base,
      databases: base.databases.map((database) => ({
        ...database,
        columns: database.columns.map((column) =>
          column.name === 'Points' ? { ...column, type: unsupportedType } : column,
        ),
      })),
    };
    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.failures).toEqual([]);
    expect(fake.addPropertyInputs).toEqual([
      { databaseId: fake.databaseTargetId(DB), name: 'Name', type: 'title' },
      { databaseId: fake.databaseTargetId(DB), name: 'Points', type: 'text' },
    ]);
    const [row] = singleDatabase(base).rows;
    if (row === undefined) throw new Error('Expected a row');
    expect(Object.fromEntries(fake.rowByKey(row.id).values)).toEqual({
      Name: 'First',
      Points: '3',
    });
    expect(result.losses).toEqual([
      {
        id: DB,
        step: 'columns',
        kind: 'simplified',
        part: 'Points',
        reason: 'unsupported_type: files',
      },
    ]);
  });

  it('turns values that do not fit their column type into text and reports each', async () => {
    const base = planMarkdownExport([
      file(`Db ${DB}.csv`, 'Name,Points,Done,Due', 'First,3,Yes,2026-05-01'),
    ]);
    const row = singleDatabase(base).rows[0];
    if (row === undefined) throw new Error('Expected a row');
    const plan: MarkdownExportPlan = {
      ...base,
      databases: base.databases.map((database) => ({
        ...database,
        rows: database.rows.map((item) =>
          item.id === row.id
            ? {
                ...item,
                values: { ...item.values, Points: 'oops', Done: 'maybe', Due: '2026-02-30' },
              }
            : item,
        ),
      })),
    };
    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.failures).toEqual([]);
    expect(result.createdRows).toBe(1);
    expect(Object.fromEntries(fake.rowByKey(row.id).values)).toEqual({
      Name: 'First',
      Points: 'oops',
      Done: 'maybe',
      Due: '2026-02-30',
    });
    expect(result.losses).toEqual([
      {
        id: row.id,
        step: 'rows',
        kind: 'simplified',
        part: 'Points',
        reason: 'invalid_value: number',
      },
      {
        id: row.id,
        step: 'rows',
        kind: 'simplified',
        part: 'Done',
        reason: 'invalid_value: checkbox',
      },
      { id: row.id, step: 'rows', kind: 'simplified', part: 'Due', reason: 'invalid_value: date' },
    ]);
  });

  it('keeps importing after column and database failures and records failed rows by ID', async () => {
    const plan = planMarkdownExport([
      file(`Db ${DB}.csv`, 'Name,Points,Done', 'One,5,Yes'),
      file(`Other ${DB2}.csv`, 'Name,Note', 'Two,text'),
    ]);
    const [firstDb, secondDb] = plan.databases;
    if (firstDb === undefined || secondDb === undefined) throw new Error('Expected two databases');
    const failedRow = firstDb.rows[0];
    const keptRow = secondDb.rows[0];
    if (failedRow === undefined || keptRow === undefined) throw new Error('Expected rows');

    const fake = createFakeTarget();
    fake.hooks.before = (method, subject) => {
      if (method === 'addProperty' && subject.endsWith(':Points'))
        throw new Error('no Points column');
    };
    const first = await importMarkdownExport(plan, fake.target);

    expect(first.createdDatabases).toBe(2);
    expect(first.createdRows).toBe(2);
    expect(first.failures).toEqual([
      {
        id: DB,
        step: 'columns',
        kind: 'failed',
        part: 'Points',
        reason: 'no Points column',
      },
    ]);
    expect(fake.addPropertyInputs.map(({ name }) => name)).toEqual([
      'Name',
      'Points',
      'Done',
      'Name',
      'Note',
    ]);
    expect(fake.databaseByKey(DB).columns.has('Points')).toBe(false);
    expect(fake.databaseByKey(DB).columns.has('Done')).toBe(true);
    expect(Object.fromEntries(fake.rowByKey(failedRow.id).values)).toEqual({
      Name: 'One',
      Done: true,
    });
    expect(first.losses).toEqual([
      {
        id: failedRow.id,
        step: 'rows',
        kind: 'left_out',
        part: 'Points',
        reason: 'column_unavailable',
      },
    ]);

    const secondFake = createFakeTarget();
    secondFake.hooks.before = (method, subject) => {
      if (method === 'createDatabase' && subject === DB) throw new Error('database refused');
    };
    const second = await importMarkdownExport(plan, secondFake.target);
    expect(second.createdDatabases).toBe(1);
    expect(second.createdRows).toBe(1);
    expect(second.failures).toEqual([
      { id: DB, step: 'create', kind: 'failed', part: null, reason: 'database refused' },
      {
        id: failedRow.id,
        step: 'rows',
        kind: 'failed',
        part: null,
        reason: 'The database of the row was not created',
      },
    ]);
    expect(secondFake.rowByKey(keptRow.id)).toBeDefined();
    expect(secondFake.rows.size).toBe(1);
  });

  it.each([
    ['status 401', Object.assign(new Error('s401'), { status: 401 })],
    ['status 429', Object.assign(new Error('s429'), { status: 429 })],
    ['status 503', Object.assign(new Error('s503'), { status: 503 })],
    ['code target_unreachable', new NotNoteError('target_unreachable', 'unreachable')],
    ['code network_error', new NotNoteError('network_error', 'offline')],
  ])('stops new calls and returns the result on a stopping error: %s', async (_label, failure) => {
    const plan = planMarkdownExport([
      file(`A ${P1}.md`, '# A'),
      file(`B ${P2}.md`, '# B'),
      file(`C ${P3}.md`, '# C'),
    ]);
    expect(plan.order).toEqual([P1, P2, P3]);
    const fake = createFakeTarget();
    fake.hooks.before = (method, subject) => {
      if (method === 'createPage' && subject === P2) throw failure;
    };

    const result = await importMarkdownExport(plan, fake.target);

    expect(fake.createPageInputs.map(({ key }) => key)).toEqual([P1, P2]);
    expect(result.createdPages).toBe(1);
    expect(fake.documents).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ id: P2, step: 'create', reason: failure.message });
  });

  it('does not stop on errors outside the stop rule, such as status 500', async () => {
    const plan = planMarkdownExport([
      file(`A ${P1}.md`, '# A'),
      file(`B ${P2}.md`, '# B'),
      file(`C ${P3}.md`, '# C'),
    ]);
    const fake = createFakeTarget();
    fake.hooks.before = (method, subject) => {
      if (method === 'createPage' && subject === P2) {
        throw Object.assign(new Error('server error'), { status: 500 });
      }
    };
    const result = await importMarkdownExport(plan, fake.target);
    expect(fake.createPageInputs.map(({ key }) => key)).toEqual([P1, P2, P3]);
    expect(result.createdPages).toBe(2);
    expect(result.failures).toHaveLength(1);
    expect(fake.documents).toHaveLength(2);
  });

  it('stops cleanly before new calls when options.signal is aborted', async () => {
    const plan = planMarkdownExport([file(`A ${P1}.md`, '# A'), file(`B ${P2}.md`, '# B')]);
    const controller = new AbortController();
    const fake = createFakeTarget();
    fake.hooks.before = (method) => {
      if (method === 'createPage') controller.abort();
    };
    const result = await importMarkdownExport(plan, fake.target, { signal: controller.signal });
    expect(result.createdPages).toBe(1);
    expect(fake.createPageInputs).toHaveLength(1);
    expect(result.failures).toEqual([]);
  });

  it('creates no second page, database, column or row when called again with the same target', async () => {
    const plan = planMarkdownExport([
      file(`Home ${P1}.md`, '# Home'),
      file(`Home ${P1}/Sub ${P3}.md`, '# Sub'),
      file(`Home ${P1}/Tasks ${DB}.csv`, 'Name,Done', 'One,Yes', 'Two,No'),
      file(`Home ${P1}/Tasks ${DB}/One ${R1}.md`, '# One', '', 'Row text'),
    ]);
    const database = singleDatabase(plan);
    const fake = createFakeTarget();

    const first = await importMarkdownExport(plan, fake.target);
    expect(first).toMatchObject({ createdPages: 2, createdDatabases: 1, createdRows: 2 });
    expect(first.failures).toEqual([]);
    const sizeAfterFirst = fake.stateSize();
    const totalsAfterFirst = fake.totals();
    const docsAfterFirst = new Map(fake.documentByPage);
    expect(fake.databaseByKey(DB).columns.size).toBe(database.columns.length);

    const second = await importMarkdownExport(plan, fake.target);
    expect(second).toEqual(first);
    expect(fake.stateSize()).toEqual(sizeAfterFirst);
    expect(fake.totals()).toEqual(totalsAfterFirst);
    expect(fake.databaseByKey(DB).columns.size).toBe(database.columns.length);
    expect(fake.documentByPage).toEqual(docsAfterFirst);
  });

  it('keeps a set of finished keys and never writes one page twice within a run', async () => {
    const plan = planMarkdownExport([
      file(`Home ${P1}.md`, '# Home'),
      file(`Home ${P1}/Tasks ${DB}.csv`, 'Name', 'One'),
      file(`Home ${P1}/Tasks ${DB}/One ${R1}.md`, '# One', '', 'Body'),
    ]);
    const repeatedOrder: MarkdownExportPlan = {
      ...plan,
      order: [...plan.order, ...plan.order],
    };
    const fake = createFakeTarget();
    const result = await importMarkdownExport(repeatedOrder, fake.target);

    expect(result.failures).toEqual([]);
    expect(fake.createPageInputs.map(({ key }) => key)).toEqual([P1]);
    expect(fake.addRowKeys).toEqual([R1]);
    expect(fake.documents).toHaveLength(2);
    expect([...fake.writeCounts.values()]).toEqual([1, 1]);
    for (const count of fake.writeCounts.values()) {
      expect(count).toBe(1);
    }
  });

  it('calls addProperty for a one-column title database and dedupes by column name across runs', async () => {
    const plan = planMarkdownExport([file(`Only ${DB}.csv`, 'Name', 'First', 'Second')]);
    expect(singleDatabase(plan).columns.map(({ name, type }) => [name, type])).toEqual([
      ['Name', 'title'],
    ]);

    const fake = createFakeTarget();
    const first = await importMarkdownExport(plan, fake.target);

    expect(first).toEqual({
      createdPages: 0,
      createdDatabases: 1,
      createdRows: 2,
      failures: [],
      losses: [],
    });
    expect(fake.createDatabaseInputs).toEqual([
      { key: DB, parentId: null, title: 'Only', titleColumn: 'Name' },
    ]);
    expect(fake.addPropertyInputs).toEqual([
      { databaseId: fake.databaseTargetId(DB), name: 'Name', type: 'title' },
    ]);
    expect(fake.databaseByKey(DB).columns.size).toBe(1);
    expect([...fake.rows.values()].map((row) => Object.fromEntries(row.values))).toEqual([
      { Name: 'First' },
      { Name: 'Second' },
    ]);

    const sizeAfterFirst = fake.stateSize();
    const second = await importMarkdownExport(plan, fake.target);
    expect(second).toEqual(first);
    expect(fake.stateSize()).toEqual(sizeAfterFirst);
    expect(fake.databaseByKey(DB).columns.size).toBe(1);
  });

  it('resolves only the direct plan parent and uses null when that parent failed', async () => {
    const plan = planMarkdownExport([
      file(`A ${P1}.md`, '# A'),
      file(`A ${P1}/B ${P2}.md`, '# B'),
      file(`A ${P1}/B ${P2}/C ${P3}.md`, '# C'),
      file(`A ${P1}/B ${P2}/Tasks ${DB}.csv`, 'Name', 'Row one'),
    ]);
    const child = plan.pages.find(({ id }) => id === P3);
    const nestedDb = plan.databases.find(({ id }) => id === DB);
    if (child === undefined || nestedDb === undefined)
      throw new Error('Expected child and database');
    expect(child.parentId).toBe(P2);
    expect(nestedDb.parentId).toBe(P2);

    const fake = createFakeTarget();
    fake.hooks.before = (method, subject) => {
      if (method === 'createPage' && subject === P2) throw new Error('B failed');
    };
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.failures).toEqual([
      { id: P2, step: 'create', kind: 'failed', part: null, reason: 'B failed' },
    ]);
    expect(fake.createPageInputs).toEqual([
      { key: P1, parentId: null, title: 'A' },
      { key: P2, parentId: fake.pageTargetId(P1), title: 'B' },
      { key: P3, parentId: null, title: 'C' },
    ]);
    expect(fake.createDatabaseInputs).toEqual([
      { key: DB, parentId: null, title: 'Tasks', titleColumn: 'Name' },
    ]);
    expect(fake.pageTargetId(P3)).toBeDefined();
    expect(fake.databaseTargetId(DB)).toBeDefined();
    expect(result.losses).toEqual([
      {
        id: P3,
        step: 'create',
        kind: 'simplified',
        part: P2,
        reason: 'not_in_its_parent',
      },
      {
        id: DB,
        step: 'create',
        kind: 'simplified',
        part: P2,
        reason: 'not_in_its_parent',
      },
    ]);
  });

  it('preserves null row cells as null without conversion losses', async () => {
    const base = planMarkdownExport([
      file(`Db ${DB}.csv`, 'Name,Points,Due,Note', 'First,3,2026-05-01,hello'),
    ]);
    const row = singleDatabase(base).rows[0];
    if (row === undefined) throw new Error('Expected a row');
    const values = { ...row.values };
    Reflect.set(values, 'Points', null);
    Reflect.set(values, 'Due', null);
    Reflect.set(values, 'Note', null);
    const plan: MarkdownExportPlan = {
      ...base,
      databases: base.databases.map((database) => ({
        ...database,
        rows: database.rows.map((item) => (item.id === row.id ? { ...item, values } : item)),
      })),
    };

    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.failures).toEqual([]);
    expect(result.losses).toEqual([]);
    expect(result.createdRows).toBe(1);
    expect(Object.fromEntries(fake.rowByKey(row.id).values)).toEqual({
      Name: 'First',
      Points: null,
      Due: null,
      Note: null,
    });
  });

  it('preserves supported syncedBlock and mention nodes with their attributes', async () => {
    const base = planMarkdownExport([file(`Doc ${P1}.md`, '# Doc', '', 'Original')]);
    const document: EditorDocument = {
      type: 'doc',
      content: [
        {
          type: 'syncedBlock',
          attrs: { sourceId: 'source-9' },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Synced body' }] }],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Hi ' },
            { type: 'mention', attrs: { id: 'user-1', kind: 'user', label: 'Budi' } },
            { type: 'text', text: '!' },
          ],
        },
        { type: 'syncedBlock', attrs: {}, content: [] },
      ],
    };
    const plan: MarkdownExportPlan = {
      ...base,
      pages: base.pages.map((page) => (page.id === P1 ? { ...page, document } : page)),
    };

    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.failures).toEqual([]);
    expect(result.losses).toEqual([]);
    expect(fake.documentByPage.get(fake.pageTargetId(P1))).toEqual({
      type: 'doc',
      content: [
        {
          type: 'syncedBlock',
          attrs: { sourceId: 'source-9' },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Synced body' }] }],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Hi ' },
            { type: 'mention', attrs: { id: 'user-1', kind: 'user', label: 'Budi' } },
            { type: 'text', text: '!' },
          ],
        },
        {
          type: 'syncedBlock',
          attrs: { sourceId: null },
          content: [{ type: 'paragraph' }],
        },
      ],
    });
  });

  it('emits explicit placeholders with type and attributes and reports losses for unsupported nodes', async () => {
    const base = planMarkdownExport([file(`Doc ${P1}.md`, '# Doc', '', 'Original')]);
    const document: EditorDocument = {
      type: 'doc',
      content: [
        { type: 'unsupported', attrs: { blockType: 'equation', expression: 'x^2' } },
        { type: 'unsupported', attrs: { blockType: 'unsupported' } },
        {
          type: 'mysteryBlock',
          attrs: { label: 'custom', meta: { size: 2 } },
          content: [{ type: 'text', text: 'inner words' }],
        },
      ],
    };
    const plan: MarkdownExportPlan = {
      ...base,
      pages: base.pages.map((page) => (page.id === P1 ? { ...page, document } : page)),
    };

    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.failures).toEqual([]);
    expect(result.losses).toEqual([
      {
        id: P1,
        step: 'contents',
        kind: 'simplified',
        part: 'unsupported',
        reason: 'no_editor_node',
      },
      {
        id: P1,
        step: 'contents',
        kind: 'simplified',
        part: 'mysteryBlock',
        reason: 'no_editor_node',
      },
    ]);
    const written = fake.documentByPage.get(fake.pageTargetId(P1));
    expect(written).toEqual({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '[unsupported] blockType=equation expression=x^2' }],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '[unsupported] blockType=unsupported' }],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '[mysteryBlock] label=custom meta={"size":2} inner words' },
          ],
        },
      ],
    });
    const reread = documentToBlocks(written);
    expect(reread.unsupported.size).toBe(0);
    expect(reread.blocks.map(({ type }) => type)).toEqual(['paragraph', 'paragraph', 'paragraph']);
  });

  it('keeps safe external links and turns unsafe external link addresses into reported text', async () => {
    const base = planMarkdownExport([
      file(
        `Start ${P1}.md`,
        '# Start',
        '',
        `[Mail](mailto:team@example.com) [Web](https://example.com/ok)`,
      ),
    ]);
    const injectUnsafeHref = (node: EditorNode): EditorNode => {
      const marks = (node.marks ?? []).map((mark: EditorMark): EditorMark =>
        mark.type === 'link' && mark.attrs?.['href'] === 'https://example.com/ok'
          ? { ...mark, attrs: { href: 'javascript:alert(1)' } }
          : mark,
      );
      return {
        ...node,
        ...(node.marks === undefined ? {} : { marks }),
        ...(node.content === undefined ? {} : { content: node.content.map(injectUnsafeHref) }),
      };
    };
    const plan: MarkdownExportPlan = {
      ...base,
      pages: base.pages.map((page) =>
        page.id === P1
          ? {
              ...page,
              document: { ...page.document, content: page.document.content.map(injectUnsafeHref) },
            }
          : page,
      ),
    };

    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.failures).toEqual([]);
    expect(result.losses).toEqual([
      {
        id: P1,
        step: 'links',
        kind: 'left_out',
        part: 'javascript:alert(1)',
        reason: 'link_not_allowed',
      },
    ]);
    expect(textList(fake.documentByPage.get(fake.pageTargetId(P1)))).toEqual([
      { text: 'Mail', hrefs: ['mailto:team@example.com'] },
      { text: ' Web', hrefs: [] },
    ]);
  });

  it.each([
    ['status 401', Object.assign(new Error('url 401'), { status: 401 })],
    ['status 429', Object.assign(new Error('url 429'), { status: 429 })],
    ['status 503', Object.assign(new Error('url 503'), { status: 503 })],
    ['code target_unreachable', new NotNoteError('target_unreachable', 'url unreachable')],
    ['code network_error', new NotNoteError('network_error', 'url offline')],
  ])(
    'stops on a stopping urlOf error and records a failure instead of a loss: %s',
    async (_label, failure) => {
      const plan = planMarkdownExport([
        file(`A ${P1}.md`, '# A', '', `[One](B%20${P2}.md) [Two](C%20${P3}.md)`),
        file(`B ${P2}.md`, '# B'),
        file(`C ${P3}.md`, '# C'),
      ]);
      const fake = createFakeTarget();
      const urlCalls: { kind: 'page' | 'database'; id: string }[] = [];
      const target: ImportTarget = {
        ...fake.target,
        urlOf(object) {
          urlCalls.push({ ...object });
          throw failure;
        },
      };

      const result = await importMarkdownExport(plan, target);

      expect(result.createdPages).toBe(3);
      expect(result.failures).toEqual([
        { id: P1, step: 'links', kind: 'failed', part: P2, reason: failure.message },
      ]);
      expect(result.losses).toEqual([]);
      expect(urlCalls).toEqual([{ kind: 'page', id: fake.pageTargetId(P2) }]);
      expect(fake.documents).toEqual([]);
    },
  );

  it('turns non-stopping urlOf failures into link losses and keeps writing documents', async () => {
    const plan = planMarkdownExport([
      file(`A ${P1}.md`, '# A', '', `[One](B%20${P2}.md) [Two](C%20${P3}.md)`),
      file(`B ${P2}.md`, '# B', '', `[Back](C%20${P3}.md)`),
      file(`C ${P3}.md`, '# C'),
    ]);
    const fake = createFakeTarget();
    const target: ImportTarget = {
      ...fake.target,
      urlOf(object) {
        if (object.kind === 'page' && object.id === fake.pageTargetId(P2)) {
          throw Object.assign(new Error('url lookup down'), { status: 500 });
        }
        return fake.target.urlOf(object);
      },
    };

    const result = await importMarkdownExport(plan, target);

    expect(result.failures).toEqual([]);
    expect(result.losses).toEqual([
      { id: P1, step: 'links', kind: 'left_out', part: P2, reason: 'link_url_failed' },
    ]);
    expect(fake.documents).toHaveLength(3);
    expect(textList(fake.documentByPage.get(fake.pageTargetId(P1)))).toEqual([
      { text: 'One ', hrefs: [] },
      { text: 'Two', hrefs: [`https://notnote.example/page/${fake.pageTargetId(P3)}`] },
    ]);
    expect(textList(fake.documentByPage.get(fake.pageTargetId(P2)))).toEqual([
      { text: 'Back', hrefs: [`https://notnote.example/page/${fake.pageTargetId(P3)}`] },
    ]);
  });

  it('strips unsafe node URL attributes from image, file and bookmark and reports them', async () => {
    const base = planMarkdownExport([file(`Doc ${P1}.md`, '# Doc', '', 'Original')]);
    const document: EditorDocument = {
      type: 'doc',
      content: [
        { type: 'image', attrs: { src: 'https://example.com/ok.png', alt: 'ok' } },
        { type: 'image', attrs: { src: 'javascript:alert(1)', alt: 'bad image' } },
        {
          type: 'bookmark',
          attrs: { url: 'javascript:alert(1)', title: 'Bad bookmark', description: 'keep me' },
        },
        {
          type: 'bookmark',
          attrs: {
            url: 'https://example.com/page',
            title: 'Good bookmark',
            description: null,
          },
        },
        { type: 'file', attrs: { url: 'data:text/html,hello', name: 'bad.html' } },
        { type: 'file', attrs: { url: 'mailto:files@example.com', name: 'mail' } },
      ],
    };
    const plan: MarkdownExportPlan = {
      ...base,
      pages: base.pages.map((page) => (page.id === P1 ? { ...page, document } : page)),
    };

    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.failures).toEqual([]);
    expect(result.losses).toEqual([
      { id: P1, step: 'contents', kind: 'simplified', part: 'image', reason: 'unsafe_url' },
      { id: P1, step: 'contents', kind: 'simplified', part: 'bookmark', reason: 'unsafe_url' },
      { id: P1, step: 'contents', kind: 'simplified', part: 'file', reason: 'unsafe_url' },
    ]);
    const written = fake.documentByPage.get(fake.pageTargetId(P1));
    expect(written).toEqual({
      type: 'doc',
      content: [
        { type: 'image', attrs: { src: 'https://example.com/ok.png', alt: 'ok' } },
        { type: 'image', attrs: { src: '', alt: 'bad image' } },
        { type: 'bookmark', attrs: { url: '', title: 'Bad bookmark', description: 'keep me' } },
        {
          type: 'bookmark',
          attrs: { url: 'https://example.com/page', title: 'Good bookmark', description: null },
        },
        { type: 'file', attrs: { url: '', name: 'bad.html' } },
        { type: 'file', attrs: { url: 'mailto:files@example.com', name: 'mail' } },
      ],
    });
    expect(JSON.stringify(written)).not.toContain('javascript:');
    expect(JSON.stringify(written)).not.toContain('data:');
  });

  it('reports formatting losses for marks dropped in code blocks and leaves unmarked code clean', async () => {
    const base = planMarkdownExport([file(`Doc ${P1}.md`, '# Doc', '', 'Original')]);
    const document: EditorDocument = {
      type: 'doc',
      content: [
        {
          type: 'codeBlock',
          attrs: { language: 'ts' },
          content: [
            { type: 'text', text: 'const a = 1;', marks: [{ type: 'bold' }] },
            {
              type: 'text',
              text: ' link',
              marks: [{ type: 'link', attrs: { href: 'https://example.com' } }, { type: 'italic' }],
            },
            { type: 'text', text: '', marks: [{ type: 'strike' }] },
            { type: 'text', text: ' plain' },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: null },
          content: [{ type: 'text', text: 'const b = 2;', marks: [{ type: 'bold' }] }],
        },
      ],
    };
    const plan: MarkdownExportPlan = {
      ...base,
      pages: base.pages.map((page) => (page.id === P1 ? { ...page, document } : page)),
    };

    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.failures).toEqual([]);
    expect(result.losses).toEqual([
      { id: P1, step: 'contents', kind: 'simplified', part: 'bold', reason: 'formatting' },
      { id: P1, step: 'contents', kind: 'simplified', part: 'link', reason: 'formatting' },
      { id: P1, step: 'contents', kind: 'simplified', part: 'italic', reason: 'formatting' },
    ]);
    expect(fake.documentByPage.get(fake.pageTargetId(P1))).toEqual({
      type: 'doc',
      content: [
        {
          type: 'codeBlock',
          attrs: { language: 'ts' },
          content: [
            { type: 'text', text: 'const a = 1;' },
            { type: 'text', text: ' link' },
            { type: 'text', text: '' },
            { type: 'text', text: ' plain' },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: null },
          content: [{ type: 'text', text: 'const b = 2;' }],
        },
      ],
    });
  });

  it('keeps row titles when the title column addProperty fails non-stoppingly', async () => {
    const plan = planMarkdownExport([file(`Db ${DB}.csv`, 'Name,Points', 'One,5', 'Two,7')]);
    const database = singleDatabase(plan);
    const [firstRow, secondRow] = database.rows;
    if (firstRow === undefined || secondRow === undefined) throw new Error('Expected two rows');

    const fake = createFakeTarget();
    fake.hooks.before = (method, subject) => {
      if (method === 'addProperty' && subject.endsWith(':Name')) {
        throw new Error('title addProperty refused');
      }
    };
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.createdDatabases).toBe(1);
    expect(result.createdRows).toBe(2);
    expect(result.failures).toEqual([
      {
        id: DB,
        step: 'columns',
        kind: 'failed',
        part: 'Name',
        reason: 'title addProperty refused',
      },
    ]);
    expect(result.losses).toEqual([]);
    expect(fake.databaseByKey(DB).columns.get('Name')).toBe('title');
    expect(fake.rowByKey(firstRow.id).values.get('Name')).toBe('One');
    expect(fake.rowByKey(secondRow.id).values.get('Name')).toBe('Two');
    expect(Object.fromEntries(fake.rowByKey(firstRow.id).values)).toEqual({
      Name: 'One',
      Points: 5,
    });
    expect(Object.fromEntries(fake.rowByKey(secondRow.id).values)).toEqual({
      Name: 'Two',
      Points: 7,
    });
  });

  it('recovers from an addProperty failure through idempotent addRow applying values without updateRow or duplicate rows', async () => {
    const plan = planMarkdownExport([file(`Db ${DB}.csv`, 'Name,Points', 'One,5', 'Two,7')]);
    const database = singleDatabase(plan);
    const [firstRow, secondRow] = database.rows;
    if (firstRow === undefined || secondRow === undefined) throw new Error('Expected two rows');

    const fake = createFakeTarget();
    let failPoints = true;
    fake.hooks.before = (method, subject) => {
      if (failPoints && method === 'addProperty' && subject.endsWith(':Points')) {
        throw new Error('Points column unavailable');
      }
    };

    const first = await importMarkdownExport(plan, fake.target);
    expect(first.createdRows).toBe(2);
    expect(first.failures).toEqual([
      {
        id: DB,
        step: 'columns',
        kind: 'failed',
        part: 'Points',
        reason: 'Points column unavailable',
      },
    ]);
    expect(first.losses).toEqual([
      {
        id: firstRow.id,
        step: 'rows',
        kind: 'left_out',
        part: 'Points',
        reason: 'column_unavailable',
      },
      {
        id: secondRow.id,
        step: 'rows',
        kind: 'left_out',
        part: 'Points',
        reason: 'column_unavailable',
      },
    ]);
    expect(Object.fromEntries(fake.rowByKey(firstRow.id).values)).toEqual({ Name: 'One' });
    expect(Object.fromEntries(fake.rowByKey(secondRow.id).values)).toEqual({ Name: 'Two' });

    failPoints = false;
    const rowsAfterFirst = [...fake.rows.keys()];
    const second = await importMarkdownExport(plan, fake.target);

    expect(second).toEqual({
      createdPages: 0,
      createdDatabases: 1,
      createdRows: 2,
      failures: [],
      losses: [],
    });
    expect(fake.databaseByKey(DB).columns.get('Points')).toBe('number');
    expect([...fake.rows.keys()]).toEqual(rowsAfterFirst);
    expect(fake.totals().newRows).toBe(2);
    expect(fake.addRowInputs.slice(2).map((input) => Object.fromEntries(input.values))).toEqual([
      { Name: 'One', Points: 5 },
      { Name: 'Two', Points: 7 },
    ]);
    expect(Object.fromEntries(fake.rowByKey(firstRow.id).values)).toEqual({
      Name: 'One',
      Points: 5,
    });
    expect(Object.fromEntries(fake.rowByKey(secondRow.id).values)).toEqual({
      Name: 'Two',
      Points: 7,
    });
  });

  it('keeps row fallback text free of split surrogates at the 20,000-unit boundary', async () => {
    const base = planMarkdownExport([
      file(`Db ${DB}.csv`, 'Name,Points', 'One,1', 'Two,2', 'Three,3'),
    ]);
    const [firstRow, secondRow, thirdRow] = singleDatabase(base).rows;
    if (firstRow === undefined || secondRow === undefined || thirdRow === undefined) {
      throw new Error('Expected three rows');
    }
    const crossBoundary = `${'a'.repeat(19_999)}😀tail`;
    const fitBoundary = `${'b'.repeat(19_998)}😀tail`;
    const withUnsafe = `\0\ud800${'c'.repeat(19_999)}`;
    const valueById = new Map([
      [firstRow.id, crossBoundary],
      [secondRow.id, fitBoundary],
      [thirdRow.id, withUnsafe],
    ]);
    const plan: MarkdownExportPlan = {
      ...base,
      databases: base.databases.map((database) => ({
        ...database,
        rows: database.rows.map((item) => {
          const value = valueById.get(item.id);
          return value === undefined
            ? item
            : { ...item, values: { ...item.values, Points: value } };
        }),
      })),
    };

    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.failures).toEqual([]);
    const firstValue = fake.rowByKey(firstRow.id).values.get('Points');
    const secondValue = fake.rowByKey(secondRow.id).values.get('Points');
    const thirdValue = fake.rowByKey(thirdRow.id).values.get('Points');
    expect(firstValue).toBe('a'.repeat(19_999));
    expect(secondValue).toBe(`${'b'.repeat(19_998)}😀`);
    expect(thirdValue).toBe('c'.repeat(19_998));
    const loneSurrogate = /\p{Surrogate}/u;
    for (const value of [firstValue, secondValue, thirdValue]) {
      if (typeof value !== 'string') throw new Error('Expected text fallback');
      expect(value.length).toBeLessThanOrEqual(20_000);
      expect(loneSurrogate.test(value)).toBe(false);
      expect(value.includes('\0')).toBe(false);
    }
    expect(result.losses).toEqual([
      {
        id: firstRow.id,
        step: 'rows',
        kind: 'simplified',
        part: 'Points',
        reason: 'invalid_value: number',
      },
      {
        id: secondRow.id,
        step: 'rows',
        kind: 'simplified',
        part: 'Points',
        reason: 'invalid_value: number',
      },
      {
        id: thirdRow.id,
        step: 'rows',
        kind: 'simplified',
        part: 'Points',
        reason: 'invalid_value: number',
      },
    ]);
  });

  it('keeps placeholder document text free of split surrogates at the 20,000-unit boundary', async () => {
    const base = planMarkdownExport([file(`Doc ${P1}.md`, '# Doc', '', 'Original')]);
    const longText = `${'a'.repeat(19_985)}😀tail`;
    const document: EditorDocument = {
      type: 'doc',
      content: [{ type: 'unsupported', text: longText }],
    };
    const plan: MarkdownExportPlan = {
      ...base,
      pages: base.pages.map((page) => (page.id === P1 ? { ...page, document } : page)),
    };

    const fake = createFakeTarget();
    const result = await importMarkdownExport(plan, fake.target);

    expect(result.failures).toEqual([]);
    expect(result.losses).toEqual([
      {
        id: P1,
        step: 'contents',
        kind: 'simplified',
        part: 'unsupported',
        reason: 'no_editor_node',
      },
    ]);
    const expected = `[unsupported] ${'a'.repeat(19_985)}`;
    expect(expected.length).toBe(19_999);
    expect(fake.documentByPage.get(fake.pageTargetId(P1))).toEqual({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: expected }] }],
    });
    expect(/\p{Surrogate}/u.test(expected)).toBe(false);
  });
});
