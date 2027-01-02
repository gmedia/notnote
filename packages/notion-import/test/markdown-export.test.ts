import { blocksToDocument, markdownToDocument } from '@notnote/editor';
import type { EditorNode } from '@notnote/editor';
import { NotNoteError } from '@notnote/shared';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { exportReferenceId, importMarkdownExport, planMarkdownExport } from '../src/index.js';
import type { ImportTarget, MarkdownExportFile, MarkdownExportPlan } from '../src/index.js';

/** Every test reads Markdown with the real function, except for one that replaces it itself. */
vi.mock('@notnote/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@notnote/editor')>();
  return { ...actual, markdownToDocument: vi.fn(actual.markdownToDocument) };
});

/** An invented ID, as Notion puts it at the end of a file name. */
const hex = (number: number): string => number.toString(16).padStart(32, '0');
const [A, B, C, D, E] = [hex(0xa), hex(0xb), hex(0xc), hex(0xd), hex(0xe)];

const text = (path: string, ...lines: readonly string[]): MarkdownExportFile => ({
  path,
  text: lines.join('\n'),
});
const paragraph = (value: string, href?: string) => ({
  type: 'paragraph',
  content: [
    {
      type: 'text',
      text: value,
      ...(href === undefined ? {} : { marks: [{ type: 'link', attrs: { href } }] }),
    },
  ],
});
const titles = (list: readonly { readonly title: string }[]): string[] =>
  list.map(({ title }) => title);
const reasons = ({ losses }: MarkdownExportPlan): string[] => losses.map(({ reason }) => reason);

function codeOf(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    return error instanceof NotNoteError ? `${error.code}: ${error.message}` : String(error);
  }
  return 'nothing was thrown';
}

function onlyDatabase({ databases }: MarkdownExportPlan) {
  const [database] = databases;
  if (database === undefined || databases.length !== 1) throw new Error('expected one database');
  return database;
}

describe('pages', () => {
  it('returns an empty plan for no files', () => {
    const empty = { pages: [], databases: [], order: [], files: [], losses: [] };
    expect(planMarkdownExport([])).toEqual(empty);
  });

  it('puts nested pages below their parents, whatever the order of the files is', () => {
    const files = [
      text(`Export-1/Plan ${A}/Step ${B}/Detail ${C}.md`, '# Detail', '', 'Deep'),
      text(`Export-1/Plan ${A}/Step ${B}.md`, '# Step'),
      text(`Export-1/Plan ${A}.md`, '# Plan', '', 'Text'),
    ];
    const plan = planMarkdownExport(files);
    expect(plan.pages.map(({ id, title, parentId }) => [id, title, parentId])).toEqual([
      [A, 'Plan', null],
      [B, 'Step', A],
      [C, 'Detail', B],
    ]);
    expect(plan.order).toEqual([A, B, C]);
    expect(plan.pages[2]?.document).toEqual({ type: 'doc', content: [paragraph('Deep')] });
    expect(plan.losses).toEqual([]);
    expect(planMarkdownExport(files.toReversed())).toEqual(plan);
  });

  it('gives equal titles, equal digits and missing digits an ID of their own that stays', () => {
    const files = [
      text(`Note ${A}.md`, '# Note'),
      text(`Note ${B}.md`, '# Note'),
      text(`Copy/Note ${A}.md`, '# Note'),
      text('Note.md', '# Note'),
    ];
    const plan = planMarkdownExport(files);
    expect(titles(plan.pages)).toEqual(['Note', 'Note', 'Note', 'Note']);
    expect(new Set(plan.order).size).toBe(4);
    expect(plan.order).toEqual(expect.arrayContaining([A, B]));
    expect(planMarkdownExport(files.toReversed()).order).toEqual(plan.order);
  });

  it('reports a page whose parent is missing', () => {
    const plan = planMarkdownExport([
      text(`Plan ${A}.md`, '# Plan'),
      text(`Plan ${A}/Gone ${B}/Step ${C}.md`, '# Step'),
    ]);
    expect(plan.pages[1]?.parentId).toBe(A);
    expect(plan.losses).toEqual([
      {
        id: C,
        path: `Plan ${A}/Gone ${B}/Step ${C}.md`,
        kind: 'simplified',
        part: `Plan ${A}/Gone ${B}`,
        reason: 'not_in_its_parent',
      },
    ]);
  });

  it('keeps page, database and row IDs unique in one registry, whatever the file order', () => {
    const digest = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const files = [
      text(`0 ${A}.md`, '# Zero'),
      text(`1 ${A}.md`, '# One'),
      text(`${digest}.md`, '# Digest'),
      text('Other.md', '# Other'),
      text(`Tasks ${B}.csv`, 'Name,Status', 'NoPage,Open', 'HasPage,Open'),
      text(`Tasks ${B}/HasPage ${C}.md`, '# HasPage', '', 'Status: Open'),
      text(`Tasks ${B}/Free ${D}.md`, '# Free'),
      text(`Links ${E}.md`, '# Links', '', `[0](0%20${A}.md) [1](1%20${A}.md) [O](Other.md)`),
    ];
    const plan = planMarkdownExport(files);
    const pageByPath = new Map(plan.pages.map((page) => [page.path, page]));
    const zero = pageByPath.get(`0 ${A}.md`);
    const one = pageByPath.get(`1 ${A}.md`);
    const other = pageByPath.get('Other.md');
    expect(zero?.id).toBe(A);
    expect(one?.id).not.toBe(A);
    expect(one?.id).toHaveLength(64);
    expect(other?.id).toHaveLength(64);
    expect(other?.id).not.toBe(one?.id);

    const rowIds = plan.databases.flatMap(({ rows }) => rows.map(({ id }) => id));
    const allIds = [
      ...plan.pages.map(({ id }) => id),
      ...plan.databases.map(({ id }) => id),
      ...rowIds,
    ];
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(plan.order).toHaveLength(allIds.length);
    expect(new Set(plan.order).size).toBe(allIds.length);
    expect([...plan.order].sort()).toEqual([...allIds].sort());
    expect(pageByPath.get(`Links ${E}.md`)?.references).toEqual([zero?.id, one?.id, other?.id]);
    expect(planMarkdownExport(files.toReversed())).toEqual(plan);
  });
});

