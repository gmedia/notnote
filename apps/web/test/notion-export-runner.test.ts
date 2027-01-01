// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { ApiClientError } from '../src/api.js';
import { inspectDocument } from '../src/editor/schema-guard.js';
import { createPageEditor } from '../src/editor/page-editor.js';
import { decodeBase64 } from '../src/page-content-sync.js';
import { createDoc } from '../src/safe-update.js';
import type {
  CreatedImportDatabase,
  CreatedImportPage,
  CreatedImportRow,
  NotionExportTarget,
} from '../src/import/http-target.js';
import type { MarkdownExportFile } from '../src/import/plan-markdown-export.js';
import { runNotionExportImport } from '../src/import/runner.js';
import { stubLayout } from './editor/layout-stub.js';
import type { AddColumnType } from '../src/add-column-model.js';

stubLayout();

const PAGE_A = '0123456789abcdef0123456789abcdef';
const PAGE_B = '11111111111111111111111111111111';
const CHILD_A = '22222222222222222222222222222222';
const DB_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DB2_ID = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const R1 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const R2 = 'cccccccccccccccccccccccccccccccc';
const R3 = 'dddddddddddddddddddddddddddddddd';

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected value to be present');
  return value;
}

interface FakeFailurePlan {
  readonly pageTitles?: ReadonlySet<string>;
  readonly databaseTitles?: ReadonlySet<string>;
  readonly rowTitles?: ReadonlySet<string>;
  readonly updatePageIds?: ReadonlySet<string>;
  readonly searchText?: (pageId: string) => Promise<'refused'>;
}

function createFakeTarget(failures: FakeFailurePlan = {}) {
  const pages: Array<{ id: string; title: string; parentId: string | null }> = [];
  const databases: Array<{
    id: string;
    dataSourceId: string;
    title: string;
    properties: Array<{ name: string; type: AddColumnType }>;
    parentId?: string;
  }> = [];
  const rows: Array<{
    id: string;
    pageId: string;
    dataSourceId: string;
    values: Record<string, unknown>;
  }> = [];
  const docs = new Map<string, Y.Doc>();
  const updateCalls: string[] = [];
  const searchTexts = new Map<string, string>();
  let seq = 0;
  let rowSeq = 0;

  const pageFor = (pageId: string): Y.Doc => {
    const known = docs.get(pageId);
    if (known !== undefined) return known;
    const created = createDoc();
    docs.set(pageId, created);
    return created;
  };

  const target: NotionExportTarget = {
    createPage: (input): Promise<CreatedImportPage> => {
      if (failures.pageTitles?.has(input.title) === true) {
        return Promise.reject(
          new ApiClientError('Request failed with status 403', 403, 'forbidden'),
        );
      }
      seq += 1;
      const id = `page-${seq}`;
      pages.push({ id, title: input.title, parentId: input.parentId });
      pageFor(id);
      return Promise.resolve({ id });
    },
    createDatabase: (input): Promise<CreatedImportDatabase> => {
      if (failures.databaseTitles?.has(input.title) === true) {
        return Promise.reject(
          new ApiClientError('Request failed with status 400', 400, 'invalid_body'),
        );
      }
      seq += 1;
      const created = {
        id: `db-${seq}`,
        dataSourceId: `ds-${seq}`,
        title: input.title,
        properties: input.properties.map((p) => ({ name: p.name, type: p.type })),
        ...('parentId' in input ? { parentId: input.parentId } : {}),
      };
      databases.push(created);
      return Promise.resolve({ id: created.id, dataSourceId: created.dataSourceId });
    },
    addRow: (dataSourceId, values): Promise<CreatedImportRow> => {
      const title = typeof values['Name'] === 'string' ? values['Name'] : '';
      if (failures.rowTitles?.has(title) === true) {
        return Promise.reject(new ApiClientError('Bad row value', 400, 'invalid_body'));
      }
      rowSeq += 1;
      const created = {
        id: `row-${rowSeq}`,
        pageId: `row-page-${rowSeq}`,
        dataSourceId,
        values: { ...values },
      };
      rows.push(created);
      pageFor(created.pageId);
      return Promise.resolve({ id: created.id, pageId: created.pageId });
    },
    appendPageUpdate: async (pageId, encodedUpdate): Promise<void> => {
      if (!docs.has(pageId)) {
        throw new Error(`Update sent for page ${pageId} before its page was created`);
      }
      if (failures.updatePageIds?.has(pageId) === true) {
        return Promise.reject(new ApiClientError('Update refused', 403, 'forbidden'));
      }
      const doc = pageFor(pageId);
      Y.applyUpdate(doc, decodeBase64(encodedUpdate));
      updateCalls.push(pageId);
      return Promise.resolve();
    },
    setSearchText: (pageId, text) => {
      // The text of a page that has no content yet would be wrong.
      if (!updateCalls.includes(pageId)) throw new Error(`No content was written to ${pageId}`);
      if (failures.searchText !== undefined) return failures.searchText(pageId);
      searchTexts.set(pageId, text);
      return Promise.resolve('stored');
    },
  };

  return { target, pages, databases, rows, docs, updateCalls, searchTexts };
}

