import { describe, expect, it } from 'vitest';
import type { EditorDocument, EditorNode } from '@notnote/editor';
import { planDatabaseProperties, mapCsvColumnType } from '../src/import/csv-columns.js';
import { rewriteDocumentLinks } from '../src/import/document-links.js';
import { exportReferenceId, planMarkdownExport } from '../src/import/plan-markdown-export.js';
import type { MarkdownExportFile } from '../src/import/plan-markdown-export.js';

const PAGE_A = '0123456789abcdef0123456789abcdef';
const PAGE_B = '11111111111111111111111111111111';
const CHILD_A = '22222222222222222222222222222222';
const GRAND_A = '33333333333333333333333333333333';
const DB_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const R1 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const R2 = 'cccccccccccccccccccccccccccccccc';
const R3 = 'dddddddddddddddddddddddddddddddd';

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected value to be present');
  return value;
}

function collectLinks(document: EditorDocument): string[] {
  const hrefs: string[] = [];
  const visit = (node: EditorNode): void => {
    for (const mark of node.marks ?? []) {
      if (mark.type === 'link') hrefs.push(String(mark.attrs?.['href'] ?? ''));
    }
    for (const child of node.content ?? []) visit(child);
  };
  for (const node of document.content) visit(node);
  return hrefs;
}

function documentText(document: EditorDocument): string {
  const parts: string[] = [];
  const visit = (node: EditorNode): void => {
    if (node.text !== undefined) parts.push(node.text);
    for (const child of node.content ?? []) visit(child);
  };
  for (const node of document.content) visit(node);
  return parts.join(' ');
}

function databaseFixture(): MarkdownExportFile[] {
  const folder = `Tasks ${DB_ID}`;
  return [
    {
      path: `${folder}.csv`,
      text: 'Name,Status,Score\nDecoy,Only,1\n',
    },
    {
      path: `${folder}_all.csv`,
      text: 'Name,Status,Score\nAlpha,Done,10\nBeta,Todo,20\nGamma,Done,30\n',
    },
    {
      path: `${folder}/Alpha ${R1}.md`,
      text: '# Alpha\n\nStatus: Done\nScore: 10\n\nNote: not a database column\n\nAlpha body text.\n',
    },
    {
      path: `${folder}/Beta ${R2}.md`,
      text: '# Beta\n\nStatus: Todo\nScore: 20\n\nBeta body text.\n',
    },
    {
      path: `${folder}/Gamma ${R3}.md`,
      text: '# Gamma\n\nStatus: Done\nScore: 30\n\nGamma body text.\n',
    },
  ];
}