describe('titles', () => {
  const long = 'A long title about the yearly plan of the whole team: goals, costs and dates';
  const japanese = '日本語のとても長いタイトルがここにあります';
  it.each([
    ['the same title', 'Plan', '# Plan', 'Plan', 1],
    ['characters that a file name cannot have', 'What A B', '# What? A/B', 'What? A/B', 1],
    ['a shortened title', long.slice(0, 50).trim(), `# ${long}`, long, 1],
    ['a shortened Japanese title', japanese.slice(0, 16), `# ${japanese}`, japanese, 1],
    ['an Indonesian title', 'Rencana Kerja – Juli', '# Rencana Kerja – Juli', undefined, 1],
    ['a decomposed name', 'ガイド'.normalize('NFD'), '# ガイド', 'ガイド', 1],
    ['formatting', 'A bold plan', '# A **bold** plan', 'A bold plan', 1],
    ['another heading', 'Plan', '# Planning the party', 'Plan', 2],
    ['no heading', 'Plan', 'Just text', 'Plan', 2],
    ['an empty heading', 'Untitled', '# ', 'Untitled', 1],
    ['a heading with one leading space', 'Plan', ' # Plan', 'Plan', 1],
    ['a heading with two leading spaces', 'Plan', '  # Plan', 'Plan', 1],
    [
      'a shortened heading with three leading spaces',
      long.slice(0, 50).trim(),
      `   # ${long}`,
      long,
      1,
    ],
    ['collapsed inner spaces', 'My  Plan', '# My Plan', 'My Plan', 1],
  ])('reads %s', (_, name, firstLine, title, blocks) => {
    const [page] = planMarkdownExport([
      text(`${name} ${A}.md`, `\uFEFF${firstLine}`, '', 'End'),
    ]).pages;
    expect(page?.title).toBe(title ?? name);
    expect(page?.document.content).toHaveLength(blocks);
    expect(page?.document.content.at(-1)).toEqual(paragraph('End'));
  });

  const heading = (value: string) => ({
    type: 'heading',
    attrs: { level: 1 },
    content: [{ type: 'text', text: value }],
  });

  it('keeps the file name title and the heading when spaces set words apart', () => {
    const [page] = planMarkdownExport([text(`AB ${A}.md`, '# A B', '', 'End')]).pages;
    expect(page?.title).toBe('AB');
    expect(page?.document.content).toEqual([heading('A B'), paragraph('End')]);
  });

  it('keeps file-name-safe punctuation when the heading differs', () => {
    const [page] = planMarkdownExport([text(`Plan Q1 ${A}.md`, '# Plan – Q1', '', 'End')]).pages;
    expect(page?.title).toBe('Plan Q1');
    expect(page?.document.content).toEqual([heading('Plan – Q1'), paragraph('End')]);
  });

  it('keeps a non-title heading with leading spaces in the document once', () => {
    const [page] = planMarkdownExport([
      text(`Plan ${A}.md`, '', '   # Planning the party', '', 'End'),
    ]).pages;
    expect(page?.title).toBe('Plan');
    expect(page?.document.content).toEqual([heading('Planning the party'), paragraph('End')]);
  });

  it('does not read a four-space indented code line as a heading', () => {
    const name = long.slice(0, 50).trim();
    const [page] = planMarkdownExport([text(`${name} ${A}.md`, `    # ${long}`, '', 'End')]).pages;
    expect(page?.title).toBe(name);
    expect(page?.document.content).toEqual([
      {
        type: 'codeBlock',
        attrs: { language: null },
        content: [{ type: 'text', text: `# ${long}` }],
      },
      paragraph('End'),
    ]);
  });

  it('keeps an image heading whose alt text equals the file title, and lists its file', () => {
    const plan = planMarkdownExport([
      text(`diagram ${A}.md`, '# ![diagram](diagram.png)', '', 'Body'),
      { path: 'diagram.png', size: 12 },
    ]);
    expect(plan.pages[0]?.title).toBe('diagram');
    expect(plan.pages[0]?.document.content).toEqual([heading('diagram'), paragraph('Body')]);
    expect(JSON.stringify(plan.pages[0]?.document)).not.toContain('"link"');
    expect(plan.files).toEqual([{ path: 'diagram.png', size: 12, usedBy: [A] }]);
    expect(plan.losses).toEqual([
      {
        id: A,
        path: `diagram ${A}.md`,
        kind: 'left_out',
        part: 'diagram.png',
        reason: 'file_not_imported',
      },
    ]);
  });

  it('keeps a heading with a link even when its text is the title, and resolves the link', () => {
    const plan = planMarkdownExport([
      text(`Plan ${A}.md`, `# [Plan](Other%20${B}.md)`, '', 'Body'),
      text(`Other ${B}.md`, '# Other'),
    ]);
    const page = plan.pages.find(({ id }) => id === A);
    expect(page?.title).toBe('Plan');
    expect(page?.references).toEqual([B]);
    expect(page?.document.content).toEqual([
      {
        type: 'heading',
        attrs: { level: 1 },
        content: [
          {
            type: 'text',
            text: 'Plan',
            marks: [{ type: 'link', attrs: { href: `notnote-export:${B}` } }],
          },
        ],
      },
      paragraph('Body'),
    ]);
    expect(plan.losses).toEqual([]);
  });

  it('keeps a heading link to a missing file and reports the loss', () => {
    const plan = planMarkdownExport([text(`Plan ${A}.md`, '# [Plan](Gone.md)', '', 'Body')]);
    expect(plan.pages[0]?.title).toBe('Plan');
    expect(plan.pages[0]?.references).toEqual([]);
    expect(plan.pages[0]?.document.content).toEqual([heading('Plan'), paragraph('Body')]);
    expect(plan.losses).toEqual([
      {
        id: A,
        path: `Plan ${A}.md`,
        kind: 'left_out',
        part: 'Gone.md',
        reason: 'link_target_missing',
      },
    ]);
  });

  it('keeps a heading with an unsafe link and reports the loss', () => {
    const plan = planMarkdownExport([
      text(`Plan now ${A}.md`, '# Plan [now](javascript:run)', '', 'Body'),
    ]);
    expect(plan.pages[0]?.title).toBe('Plan now');
    expect(plan.pages[0]?.document.content).toEqual([heading('Plan now'), paragraph('Body')]);
    expect(plan.losses).toEqual([
      {
        id: A,
        path: `Plan now ${A}.md`,
        kind: 'left_out',
        part: 'javascript:run',
        reason: 'link_not_allowed',
      },
    ]);
  });
});