function openPageView(ydoc: Y.Doc): {
  text: string;
  html: string;
  links: string[];
  destroy: () => void;
} {
  const copy = createDoc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(ydoc));
  expect(inspectDocument(copy)).toBeNull();
  const element = globalThis.document.createElement('div');
  globalThis.document.body.append(element);
  const editor = createPageEditor({ element, doc: copy, editable: true });
  const links: string[] = [];
  interface JsonNode {
    readonly marks?: ReadonlyArray<{
      readonly type: string;
      readonly attrs?: Record<string, unknown>;
    }>;
    readonly content?: readonly JsonNode[];
  }
  const walk = (node: JsonNode): void => {
    for (const mark of node.marks ?? []) {
      if (mark.type === 'link') links.push(String(mark.attrs?.['href'] ?? ''));
    }
    for (const child of node.content ?? []) walk(child);
  };
  walk(editor.getJSON());
  const text = editor.getText();
  const html = editor.getHTML();
  return {
    text,
    html,
    links,
    destroy: () => {
      editor.destroy();
      element.remove();
      copy.destroy();
    },
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function pageUrl(id: string): string {
  return `https://notnote.test/?view=page&page=${encodeURIComponent(id)}`;
}
function databaseUrl(dsId: string): string {
  return `https://notnote.test/?db=${encodeURIComponent(dsId)}`;
}

function richExportFiles(): MarkdownExportFile[] {
  const folder = `My Plan ${PAGE_A}`;
  return [
    {
      path: `${folder}.md`,
      text: [
        '# My Plan',
        '',
        'First imported paragraph with **bold** text.',
        '',
        `Second paragraph links to [Other Page](Other%20Page%20${PAGE_B}.md).`,
      ].join('\n'),
    },
    {
      path: `${folder}/Child Page ${CHILD_A}.md`,
      text: '# Child Page\n\nChild body paragraph from export.',
    },
    { path: `Other Page ${PAGE_B}.md`, text: '# Other Page\n\nOther page body text.' },
    {
      path: `Tasks ${DB_ID}_all.csv`,
      text: 'Name,Status,Score\nAlpha,Done,10\nBeta,Todo,20\nGamma,Done,30\n',
    },
    {
      path: `Tasks ${DB_ID}/Alpha ${R1}.md`,
      text: `# Alpha\n\nStatus: Done\nScore: 10\n\nAlpha row body links to [Other Page](../Other%20Page%20${PAGE_B}.md).\n`,
    },
    {
      path: `Tasks ${DB_ID}/Beta ${R2}.md`,
      text: '# Beta\n\nStatus: Todo\nScore: 20\n\nBeta notes.\n',
    },
    {
      path: `Tasks ${DB_ID}/Gamma ${R3}.md`,
      text: '# Gamma\n\nStatus: Done\nScore: 30\n\nGamma notes.\n',
    },
    { path: 'images/diagram.png', size: 512 },
  ];
}

describe('runNotionExportImport', () => {
  it('creates pages, nested children, databases and rows with bodies and resolved NotNote links', async () => {
    const fake = createFakeTarget();
    const progress: string[] = [];
    const summary = await runNotionExportImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      files: richExportFiles(),
      target: fake.target,
      pageUrl,
      databaseUrl,
      onProgress: (message) => progress.push(message),
    });

    expect(summary.pagesCreated).toBe(3);
    expect(summary.databasesCreated).toBe(1);
    expect(summary.rowsCreated).toBe(3);
    expect(summary.filesSkipped).toBe(1);
    expect(progress.some((p) => p.startsWith('Importing page 1 of 3...'))).toBe(true);

    const myPlan = must(fake.pages.find((p) => p.title === 'My Plan'));
    const child = must(fake.pages.find((p) => p.title === 'Child Page'));
    const other = must(fake.pages.find((p) => p.title === 'Other Page'));
    expect(child.parentId).toBe(myPlan.id);
    expect(other.parentId).toBeNull();
    expect(summary.firstTopLevelPageId).toBe(myPlan.id);
    expect(fake.databases.map((d) => d.title)).toEqual(['Tasks']);
    const db = must(fake.databases[0]);
    expect(db.properties).toEqual([
      { name: 'Name', type: 'title' },
      { name: 'Status', type: 'select' },
      { name: 'Score', type: 'number' },
    ]);

    const myPlanDoc = must(fake.docs.get(myPlan.id));
    const planView = openPageView(myPlanDoc);
    cleanups.push(planView.destroy);
    expect(planView.text).toContain('First imported paragraph with bold text.');
    expect(planView.text).toContain('Second paragraph links to Other Page.');
    expect(planView.text).not.toContain('My Plan');
    expect(planView.links).toContain(pageUrl(other.id));
    expect(planView.html).toContain('<strong>');

    const childDoc = must(fake.docs.get(child.id));
    const childView = openPageView(childDoc);
    cleanups.push(childView.destroy);
    expect(childView.text).toContain('Child body paragraph from export.');

    const alphaRow = must(fake.rows.find((r) => r.values['Name'] === 'Alpha'));
    expect(alphaRow.values).toMatchObject({ Status: 'Done', Score: 10 });
    const alphaView = openPageView(must(fake.docs.get(alphaRow.pageId)));
    cleanups.push(alphaView.destroy);
    expect(alphaView.text).toContain('Alpha row body links to Other Page.');
    expect(alphaView.text).not.toContain('Status: Done');
    expect(alphaView.text).not.toContain('Score: 10');
    expect(alphaView.links).toContain(pageUrl(other.id));

    expect(fake.searchTexts.get(myPlan.id)).toBe(
      'First imported paragraph with bold text.\nSecond paragraph links to Other Page.',
    );
    expect(fake.searchTexts.get(child.id)).toBe('Child body paragraph from export.');
    expect(fake.searchTexts.get(alphaRow.pageId)).toBe('Alpha row body links to Other Page.');
  });

  it('creates a database inside its parent page, or at the top level when that page is missing', async () => {
    const files: MarkdownExportFile[] = [
      { path: `Home ${PAGE_A}.md`, text: '# Home\n\nText.' },
      { path: `Home ${PAGE_A}/Plan ${CHILD_A}.md`, text: '# Plan\n\nText.' },
      { path: `Home ${PAGE_A}/Plan ${CHILD_A}/Nested ${DB_ID}.csv`, text: 'Name\nOne\n' },
      { path: `Top ${DB2_ID}.csv`, text: 'Name\nTwo\n' },
    ];
    const run = async (pageTitles: ReadonlySet<string>) => {
      const fake = createFakeTarget({ pageTitles });
      const summary = await runNotionExportImport({
        workspaceId: 'ws-1',
        subject: 'alice',
        files,
        target: fake.target,
        pageUrl,
        databaseUrl,
      });
      const byTitle = (title: string) => must(fake.databases.find((d) => d.title === title));
      return { fake, summary, nested: byTitle('Nested'), top: byTitle('Top') };
    };

    const complete = await run(new Set());
    const plan = must(complete.fake.pages.find((p) => p.title === 'Plan'));
    expect(complete.nested.parentId).toBe(plan.id);
    expect(complete.top).not.toHaveProperty('parentId');
    expect(complete.summary.warnings).toEqual([]);

    const partial = await run(new Set(['Plan']));
    expect(partial.nested).not.toHaveProperty('parentId');
    expect(partial.summary.databasesCreated).toBe(2);
    expect(partial.summary.rowsCreated).toBe(2);
    expect(partial.summary.warnings).toEqual([
      expect.stringContaining('Could not create page "Plan"'),
      'Database "Nested" was placed at the top level because its parent page could not be created',
    ]);
  });

  it('reports pages that the search does not find in one warning and imports them anyway', async () => {
    const files = [
      { path: `Good Page ${PAGE_A}.md`, text: 'Body A' },
      { path: `Other Page ${PAGE_B}.md`, text: 'Body B' },
    ];
    const answers: Array<() => Promise<'refused'>> = [
      () => Promise.resolve('refused'),
      () => Promise.reject(new ApiClientError('Down', 503, null)),
    ];
    for (const searchText of answers) {
      const fake = createFakeTarget({ searchText });
      const summary = await runNotionExportImport({
        workspaceId: 'ws-1',
        subject: 'alice',
        files,
        target: fake.target,
        pageUrl,
        databaseUrl,
      });
      expect(summary.pagesCreated).toBe(2);
      expect(fake.updateCalls).toHaveLength(2);
      expect(summary.warnings).toEqual([expect.stringContaining('text of 2 imported page(s)')]);
    }
  });

  it('sends no search text for a page whose text was not saved', async () => {
    const fake = createFakeTarget({ updatePageIds: new Set(['page-1']) });
    const summary = await runNotionExportImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      files: [
        { path: `Good Page ${PAGE_A}.md`, text: 'Body A' },
        { path: `Other Page ${PAGE_B}.md`, text: 'Body B' },
      ],
      target: fake.target,
      pageUrl,
      databaseUrl,
    });
    expect(summary.pagesCreated).toBe(2);
    expect([...fake.searchTexts]).toEqual([['page-2', 'Body B']]);
    expect(summary.warnings).toHaveLength(1);
  });

  it('keeps going on page, database, row and update failures and never counts or writes failed items', async () => {
    const badFiles: MarkdownExportFile[] = [
      {
        path: `Good Page ${PAGE_A}.md`,
        text: `# Good Page\n\nGood text linking [Missing Target](Bad%20Page%20${PAGE_B}.md).`,
      },
      { path: `Bad Page ${PAGE_B}.md`, text: '# Bad Page\n\nShould never appear.' },
      {
        path: `Bad Page ${PAGE_B}/Orphan Child ${CHILD_A}.md`,
        text: '# Orphan Child\n\nOrphan child body.',
      },
      {
        path: `Broken DB ${DB_ID}.csv`,
        text: 'Name,Status\nSkipOne,Done\nSkipTwo,Done\n',
      },
      {
        path: `Working DB ${DB2_ID}_all.csv`,
        text: 'Name,Status\nFirst,Done\nSecond,Done\n',
      },
    ];
    const fake = createFakeTarget({
      pageTitles: new Set(['Bad Page']),
      databaseTitles: new Set(['Broken DB']),
      rowTitles: new Set(['First']),
    });
    // Also fail body update of Good Page only after checking page failure; run a second pass below.
    const summary = await runNotionExportImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      files: badFiles,
      target: fake.target,
      pageUrl,
      databaseUrl,
    });

    expect(summary.pagesCreated).toBe(2);
    expect(summary.databasesCreated).toBe(1);
    expect(summary.rowsCreated).toBe(1);
    expect(fake.pages.map((p) => p.title).sort()).toEqual(['Good Page', 'Orphan Child']);
    expect(fake.rows.map((r) => r.values['Name'])).toEqual(['Second']);

    const orphan = must(fake.pages.find((p) => p.title === 'Orphan Child'));
    expect(orphan.parentId).toBeNull();

    const goodDoc = must(fake.docs.get(must(fake.pages.find((p) => p.title === 'Good Page')).id));
    const view = openPageView(goodDoc);
    cleanups.push(view.destroy);
    expect(view.text).toContain('Missing Target');
    expect(view.links).toEqual([]);

    expect(summary.warnings.some((w) => w.includes('Bad Page'))).toBe(true);
    expect(summary.warnings.some((w) => w.includes('Broken DB'))).toBe(true);
    expect(summary.warnings.some((w) => w.includes('First'))).toBe(true);
    expect(summary.warnings.some((w) => w.includes('not imported'))).toBe(true);
    expect(summary.warnings.some((w) => w.includes('moved higher'))).toBe(true);

    const flaky = createFakeTarget();
    const goodPageIdRef: { current: string | null } = { current: null };
    const gatedTarget: NotionExportTarget = {
      ...flaky.target,
      appendPageUpdate: (pageId, encoded) => {
        if (pageId === goodPageIdRef.current) {
          return Promise.reject(new Error('network down'));
        }
        return flaky.target.appendPageUpdate(pageId, encoded);
      },
    };
    const originalCreate = flaky.target.createPage;
    const trackingTarget: NotionExportTarget = {
      ...gatedTarget,
      createPage: async (input) => {
        const created = await originalCreate(input);
        if (input.title === 'Good Page') goodPageIdRef.current = created.id;
        return created;
      },
    };
    const partialSummary = await runNotionExportImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      files: [
        { path: `Good Page ${PAGE_A}.md`, text: 'Body A' },
        { path: `Other Page ${PAGE_B}.md`, text: 'Body B' },
      ],
      target: trackingTarget,
      pageUrl,
      databaseUrl,
    });
    expect(partialSummary.pagesCreated).toBe(2);
    expect(partialSummary.warnings.some((w) => w.includes('network down'))).toBe(true);
    const otherId = must(flaky.pages.find((p) => p.title === 'Other Page')).id;
    expect(flaky.updateCalls).toContain(otherId);
    expect(flaky.updateCalls).not.toContain(goodPageIdRef.current);
    expect(flaky.updateCalls.length).toBeGreaterThan(0);
  });

  it('refuses file-count and text-byte limits before creating anything', async () => {
    const fake = createFakeTarget();
    await expect(
      runNotionExportImport({
        workspaceId: 'ws-1',
        subject: 'alice',
        files: [
          { path: '1.md', text: 'a' },
          { path: '2.md', text: 'b' },
          { path: '3.md', text: 'c' },
        ],
        limits: { maxFiles: 2 },
        target: fake.target,
      }),
    ).rejects.toThrow(/at most 2/);

    await expect(
      runNotionExportImport({
        workspaceId: 'ws-1',
        subject: 'alice',
        files: [{ path: `Big ${PAGE_A}.md`, text: 'x'.repeat(500) }],
        limits: { maxTextBytes: 100 },
        target: fake.target,
      }),
    ).rejects.toThrow(/at most 100/);

    expect(fake.pages).toHaveLength(0);
    expect(fake.databases).toHaveLength(0);
    expect(fake.rows).toHaveLength(0);
    expect(fake.updateCalls).toHaveLength(0);
  });

  it('aborts cleanly when the signal fires and stops creating further items', async () => {
    const controller = new AbortController();
    const fake = createFakeTarget();
    const baseCreate = fake.target.createPage;
    let createdCount = 0;
    const target: NotionExportTarget = {
      ...fake.target,
      createPage: async (input) => {
        const created = await baseCreate(input);
        createdCount += 1;
        if (createdCount === 2) controller.abort();
        return created;
      },
    };
    await expect(
      runNotionExportImport({
        workspaceId: 'ws-1',
        subject: 'alice',
        files: [
          { path: '1.md', text: 'one' },
          { path: '2.md', text: 'two' },
          { path: '3.md', text: 'three' },
        ],
        target,
        signal: controller.signal,
        pageUrl,
        databaseUrl,
      }),
    ).rejects.toBeDefined();
    expect(fake.pages).toHaveLength(2);
    expect(fake.updateCalls).toHaveLength(0);
  });
});