describe('planMarkdownExport', () => {
  it('plans nested pages, strips 32-hex IDs from titles and orders parents before children', () => {
    const files: MarkdownExportFile[] = [
      { path: `My Plan ${PAGE_A}/Child Page ${CHILD_A}.md`, text: '# Child Page\n\nChild body.' },
      {
        path: `My Plan ${PAGE_A}/Child Page ${CHILD_A}/Grand Child ${GRAND_A}.md`,
        text: 'Grandchild paragraph.',
      },
      { path: `My Plan ${PAGE_A}.md`, text: '# My Plan\n\nRoot body.' },
      { path: `Other ${PAGE_B}.md`, text: '# Other\n\nOther body.' },
    ];
    const plan = planMarkdownExport(files);
    const byId = new Map(plan.pages.map((p) => [p.id, p]));
    expect(plan.pages).toHaveLength(4);
    const root = must(byId.get(PAGE_A));
    const child = must(byId.get(CHILD_A));
    const grand = must(byId.get(GRAND_A));
    const other = must(byId.get(PAGE_B));
    expect(root.title).toBe('My Plan');
    expect(child.title).toBe('Child Page');
    expect(grand.title).toBe('Grand Child');
    expect(root.parentId).toBeNull();
    expect(other.parentId).toBeNull();
    expect(child.parentId).toBe(root.id);
    expect(grand.parentId).toBe(child.id);
    const positions = plan.pages.map((p) => p.id);
    expect(positions.indexOf(root.id)).toBeLessThan(positions.indexOf(child.id));
    expect(positions.indexOf(child.id)).toBeLessThan(positions.indexOf(grand.id));
    expect(documentText(root.document)).toBe('Root body.');
  });

  it('matches a truncated file name to its fuller first heading and keeps unrelated headings', () => {
    const truncated = 'A very long planning document title that was cut off before hex';
    expect(truncated.length).toBeGreaterThanOrEqual(40);
    const plan = planMarkdownExport([
      {
        path: `${truncated} ${PAGE_A}.md`,
        text: `# ${truncated} for 2027 roadmap\n\nIntro paragraph.`,
      },
      {
        path: `Short Name ${PAGE_B}.md`,
        text: '# Unrelated Heading\n\nBody under unrelated heading.',
      },
    ]);
    const first = must(plan.pages.find((p) => p.id === PAGE_A));
    const second = must(plan.pages.find((p) => p.id === PAGE_B));
    expect(first.title).toBe(`${truncated} for 2027 roadmap`);
    expect(documentText(first.document)).not.toContain('for 2027 roadmap');
    expect(second.title).toBe('Short Name');
    expect(documentText(second.document)).toContain('Unrelated Heading');
    expect(documentText(second.document)).toContain('Body under unrelated heading.');
  });

  it('prefers _all.csv over the smaller CSV and creates rows for its row pages', () => {
    const plan = planMarkdownExport(databaseFixture());
    expect(plan.databases).toHaveLength(1);
    const db = must(plan.databases[0]);
    expect(db.title).toBe('Tasks');
    expect(db.columns.map(({ name, type }) => ({ name, type }))).toEqual([
      { name: 'Name', type: 'title' },
      { name: 'Status', type: 'select' },
      { name: 'Score', type: 'number' },
    ]);
    expect(db.rows.map((row) => row.title)).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(db.rows[0]?.values).toMatchObject({ Status: 'Done', Score: 10 });
    expect(db.rows[2]?.values).toMatchObject({ Status: 'Done', Score: 30 });
    expect(plan.pages).toHaveLength(0);
  });

  it('strips only leading property lines matching database columns and values from row bodies', () => {
    const plan = planMarkdownExport(databaseFixture());
    const db = must(plan.databases[0]);
    const alpha = must(db.rows[0]);
    expect(alpha.page).not.toBeNull();
    const alphaText = documentText(must(alpha.page).document);
    expect(alphaText).toBe('Note: not a database column Alpha body text.');

    const gammaText = documentText(must(must(db.rows[2]).page).document);
    expect(gammaText).toBe('Gamma body text.');
  });

  it('resolves relative links to export objects and keeps links to web addresses', () => {
    const files: MarkdownExportFile[] = [
      {
        path: `My Plan ${PAGE_A}.md`,
        text: [
          '# My Plan',
          '',
          `See [Child](My%20Plan%20${PAGE_A}/Child%20Page%20${CHILD_A}.md) and [Tasks](Tasks%20${DB_ID}.csv).`,
          '',
          'External [site](https://example.com/path).',
        ].join('\n'),
      },
      { path: `My Plan ${PAGE_A}/Child Page ${CHILD_A}.md`, text: 'Child text' },
      ...databaseFixture(),
    ];
    const plan = planMarkdownExport(files);
    const root = must(plan.pages.find((p) => p.id === PAGE_A));
    const hrefs = collectLinks(root.document);
    const refIds = hrefs.map(exportReferenceId).filter((id): id is string => id !== null);
    expect(refIds).toContain(CHILD_A);
    expect(refIds).toContain(DB_ID);
    expect(hrefs).toContain('https://example.com/path');
    expect(root.references).toEqual(expect.arrayContaining([CHILD_A, DB_ID]));

    const finalUrls = new Map([
      [CHILD_A, `https://notnote.example/?view=page&page=${CHILD_A}`],
      [DB_ID, `https://notnote.example/?db=${DB_ID}`],
    ]);
    const rewritten = rewriteDocumentLinks(root.document, finalUrls);
    expect(rewritten.unresolved).toEqual([]);
    expect(collectLinks(rewritten.document)).toEqual(
      expect.arrayContaining([
        `https://notnote.example/?view=page&page=${CHILD_A}`,
        `https://notnote.example/?db=${DB_ID}`,
        'https://example.com/path',
      ]),
    );
  });

  it('keeps unsafe, missing, outside-export and non-page file links as plain text and reports them', () => {
    const files: MarkdownExportFile[] = [
      {
        path: `Links ${PAGE_A}.md`,
        text: [
          'Unsafe [bad](javascript:alert(1)) link.',
          'Missing [gone](Missing%20eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.md) link.',
          'Outside [out](../../outside.md) link.',
          'Asset [pic](assets/photo.png) link.',
        ].join('\n'),
      },
      { path: 'assets/photo.png', size: 1234 },
    ];
    const plan = planMarkdownExport(files);
    const page = must(plan.pages[0]);
    const links = collectLinks(page.document);
    for (const href of links) expect(href).not.toMatch(/javascript:/i);
    expect(links).toEqual([]);
    const reasons = plan.losses.map((loss) => loss.reason);
    expect(reasons).toContain('link_not_allowed');
    expect(reasons).toContain('link_target_missing');
    expect(reasons).toContain('link_outside_export');
    expect(reasons).toContain('file_not_imported');
    expect(plan.files.map((file) => file.path)).toEqual(['assets/photo.png']);

    // A reference to an export object that failed to import becomes plain text later too.
    const doc = must(plan.pages[0]).document;
    const synthetic = rewriteDocumentLinks(
      {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: 'link label',
                marks: [{ type: 'link', attrs: { href: 'notnote-export:' + CHILD_A } }],
              },
            ],
          },
        ],
      },
      new Map(),
    );
    expect(collectLinks(synthetic.document)).toEqual([]);
    expect(documentText(synthetic.document)).toContain('link label');
    expect(synthetic.unresolved).toEqual([CHILD_A]);
    expect(collectLinks(doc)).toEqual([]);
  });

  it('refuses paths that escape with ../, absolute paths or backslashes and never imports them', () => {
    const plan = planMarkdownExport([
      { path: '../escape.md', text: '# Escape' },
      { path: '/absolute.md', text: '# Absolute' },
      { path: 'folder\\evil.md', text: '# Evil' },
      { path: 'a/./b.md', text: '# Dot' },
      { path: `Safe ${PAGE_A}.md`, text: `[Try escape](../evil.md)` },
    ]);
    expect(plan.pages.map((page) => page.id)).toEqual([PAGE_A]);
    const invalidPaths = plan.losses
      .filter((loss) => loss.reason === 'invalid_path')
      .map((loss) => loss.path);
    expect(invalidPaths).toEqual(
      expect.arrayContaining(['../escape.md', '/absolute.md', 'folder\\evil.md', 'a/./b.md']),
    );
    expect(collectLinks(must(plan.pages[0]).document)).toEqual([]);
    expect(plan.losses.some((loss) => loss.reason === 'link_outside_export')).toBe(true);
  });
});

describe('CSV column type mapping', () => {
  it('maps every supported column type to itself and unsupported ones to text', () => {
    for (const type of [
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
    ]) {
      expect(mapCsvColumnType(type)).toBe(type);
    }
    for (const unsupported of ['relation', 'rollup', 'formula', 'created_time', 'people', 'file']) {
      expect(mapCsvColumnType(unsupported)).toBe('text');
    }
  });

  it('builds database properties with one title and lists unsupported types once per column', () => {
    const plan = planDatabaseProperties([
      { name: 'Name', type: 'title' },
      { name: 'Owner', type: 'people' },
      { name: 'Total', type: 'formula' },
      { name: 'Owner', type: 'people' },
      { name: 'Tags', type: 'multi_select' },
    ]);
    expect(plan.properties).toEqual([
      { name: 'Name', type: 'title' },
      { name: 'Owner', type: 'text' },
      { name: 'Total', type: 'text' },
      { name: 'Tags', type: 'multi_select' },
    ]);
    expect(plan.properties.filter((p) => p.type === 'title')).toHaveLength(1);
    expect(plan.fallbacks).toEqual([
      { name: 'Owner', sourceType: 'people' },
      { name: 'Total', sourceType: 'formula' },
    ]);
  });
});