describe('links', () => {
  /** The document of a page in the folder `Plan`, next to other files. */
  function link(...lines: readonly string[]) {
    const plan = planMarkdownExport([
      text(`Plan ${A}.md`, '# Plan'),
      text(`Plan ${A}/Langkah (1) ガイド ${B}.md`, '# Langkah (1) ガイド'),
      text(`Plan ${A}/Tasks ${C}.csv`, 'Name', 'One'),
      text(`Plan ${A}/Tasks ${C}_all.csv`, 'Name', 'One'),
      text(`Plan ${A}/Page ${D}.md`, '# Page', '', ...lines),
    ]);
    const page = plan.pages.find(({ id }) => id === D);
    return { content: page?.document.content, references: page?.references, losses: plan.losses };
  }
  const reference = (id: string): string => `notnote-export:${id}`;

  it.each([
    [`../Plan%20${A}.md`, A],
    [`../Plan%20${A}/Tasks%20${C}.csv`, C],
    [`Tasks%20${C}_all.csv`, C],
    [`./Langkah%20(1)%20${encodeURIComponent('ガイド')}%20${B}.md`, B],
    [`Langkah%20(1)%20${encodeURIComponent('ガイド'.normalize('NFD'))}%20${B}.md`, B],
    [`%2e%2e/Plan%20${A}.md`, A],
  ])('replaces %s', (href, id) => {
    const { content, references, losses } = link(`[There](${href})`);
    expect(content).toEqual([paragraph('There', reference(id))]);
    expect(references).toEqual([id]);
    expect(exportReferenceId(reference(id))).toBe(id);
    expect(losses).toEqual([]);
  });

  it('reports the place in a page that a link loses', () => {
    const { content, losses } = link(`[There](../Plan%20${A}.md#part) and [here](#top)`);
    expect(JSON.stringify(content)).toContain(reference(A));
    expect(JSON.stringify(content)).toContain(reference(D));
    expect(losses.map(({ reason }) => reason)).toEqual(['link_to_block', 'link_to_block']);
  });

  it.each([
    ['Gone.md', 'link_target_missing'],
    ['100%.md', 'link_target_missing'],
    ['../../Plan.md', 'link_outside_export'],
    ['%2e%2e/%2e%2e/%2e%2e/etc/passwd', 'link_outside_export'],
    ['/etc/passwd', 'link_outside_export'],
    ['//example.com/a', 'link_outside_export'],
    ['C%3A/a.md', 'link_outside_export'],
    ['a%5Cb.md', 'link_outside_export'],
    ['a%00.md', 'link_outside_export'],
    ['javascript:run', 'link_not_allowed'],
    ['file:///etc/passwd', 'link_not_allowed'],
  ])('leaves only the text of %s', (href, reason) => {
    const { content, references, losses } = link(`Go [th**er**e](${href}) now`);
    expect(JSON.stringify(content)).not.toContain('"link"');
    expect(references).toEqual([]);
    expect(losses).toEqual([
      { id: D, path: `Plan ${A}/Page ${D}.md`, kind: 'left_out', part: href, reason },
    ]);
  });

  it('keeps links to the web and code that looks like a link', () => {
    const { content, losses } = link('[Web](https://example.com/a.md#b)', '', '`[a](file:///b)`');
    expect(content?.[0]).toEqual(paragraph('Web', 'https://example.com/a.md#b'));
    expect(losses).toEqual([]);
  });

  it('reports blocks that the editor cannot show', () => {
    // The editor has a node for everything in Markdown, so the block comes from its real mapping.
    const read = vi.mocked(markdownToDocument);
    const original = read.getMockImplementation() ?? markdownToDocument;
    onTestFinished(() => void read.mockImplementation(original));
    const url = 'https://example.com/a';
    read.mockImplementation((markdown) =>
      markdown.includes('EMBED')
        ? blocksToDocument([{ type: 'embed', text: [], url }])
        : original(markdown),
    );
    const { content, losses } = link('EMBED');
    expect(content).toEqual([paragraph(url, url)]);
    expect(losses).toMatchObject([{ id: D, part: 'embed', reason: 'no_editor_node' }]);
  });

  it('keeps an equation as its own block up to the target, and reports no loss', async () => {
    const equation = { type: 'equation', attrs: { expression: 'x^2' } };
    const { content, losses } = link('$$', 'x^2', '$$');
    expect(content).toEqual([equation]);
    expect(losses).toEqual([]);

    const written: unknown[] = [];
    const unused = () => Promise.reject(new Error('not used'));
    const target: ImportTarget = {
      createPage: ({ key }) => Promise.resolve({ id: key }),
      createDatabase: unused,
      addProperty: unused,
      addRow: unused,
      updateRow: unused,
      writePageDocument: ({ document }) => Promise.resolve(written.push(document)),
      urlOf: ({ id }) => `https://example.com/${id}`,
    };
    const plan = planMarkdownExport([text(`Page ${A}.md`, '# Page', '', '$$', 'x^2', '$$')]);
    const result = await importMarkdownExport(plan, target);
    expect(written).toEqual([{ type: 'doc', content: [equation] }]);
    expect([result.failures, result.losses]).toEqual([[], []]);
  });

  it('does not turn local links in code spans or code blocks into references', () => {
    const href = `./Langkah%20(1)%20${encodeURIComponent('ガイド')}%20${B}.md`;
    const { content, references, losses } = link(
      `Code \`[in](${href})\` and [real](${href})`,
      '',
      '```',
      `[fence](${href})`,
      '```',
      '',
      '    [indented](Gone.md)',
      '',
      '1.     [deep](Gone.md)',
    );
    expect(references).toEqual([B]);
    expect(JSON.stringify(content)).toContain(`[in](${href})`);
    expect(JSON.stringify(content)).toContain(`[fence](${href})`);
    expect(JSON.stringify(content)).toContain('[indented](Gone.md)');
    expect(JSON.stringify(content)).toContain('[deep](Gone.md)');
    expect(losses).toEqual([]);
  });

  it('handles nested, formatted and titled links beside simple ones', () => {
    const href = `./Langkah%20(1)%20${encodeURIComponent('ガイド')}%20${B}.md`;
    const { content, references, losses } = link(
      `[outer [inner](${href}) tail](${B}.md) and **[$ star $](${B}.md)**`,
      '',
      `[titled](<${href}> "Note") and [inner **bold**](${href})`,
    );
    expect(references).toEqual([B]);
    expect(JSON.stringify(content)).toContain('notnote-export:');
    expect(JSON.stringify(content)).toContain('"bold"');
    expect(losses.map(({ reason }) => reason)).toEqual(['link_target_missing']);
  });

  it('keeps the order of references and of mixed link losses', () => {
    const good = `./Langkah%20(1)%20${encodeURIComponent('ガイド')}%20${B}.md`;
    const { references, losses } = link(
      `[a](${good}) [gone](Gone.md) [frag](${good}#one) [out](../../up.md) [b](${good}) [a2](${good}#two) [net](https://example.com)`,
    );
    expect(references).toEqual([B]);
    expect(losses).toEqual([
      {
        id: D,
        path: `Plan ${A}/Page ${D}.md`,
        kind: 'left_out',
        part: 'Gone.md',
        reason: 'link_target_missing',
      },
      {
        id: D,
        path: `Plan ${A}/Page ${D}.md`,
        kind: 'simplified',
        part: `${good}#one`,
        reason: 'link_to_block',
      },
      {
        id: D,
        path: `Plan ${A}/Page ${D}.md`,
        kind: 'left_out',
        part: '../../up.md',
        reason: 'link_outside_export',
      },
      {
        id: D,
        path: `Plan ${A}/Page ${D}.md`,
        kind: 'simplified',
        part: `${good}#two`,
        reason: 'link_to_block',
      },
    ]);
  });

  it('leaves literal guillemets in text alone', () => {
    const good = `./Langkah%20(1)%20${encodeURIComponent('ガイド')}%20${B}.md`;
    const { content, references, losses } = link(`«quote» and [go](${good})`);
    expect(content?.[0]).toMatchObject({ type: 'paragraph' });
    expect(JSON.stringify(content)).toContain('«quote» and ');
    expect(JSON.stringify(content)).toContain('notnote-export:' + B);
    expect(references).toEqual([B]);
    expect(losses).toEqual([]);
  });

  it('reports unsafe links after spaces, tabs, newlines or angle brackets', () => {
    const { content, references, losses } = link(
      'Go [x]( javascript:run ) now',
      '',
      '[y](\n\tjavascript:alert\n)',
      '',
      '[z]( <file:///etc/passwd> )',
      '',
      '`[c]( javascript:run )`',
    );
    expect(JSON.stringify(content)).not.toContain('"link"');
    expect(JSON.stringify(content)).toContain('[c]( javascript:run )');
    expect(references).toEqual([]);
    expect(losses).toEqual([
      {
        id: D,
        path: `Plan ${A}/Page ${D}.md`,
        kind: 'left_out',
        part: 'javascript:run',
        reason: 'link_not_allowed',
      },
      {
        id: D,
        path: `Plan ${A}/Page ${D}.md`,
        kind: 'left_out',
        part: 'javascript:alert',
        reason: 'link_not_allowed',
      },
      {
        id: D,
        path: `Plan ${A}/Page ${D}.md`,
        kind: 'left_out',
        part: 'file:///etc/passwd',
        reason: 'link_not_allowed',
      },
    ]);
  });

  it('never rewrites link-looking text inside raw HTML tags on the fast path', () => {
    const target = `Plan%20${A}.md`;
    const { content, references, losses } = link(
      `<span title="[go](${target})">`,
      '',
      `<span data-x="[x](javascript:run)">`,
      '',
      `<span title="[go](${target})">and [real](../Plan%20${A}.md)</span>`,
    );
    const textNodes: EditorNode[] = [];
    const collect = (nodes: readonly EditorNode[]): void => {
      for (const node of nodes) {
        if (node.type === 'text') textNodes.push(node);
        if (node.content !== undefined) collect(node.content);
      }
    };
    collect(content ?? []);

    expect(references).toEqual([A]);
    expect(losses).toEqual([]);
    expect(
      textNodes.some(
        ({ text: value, marks }) =>
          value === `<span title="[go](${target})">` && marks === undefined,
      ),
    ).toBe(true);
    expect(
      textNodes.some(
        ({ text: value, marks }) =>
          value === '<span data-x="[x](javascript:run)">' && marks === undefined,
      ),
    ).toBe(true);
    expect(
      textNodes.some(
        ({ text: value, marks }) =>
          value === `<span title="[go](${target})">and ` && marks === undefined,
      ),
    ).toBe(true);
    expect(textNodes.some(({ text: value }) => value?.includes('«') || value?.includes('»'))).toBe(
      false,
    );
    expect(
      textNodes.some(
        ({ text: value, marks }) =>
          value === 'real' && marks?.some((mark) => mark.type === 'link') === true,
      ),
    ).toBe(true);
  });

  it('distinguishes real unsafe links from code or HTML lookalikes in one pass', () => {
    const { content, losses } = link(
      '[a](javascript:dup) and `[b](javascript:dup)`',
      '',
      '`[c](javascript:codeonly)`',
      '',
      '<span title="[d](javascript:intag)">',
      '',
      '[e](javascript:dup)',
    );
    expect(JSON.stringify(content)).not.toContain('"link"');
    expect(losses).toEqual([
      {
        id: D,
        path: `Plan ${A}/Page ${D}.md`,
        kind: 'left_out',
        part: 'javascript:dup',
        reason: 'link_not_allowed',
      },
    ]);
  });

  it('plans a paragraph with more links than a call can have arguments', () => {
    const count = 200_000;
    const { content, references, losses } = link(`[a](../Plan%20${A}.md) `.repeat(count));
    const [first] = content ?? [];
    const texts = first?.content ?? [];
    expect(texts.filter(({ marks }) => marks?.[0]?.attrs?.['href'] === reference(A))).toHaveLength(
      count,
    );
    expect(references).toEqual([A]);
    expect(losses).toEqual([]);
  });

  it('plans thousands of distinct unsafe links without quadratic rescanning', () => {
    const count = 20_000;
    const body = Array.from(
      { length: count },
      (_, index) => `[x${index}](javascript:alert${index})`,
    ).join(' ');
    const start = process.threadCpuUsage();
    const plan = planMarkdownExport([text(`Unsafe ${A}.md`, '# Unsafe', '', body)]);
    const { user, system } = process.threadCpuUsage(start);

    const page = plan.pages[0];
    expect(page?.references).toEqual([]);
    expect(JSON.stringify(page?.document)).not.toContain('"link"');
    expect(JSON.stringify(page?.document)).not.toContain('javascript:');
    const unsafe = plan.losses.filter(({ reason }) => reason === 'link_not_allowed');
    expect(unsafe).toHaveLength(count);
    expect(unsafe[0]?.part).toBe('javascript:alert0');
    expect(unsafe.at(-1)?.part).toBe(`javascript:alert${count - 1}`);
    expect((user + system) / 1_000_000).toBeLessThan(10);
  }, 60_000);
});

describe('databases', () => {
  const folder = `Tasks ${A}`;
  const csv = (...lines: readonly string[]) => text(`${folder}.csv`, ...lines);
  const all = (...lines: readonly string[]) => text(`${folder}_all.csv`, ...lines);

  it('plans columns and rows, and prefers the CSV file with all rows', () => {
    const plan = planMarkdownExport([
      text(`Home ${E}.md`, '# Home'),
      text(`Home ${E}/${folder}.csv`, 'Name,Points', 'One,1'),
      text(`Home ${E}/${folder}_all.csv`, 'Name,Points,Done', 'One,1,Yes', 'Two,2,No'),
      text(`Home ${E}/${folder}/One ${B}.md`, '# One', '', 'Points: 1', 'Done: Yes', '', 'Text'),
      text(`Home ${E}/${folder}/One ${B}/Sub ${C}.md`, '# Sub'),
    ]);
    const database = onlyDatabase(plan);
    expect(database).toMatchObject({ id: A, title: 'Tasks', parentId: E });
    expect(database.columns.map(({ name, type }) => [name, type])).toEqual([
      ['Name', 'title'],
      ['Points', 'number'],
      ['Done', 'checkbox'],
    ]);
    const [one, two] = database.rows;
    expect(one).toMatchObject({ id: B, title: 'One', values: { Name: 'One', Points: 1 } });
    expect(one?.page?.document.content).toEqual([paragraph('Text')]);
    expect(two).toMatchObject({ title: 'Two', values: { Name: 'Two', Done: false }, page: null });
    expect(plan.pages.map(({ id, parentId }) => [id, parentId])).toEqual([
      [E, null],
      [C, B],
    ]);
    expect(plan.order).toEqual([E, A, B, two?.id, C]);
    expect(plan.losses).toEqual([]);
  });

  it('joins rows with one title by their values, also with several lines', () => {
    const plan = planMarkdownExport([
      all('Name,Status,Note', 'Same,Open,"a\n\nb"', 'Same,Closed,', 'Same,Open,'),
      text(`${folder}/Same ${B}.md`, '# Same', '', 'Status: Closed', '', 'Second'),
      text(`${folder}/Same ${C}.md`, '# Same', '', 'Status: Open', 'Note: a', '', 'b', '', 'First'),
      text(`${folder}/Same ${D}.md`, '# Same', '', 'Status: Open', 'Note:', '', 'Third'),
    ]);
    const { rows } = onlyDatabase(plan);
    expect(rows.map(({ id }) => id)).toEqual([C, B, D]);
    expect(rows.map(({ page }) => page?.document.content)).toEqual([
      [paragraph('First')],
      [paragraph('Second')],
      [paragraph('Third')],
    ]);
    expect(plan.losses).toEqual([]);
  });

  it('prefers the row whose values are all in the page', () => {
    const plan = planMarkdownExport([
      csv('Name,Status,Note', 'Same,Open,x', 'Same,Open,'),
      text(`${folder}/Same ${B}.md`, '# Same', '', 'Status: Open'),
      text(`${folder}/Same ${C}.md`, '# Same', '', 'Status: Open', 'Note: x'),
    ]);
    expect(onlyDatabase(plan).rows.map(({ id }) => id)).toEqual([C, B]);
    expect(plan.losses).toEqual([]);
  });

  it('lets the order decide between rows that all fit, and reports it', () => {
    const plan = planMarkdownExport([
      csv('Name,Status', 'Same,Open', 'Same,Open', 'Other,Open'),
      text(`${folder}/Same ${B}.md`, '# Same', '', 'Status: Open'),
      text(`${folder}/Same ${C}.md`, '# Same', '', 'Status: Open'),
      text(`${folder}/Other ${D}.md`, '# Other'),
    ]);
    expect(onlyDatabase(plan).rows.map(({ id }) => id)).toEqual([B, C, D]);
    expect(plan.losses.map(({ id, reason }) => [id, reason])).toEqual([
      [B, 'several_rows_fit'],
      [C, 'several_rows_fit'],
    ]);
  });

  it('keeps a page without a row, with the values of its own lines', () => {
    const plan = planMarkdownExport([
      csv('Name,Points', 'One,1', 'New,5'),
      text(`${folder}/New ${B}.md`, '# New', '', 'Points: 7', '', 'Text'),
    ]);
    const { rows } = onlyDatabase(plan);
    expect(rows.map(({ title, values }) => [title, values['Points']])).toEqual([
      ['One', 1],
      ['New', 5],
      ['New', 7],
    ]);
    expect(rows[2]).toMatchObject({ id: B, page: { document: { content: [paragraph('Text')] } } });
    expect(new Set(rows.map(({ id }) => id)).size).toBe(3);
    expect(reasons(plan)).toEqual(['page_without_row']);
  });

  it('removes only the first lines that are columns of the database', () => {
    const plan = planMarkdownExport([
      csv('Name,Status: now,Status', 'One,A,B'),
      text(`${folder}/One ${B}.md`, '# One', '', 'Status: now: A', 'Hint: x', '', 'Status: B'),
      text(`Free ${C}.md`, '# Free', '', 'Status: B'),
    ]);
    const content = onlyDatabase(plan).rows[0]?.page?.document.content;
    expect(content).toEqual([paragraph('Hint: x'), paragraph('Status: B')]);
    expect(plan.pages[0]?.document.content).toEqual([paragraph('Status: B')]);
  });

  it('keeps dates as text and reports values that do not fit', () => {
    const date = '"January 5, 2026"';
    const plan = planMarkdownExport([csv('Name,Due', `One,${date}`, `Two,${date}`, `,${date}`)]);
    const { columns, rows } = onlyDatabase(plan);
    expect(columns[1]?.type).toBe('text');
    expect(rows[0]?.values).toEqual({ Name: 'One', Due: 'January 5, 2026' });
    expect(rows[2]?.title).toBe('');
    const long = planMarkdownExport([csv('Name', 'x'.repeat(600))]);
    expect(long.losses).toMatchObject([
      { id: onlyDatabase(long).rows[0]?.id, part: 'Name', reason: 'value_left_out' },
    ]);
  });

  it('leaves no address of a file in a value', () => {
    const plan = planMarkdownExport([
      csv('Name,Next,Photo', `One,"Two, b (${folder}/Two%20${C}.md)",${folder}/One%20${B}/a.png`),
      text(
        `${folder}/One ${B}.md`,
        '# One',
        '',
        `Next: Two, b (Two%20${C}.md)`,
        `Photo: One%20${B}/a.png`,
      ),
      text(`${folder}/Two ${C}.md`, '# Two'),
      { path: `${folder}/One ${B}/a.png`, size: 9 },
    ]);
    const [one] = onlyDatabase(plan).rows;
    expect(one).toMatchObject({ id: B, values: { Next: 'Two, b', Photo: 'a.png' } });
    expect(one?.page?.document.content).toEqual([{ type: 'paragraph' }]);
    expect(plan.files).toMatchObject([{ usedBy: [B] }]);
    expect(reasons(plan)).toEqual(['page_without_row', 'relation_as_text', 'file_not_imported']);
  });

  it('reads a CSV file with blank lines and with rows that have more cells than the header', () => {
    const { columns, rows } = onlyDatabase(planMarkdownExport([csv('', 'Name', '', 'One,1')]));
    expect(columns.map(({ name }) => name)).toEqual(['Name', 'Column 2']);
    expect(rows.map(({ values }) => values)).toEqual([{ Name: 'One', 'Column 2': 1 }]);
    expect(titles(onlyDatabase(planMarkdownExport([csv('Name', '', 'One')])).rows)).toEqual([
      '',
      'One',
    ]);
  });

  it('keeps the pages of a CSV file that cannot be read', () => {
    const page = text(`${folder}/One ${B}.md`, '# One', '', 'Status: Open');
    const plan = planMarkdownExport([csv('Name,"Status'), page]);
    expect(plan.databases).toEqual([]);
    expect(plan.pages).toMatchObject([
      { id: B, parentId: null, document: { content: [paragraph('Status: Open')] } },
    ]);
    expect(reasons(plan)).toEqual(['database_not_read', 'not_in_its_parent']);
    const other = planMarkdownExport([csv('Name', 'One'), all(''), page]);
    expect(onlyDatabase(other).rows).toMatchObject([{ id: B, title: 'One' }]);
  });

  it('keeps the text of unresolved relations and reports each missing or outside target once', () => {
    const plan = planMarkdownExport([
      csv(
        'Name,Next,Rel',
        `One,"Other (Gone.md), Also (Gone.md)",Here (Here%20${C}.md)`,
        'Two,Away (../../Outside.md),',
      ),
      text(`Here ${C}.md`, '# Here'),
    ]);
    const { rows } = onlyDatabase(plan);
    expect(rows[0]?.values).toEqual({
      Name: 'One',
      Next: 'Other (Gone.md), Also (Gone.md)',
      Rel: 'Here',
    });
    expect(rows[1]?.values).toEqual({ Name: 'Two', Next: 'Away (../../Outside.md)' });
    expect(plan.losses.map(({ kind, part, reason }) => [kind, part, reason])).toEqual([
      ['left_out', 'Gone.md', 'link_target_missing'],
      ['simplified', `Here ${C}.md`, 'relation_as_text'],
      ['left_out', '../../Outside.md', 'link_outside_export'],
    ]);
  });

  it('joins a row page with an unresolved relation by its retained text without duplicate losses', () => {
    const plan = planMarkdownExport([
      csv('Name,Rel', 'One,Other (Gone.md)'),
      text(`${folder}/One ${B}.md`, '# One', '', 'Rel: Other (Gone.md)', '', 'Body'),
      text(`${folder}/Free ${C}.md`, '# Free', '', 'Rel: Missing (Absent.md)'),
    ]);
    const { rows } = onlyDatabase(plan);
    expect(rows.map(({ id, page }) => [id, page !== null])).toEqual([
      [B, true],
      [C, true],
    ]);
    expect(rows[0]?.page?.document.content).toEqual([paragraph('Body')]);
    expect(plan.losses.map(({ id, part, reason }) => [id, part, reason])).toEqual([
      [C, null, 'page_without_row'],
      [B, 'Gone.md', 'link_target_missing'],
      [C, 'Absent.md', 'link_target_missing'],
    ]);
  });

  it('resolves the whole value before splitting multi-values for comma file names', () => {
    const assetPath = `${folder}/cat, dog.png`;
    const plan = planMarkdownExport([
      csv('Name,Photo', `One,"${assetPath}"`),
      text(`${folder}/One ${B}.md`, '# One', '', 'Photo: cat, dog.png', '', 'Body'),
      { path: assetPath, size: 7 },
    ]);
    const { rows } = onlyDatabase(plan);
    expect(rows).toHaveLength(1);
    const [one] = rows;
    expect(one).toMatchObject({ id: B, values: { Name: 'One', Photo: 'cat, dog.png' } });
    expect(one?.page?.document.content).toEqual([paragraph('Body')]);
    expect(JSON.stringify(one?.page?.document)).not.toContain(assetPath);
    expect(JSON.stringify(one?.values)).not.toContain(assetPath);
    expect(plan.files).toEqual([{ path: assetPath, size: 7, usedBy: [B] }]);
    expect(plan.losses).toEqual([
      {
        id: B,
        path: `${folder}/One ${B}.md`,
        kind: 'left_out',
        part: assetPath,
        reason: 'file_not_imported',
      },
    ]);
  });

  it('reads a property line with more files than a call can have arguments', () => {
    const plan = planMarkdownExport([
      csv('Name,Photo', 'One,x'),
      text(`${folder}/New ${B}.md`, '# New', '', `Photo: ${'a.png, '.repeat(200_000)}a.png`),
      { path: `${folder}/a.png`, size: 1 },
    ]);
    expect(onlyDatabase(plan).rows[1]).toMatchObject({ id: B, title: 'New' });
    expect(plan.files).toEqual([{ path: `${folder}/a.png`, size: 1, usedBy: [B] }]);
  });

  it('still splits multi-values and resolves relation titles with a comma as one item', () => {
    const plan = planMarkdownExport([
      csv('Name,Photos,Rel', `One,"${folder}/a.png, ${folder}/b.png","Cat, Dog (Here%20${D}.md)"`),
      { path: `${folder}/a.png`, size: 1 },
      { path: `${folder}/b.png`, size: 2 },
      text(`Here ${D}.md`, '# Here'),
    ]);
    const [row] = onlyDatabase(plan).rows;
    expect(row?.values.Photos).toBe('a.png, b.png');
    expect(row?.values.Rel).toBe('Cat, Dog');
    expect(plan.files.map(({ path, usedBy }) => [path, usedBy])).toEqual([
      [`${folder}/a.png`, [row?.id]],
      [`${folder}/b.png`, [row?.id]],
    ]);
  });
});

describe('files', () => {
  it('lists files with the pages that use them and leaves no address in the document', () => {
    const plan = planMarkdownExport([
      text(
        `Plan ${A}.md`,
        '# Plan',
        '',
        `![A cat](Plan%20${A}/cat%201.png)`,
        '',
        `![](Plan%20${A}/cat%201.png)`,
        '',
        `Read [the paper](Plan%20${A}/paper.pdf) and ![](Plan%20${A}/cat%201.png)`,
        '',
        '![Gone](gone.png)',
        '',
        '![Web](https://example.com/a.png)',
      ),
      { path: `Plan ${A}/cat 1.png`, size: 12 },
      { path: `Plan ${A}/paper.pdf`, size: 34 },
      text('notes.txt', 'é'),
    ]);
    expect(plan.files).toEqual([
      { path: `Plan ${A}/cat 1.png`, size: 12, usedBy: [A] },
      { path: `Plan ${A}/paper.pdf`, size: 34, usedBy: [A] },
      { path: 'notes.txt', size: 2, usedBy: [] },
    ]);
    expect(plan.pages[0]?.document.content).toEqual([
      paragraph('A cat'),
      paragraph('cat 1.png'),
      paragraph('Read the paper and cat 1.png'),
      paragraph('Gone'),
      { type: 'image', attrs: { src: 'https://example.com/a.png', alt: 'Web' } },
    ]);
    expect(plan.losses.map(({ id, part, reason }) => [id, part, reason])).toEqual([
      [A, `Plan ${A}/cat 1.png`, 'file_not_imported'],
      [A, `Plan ${A}/paper.pdf`, 'file_not_imported'],
      [A, 'gone.png', 'link_target_missing'],
      [null, null, 'file_not_imported'],
    ]);
  });

  it.each([
    '../a.md',
    'a/../../b.md',
    '/a.md',
    'C:/a.md',
    'a\\b.md',
    'a\0.md',
    'a\n.md',
    'a//b',
    '',
  ])('reports the path %j and goes on', (path) => {
    const plan = planMarkdownExport([text(path, '# Bad'), text(`Plan ${A}.md`, '# Plan')]);
    expect(titles(plan.pages)).toEqual(['Plan']);
    expect(plan.losses).toEqual([
      { id: null, path, kind: 'left_out', part: null, reason: 'invalid_path' },
    ]);
  });

  it('uses the first of two files with one path', () => {
    const plan = planMarkdownExport([
      text('ガ.md'.normalize('NFC'), 'First'),
      text('ガ.md'.normalize('NFD'), 'Second'),
      { path: '.md', size: 1 },
    ]);
    expect(plan.pages).toMatchObject([{ document: { content: [paragraph('First')] } }]);
    expect(reasons(plan)).toEqual(['duplicate_path', 'file_not_imported']);
  });
});

describe('limits', () => {
  let fullTextFiles: ReturnType<typeof text>[] | undefined;
  const textAtByteCap = (): ReturnType<typeof text>[] => {
    if (fullTextFiles === undefined) {
      const part = 'é'.repeat(5_000_000);
      fullTextFiles = Array.from({ length: 20 }, (_, index) => text(`${index}.txt`, part));
    }
    return fullTextFiles;
  };

  it('accepts 20,000 files and rejects more', () => {
    const files = Array.from({ length: 20_001 }, (_, index) => ({ path: `${index}.png`, size: 1 }));
    expect(planMarkdownExport(files.slice(1)).files).toHaveLength(20_000);
    const message =
      'export_too_many_files: The export has 20001 files, and at most 20000 can be imported at once';
    expect(codeOf(() => planMarkdownExport(files))).toBe(message);
    expect(codeOf(() => planMarkdownExport(files, { maxFiles: 30_000 }))).toBe(message);
  });

  it('rejects more than 200 MB of text, counted in bytes', () => {
    const files = textAtByteCap();
    expect(planMarkdownExport(files).files).toHaveLength(20);
    expect(codeOf(() => planMarkdownExport([...files, text('a.md', 'a')]))).toBe(
      'export_too_large: The export has 200000001 bytes of text, and at most 200000000 can be imported at once',
    );
    expect(codeOf(() => planMarkdownExport([text('a.md', 'é')], { maxTextBytes: 1 }))).toContain(
      'export_too_large',
    );
  });

  it('falls back to the default caps for NaN and infinite option values', () => {
    const files = Array.from({ length: 20_001 }, (_, index) => ({ path: `${index}.png`, size: 1 }));
    const message =
      'export_too_many_files: The export has 20001 files, and at most 20000 can be imported at once';
    expect(codeOf(() => planMarkdownExport(files, { maxFiles: Number.NaN }))).toBe(message);
    expect(codeOf(() => planMarkdownExport(files, { maxFiles: Number.POSITIVE_INFINITY }))).toBe(
      message,
    );

    const big = [...textAtByteCap(), text('a.md', 'a')];
    const sizeMessage =
      'export_too_large: The export has 200000001 bytes of text, and at most 200000000 can be imported at once';
    expect(codeOf(() => planMarkdownExport(big, { maxTextBytes: Number.NaN }))).toBe(sizeMessage);
    expect(codeOf(() => planMarkdownExport(big, { maxTextBytes: Number.NEGATIVE_INFINITY }))).toBe(
      sizeMessage,
    );

    expect(planMarkdownExport([text('a.md', 'ok')], { maxFiles: Number.NaN }).pages).toHaveLength(
      1,
    );
  });

  it('plans 5,000 pages with 50 links each in less than 5 seconds of CPU time', () => {
    const count = 5_000;
    const files = Array.from({ length: count }, (_, page) =>
      text(
        `Page ${page} ${hex(page)}.md`,
        `# Page ${page}`,
        '',
        ...Array.from({ length: 50 }, (_, index) => {
          const target = (page * 7 + index) % count;
          return `- See [page ${target}](Page%20${target}%20${hex(target)}.md) for more`;
        }),
      ),
    );
    // Every run must fit the budget; two runs keep the allocations and CPU time in CI modest.
    const runs = [1, 2].map(() => {
      const start = process.threadCpuUsage();
      const plan = planMarkdownExport(files);
      const { user, system } = process.threadCpuUsage(start);
      expect(plan.pages).toHaveLength(count);
      expect(plan.pages.every(({ references }) => references.length === 50)).toBe(true);
      expect(plan.losses).toEqual([]);
      return (user + system) / 1_000_000;
    });
    expect(Math.max(...runs)).toBeLessThan(5);
  }, 60_000);
});
