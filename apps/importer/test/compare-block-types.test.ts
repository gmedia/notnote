import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import {
  compareBlockTypes,
  type BlockTypeComparison,
  type BlockTypePageChange,
} from '../src/compare-block-types';
import { listContent } from '../src/content';
import { findPages, openHtmlExport } from '../src/inspect';
import * as root from '../src/index';
import { findContent, findFidelityBlockTypes, findFormatting } from '../src/links';
import { pageTitle } from '../src/pages';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const U3 = '33333333-3333-4333-8333-333333333333';
const NOTES_ID = '11111111111141118111111111111111';
const OLD_ID = '22222222222222222222222222222222';
const BUDGET_ID = '33333333333333333333333333333333';
const KEEP_ID = '44444444444444444444444444444444';
const DUP_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CASE_ID = 'abcdef1234567890abcdef1234567890';
const PART = 'Export-1-Part-1.zip';
const TIME_LIMIT_MS = 2000;

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-block-types-'));
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
  return join(parent, name);
}

function pageHtml(blocks: string, title = 'Notes'): string {
  return `<html><head><title>${title}</title></head><body><div class="page-body">${blocks}</div></body></html>`;
}

function bareHtml(blocks: string): string {
  return `<html><body><div class="page-body">${blocks}</div></body></html>`;
}

function writeFolder(files: Files, name = 'export'): string {
  const folder = newPath(name);
  writeIntoFolder(folder, files);
  return folder;
}

function writeIntoFolder(folder: string, files: Files): void {
  mkdirSync(folder, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const file = join(folder, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

function writeZip(entries: readonly ZipEntry[], name = 'export.zip'): string {
  const file = newPath(name);
  writeFileSync(file, buildZip(entries));
  return file;
}

function writePartZip(files: Files): string {
  return writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]);
}

function run(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

function caughtError(runAction: () => void): Error {
  try {
    runAction();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    throw new Error('thrown value is not an Error');
  }
  throw new Error('expected function to throw');
}

function expectNotNoteCode(runAction: () => void, code: string): NotNoteError {
  const error = caughtError(runAction);
  expect(error).toBeInstanceOf(NotNoteError);
  if (!(error instanceof NotNoteError)) {
    throw new Error('expected NotNoteError');
  }
  expect(error.code).toBe(code);
  return error;
}

function hex(value: number, length: number): string {
  return value.toString(16).padStart(length, '0');
}

function blockUuid(page: number, block: number): string {
  return `${hex(page, 8)}-${hex(block, 4)}-4${hex(block, 3)}-8${hex(block, 3)}-${hex(page * 100 + block, 12)}`;
}

const NOTES_FILE = `Notes ${NOTES_ID}.html`;
const OLD_FILE = `Old ${OLD_ID}.html`;
const BUDGET_FILE = `Budget ${BUDGET_ID}.html`;
const KEEP_FILE = `Keep ${KEEP_ID}.html`;

function exampleFilesOld(): Files {
  return {
    [NOTES_FILE]: pageHtml(`<p id="${U1}">same</p>`, 'Notes'),
    [OLD_FILE]: pageHtml(`<blockquote id="${U2}">gone</blockquote>`, 'Old'),
    [KEEP_FILE]: pageHtml(`<p id="${U1}">same</p>`, 'Keep'),
  };
}

function exampleFilesNew(): Files {
  return {
    [BUDGET_FILE]: pageHtml(`<p id="${U3}">new</p>`, 'Budget'),
    [KEEP_FILE]: pageHtml(`<p id="${U1}">same</p>`, 'Keep'),
    [NOTES_FILE]: pageHtml(`<h1 id="${U1}">same</h1>`, 'Notes'),
  };
}

const EXAMPLE_EXPECTED: BlockTypeComparison = {
  pages: [
    {
      change: 'added',
      title: 'Budget',
      id: BUDGET_ID,
      previousBlocks: [],
      blocks: ['paragraph'],
    },
    {
      change: 'removed',
      title: 'Old',
      id: OLD_ID,
      previousBlocks: ['quote'],
      blocks: [],
    },
    {
      change: 'changed',
      title: 'Notes',
      id: NOTES_ID,
      previousBlocks: ['paragraph'],
      blocks: ['heading_1'],
    },
  ],
  unchanged: 1,
};

const EXAMPLE_TEXT = [
  `Added: Budget -> https://app.notion.com/p/${BUDGET_ID} (blocks: paragraph)`,
  `Removed: Old -> https://app.notion.com/p/${OLD_ID} (was: quote)`,
  `Changed: Notes -> https://app.notion.com/p/${NOTES_ID} (was: paragraph, now: heading_1)`,
  '',
  'Added:        1',
  'Removed:      1',
  'Changed:      1',
  'Unchanged:    1',
  '',
].join('\n');

describe('compareBlockTypes module contract', () => {
  it('is exported from its own module with arity 2 and leaves package root untouched', () => {
    expect(typeof compareBlockTypes).toBe('function');
    expect(compareBlockTypes.length).toBe(2);
    expect(Object.keys(root)).toEqual(['runCli', 'usage']);
    expect(root).not.toHaveProperty('compareBlockTypes');
  });

  it('returns the readonly five-field shape with exact keys and JSON round-trip equality', () => {
    const oldDir = writeFolder(exampleFilesOld(), 'old');
    const newDir = writeFolder(exampleFilesNew(), 'new');
    const result: BlockTypeComparison = compareBlockTypes(oldDir, newDir);
    const first: BlockTypePageChange | undefined = result.pages[0];
    expect(first?.change).toBe('added');
    expect(first?.title).toBe('Budget');
    expect(first?.id).toBe(BUDGET_ID);
    expect(first?.previousBlocks).toEqual([]);
    expect(first?.blocks).toEqual(['paragraph']);

    expect(result).toEqual(EXAMPLE_EXPECTED);
    expect(Object.keys(result)).toEqual(['pages', 'unchanged']);
    expect(Number.isInteger(result.unchanged)).toBe(true);
    expect(result.pages).toHaveLength(3);
    for (const entry of result.pages) {
      expect(Object.keys(entry)).toEqual(['change', 'title', 'id', 'previousBlocks', 'blocks']);
      expect('previousTitle' in entry).toBe(false);
    }
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(compareBlockTypes(oldDir, newDir)).toEqual(result);
    expect(compareBlockTypes(oldDir, newDir)).not.toBe(result);
  });
});

describe('usage and CLI argument handling', () => {
  it('updates the four usage spots and keeps unrelated lines unchanged', () => {
    const text = usage();
    expect(text).toContain(
      '  notnote-import formatting <export.zip>\n  notnote-import compare-block-types <old> <new>\n  notnote-import compare-equations <old> <new>\n  notnote-import broken-anchors <folder>\n  notnote-import broken-anchors <export.zip>\n  notnote-import code-blocks <folder>\n  notnote-import code-blocks <export.zip>\n  notnote-import compare-code-blocks <old> <new>\n  notnote-import plan',
    );
    expect(text).toContain(
      'compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.',
    );
    expect(text).toContain(
      'compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. The other commands follow in Phase 0/1.',
    );
    expect(text).toContain(
      'For compare, compare-parents, compare-layout, compare-checksums, compare-content, compare-formatting, compare-block-types, compare-equations and compare-code-blocks, <old> and <new> are each a folder or a ZIP file, and the older export comes first.',
    );
    expect(text).toContain(
      'For compare-manifest, <old> and <new> are each a folder, a ZIP file or a .json file saved with manifest --json, and the older one comes first.',
    );
    expect(text).toContain('compare-content is experimental: its name and output may change.');
    expect(text).toContain('content is experimental: its name and output may change.');
    expect(text).not.toContain('compare-block-types is experimental');
  });

  it('prints usage on --help and exits 0', () => {
    const result = run('--help');
    expect(result).toEqual({ exitCode: 0, stdout: `${usage()}\n`, stderr: '' });
    expect(result.stdout).toContain('notnote-import compare-block-types <old> <new>');
  });

  it.each([
    [],
    ['one'],
    ['a', 'b', 'c'],
    ['a', 'b', '--jsn'],
    ['--jsn', 'a', 'b'],
    ['--check=true', 'a', 'b'],
    ['--exit-code', 'a', 'b'],
    ['--check', 'a'],
    ['--check', 'a', 'b', 'c'],
    ['--unknown', 'b'],
    ['--', 'b'],
    ['--json'],
    ['', 'b'],
  ])('rejects bad arguments %j with usage on stderr and exit 1', (...args: string[]) => {
    const expected = { exitCode: 1, stdout: '', stderr: `${usage()}\n` };
    expect(run('compare-block-types', ...args)).toEqual(expected);
    expect(run('compare-block-types', '--json', ...args, '--json')).toEqual(expected);
  });
});

describe('block type blind spots and negative controls', () => {
  it('detects same-text paragraph to heading_1 edit that findContent and listContent miss', () => {
    const oldHtml = pageHtml(`<p id="${U1}">same</p>`, 'Notes');
    const newHtml = pageHtml(`<h1 id="${U1}">same</h1>`, 'Notes');
    const oldDir = writeFolder({ [NOTES_FILE]: oldHtml }, 'old');
    const newDir = writeFolder({ [NOTES_FILE]: newHtml }, 'new');

    expect(findContent(oldHtml)).toEqual(findContent(newHtml));
    expect(listContent(oldDir).map((page) => page.content)).toEqual(
      listContent(newDir).map((page) => page.content),
    );

    const expected: BlockTypeComparison = {
      pages: [
        {
          change: 'changed',
          title: 'Notes',
          id: NOTES_ID,
          previousBlocks: ['paragraph'],
          blocks: ['heading_1'],
        },
      ],
      unchanged: 0,
    };
    expect(compareBlockTypes(oldDir, newDir)).toEqual(expected);
    expect(run('compare-block-types', oldDir, newDir)).toEqual({
      exitCode: 0,
      stdout: [
        `Changed: Notes -> https://app.notion.com/p/${NOTES_ID} (was: paragraph, now: heading_1)`,
        '',
        'Added:        0',
        'Removed:      0',
        'Changed:      1',
        'Unchanged:    0',
        '',
      ].join('\n'),
      stderr: '',
    });
    expect(run('compare-block-types', oldDir, newDir, '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify(expected, null, 2)}\n`,
      stderr: '',
    });
  });

  it('detects same-text paragraph and heading_1 order swap', () => {
    const oldHtml = pageHtml(`<p id="${U1}">same</p><h1 id="${U2}">same</h1>`);
    const newHtml = pageHtml(`<h1 id="${U2}">same</h1><p id="${U1}">same</p>`);
    expect(findContent(oldHtml)).toEqual(findContent(newHtml));

    const oldDir = writeFolder({ [NOTES_FILE]: oldHtml }, 'old');
    const newDir = writeFolder({ [NOTES_FILE]: newHtml }, 'new');
    expect(compareBlockTypes(oldDir, newDir)).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'Notes',
          id: NOTES_ID,
          previousBlocks: ['paragraph', 'heading_1'],
          blocks: ['heading_1', 'paragraph'],
        },
      ],
      unchanged: 0,
    });
  });

  it('detects added div UUID block as unsupported even though findContent is equal', () => {
    const oldHtml = pageHtml(`<p id="${U1}">same</p>`);
    const newHtml = pageHtml(`<p id="${U1}">same</p><div id="${U3}"></div>`);
    expect(findContent(oldHtml)).toEqual(findContent(newHtml));

    const oldDir = writeFolder({ [NOTES_FILE]: oldHtml }, 'old');
    const newDir = writeFolder({ [NOTES_FILE]: newHtml }, 'new');
    expect(compareBlockTypes(oldDir, newDir)).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'Notes',
          id: NOTES_ID,
          previousBlocks: ['paragraph'],
          blocks: ['paragraph', 'unsupported'],
        },
      ],
      unchanged: 0,
    });
  });

  it('ignores strong inline mark wrap while findFormatting bold count rises 0 to 1', () => {
    const oldHtml = pageHtml(`<p id="${U1}">same</p>`);
    const newHtml = pageHtml(`<p id="${U1}"><strong>same</strong></p>`);
    expect(findFormatting(oldHtml).bold).toBe(0);
    expect(findFormatting(newHtml).bold).toBe(1);

    const oldDir = writeFolder({ [NOTES_FILE]: oldHtml }, 'old');
    const newDir = writeFolder({ [NOTES_FILE]: newHtml }, 'new');
    expect(compareBlockTypes(oldDir, newDir)).toEqual({ pages: [], unchanged: 1 });
    expect(run('compare-block-types', oldDir, newDir)).toEqual({
      exitCode: 0,
      stdout: 'Added:        0\nRemoved:      0\nChanged:      0\nUnchanged:    1\n',
      stderr: '',
    });
  });
});

describe('buckets, ordering, ID case, and stem invariance', () => {
  it('orders added then removed then changed by lowercase id code-unit with unique ids', () => {
    const addedIds = [
      'b0000000000000000000000000000000',
      '10000000000000000000000000000000',
      'e0000000000000000000000000000000',
    ];
    const removedIds = ['f0000000000000000000000000000000', '00000000000000000000000000000000'];
    const changedIds = [
      'd0000000000000000000000000000000',
      '30000000000000000000000000000000',
      '90000000000000000000000000000000',
    ];
    const unchangedIds = ['c0000000000000000000000000000000', '20000000000000000000000000000000'];
    const stems = [
      'Zed',
      'Alpha',
      'Mid',
      'Beta',
      'Yankee',
      'Able',
      'Xray',
      'Baker',
      'Victor',
      'Tango',
    ];
    const allIds = [...addedIds, ...removedIds, ...changedIds, ...unchangedIds];
    const oldFiles: Record<string, string> = {};
    const newFiles: Record<string, string> = {};
    for (let index = 0; index < allIds.length; index += 1) {
      const id = allIds[index] ?? '';
      const file = `${stems[index]} ${id}.html`;
      if (unchangedIds.includes(id)) {
        oldFiles[file] = pageHtml(`<p id="${U1}">same</p>`, `Keep ${index}`);
        newFiles[file] = pageHtml(`<p id="${U1}">same</p>`, `Keep ${index}`);
      } else if (changedIds.includes(id)) {
        oldFiles[file] = pageHtml(`<p id="${U1}">old</p>`, `Old ${index}`);
        newFiles[file] = pageHtml(`<h1 id="${U1}">new</h1>`, `New ${index}`);
      } else if (removedIds.includes(id)) {
        oldFiles[file] = pageHtml(`<blockquote id="${U2}">gone</blockquote>`, `Gone ${index}`);
      } else {
        newFiles[file] =
          id === addedIds[2]
            ? pageHtml('', `Empty ${index}`)
            : pageHtml(`<p id="${U1}">added</p>`, `Added ${index}`);
      }
    }

    const result = compareBlockTypes(writeFolder(oldFiles, 'old'), writeFolder(newFiles, 'new'));
    const codeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    expect(result.pages.map(({ id }) => id)).toEqual([
      ...addedIds.slice().sort(codeUnit),
      ...removedIds.slice().sort(codeUnit),
      ...changedIds.slice().sort(codeUnit),
    ]);
    expect(new Set(result.pages.map(({ id }) => id)).size).toBe(result.pages.length);
    for (const entry of result.pages) {
      expect(entry.id).toMatch(/^[0-9a-f]{32}$/);
      if (entry.change === 'added') expect(entry.previousBlocks).toEqual([]);
      if (entry.change === 'removed') expect(entry.blocks).toEqual([]);
      if (entry.change === 'changed') expect(entry.previousBlocks).not.toEqual(entry.blocks);
    }
    const emptyAdded = result.pages.find((entry) => entry.id === addedIds[2]);
    expect(emptyAdded).toMatchObject({ change: 'added', blocks: [] });
    expect(result.unchanged).toBe(2);
  });

  it('treats upper and lower filename hex case insensitively and outputs lowercase ids', () => {
    const upperFile = `Notes ${CASE_ID.toUpperCase()}.html`;
    const lowerFile = `Notes ${CASE_ID}.html`;
    const oldDir = writeFolder({ [upperFile]: pageHtml(`<p id="${U1}">same</p>`) }, 'old');
    const sameNewDir = writeFolder({ [lowerFile]: pageHtml(`<p id="${U1}">same</p>`) }, 'new');
    expect(compareBlockTypes(oldDir, sameNewDir)).toEqual({ pages: [], unchanged: 1 });

    const changedNewDir = writeFolder(
      { [lowerFile]: pageHtml(`<h1 id="${U1}">same</h1>`) },
      'new2',
    );
    const changed = compareBlockTypes(oldDir, changedNewDir);
    expect(changed).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'Notes',
          id: CASE_ID,
          previousBlocks: ['paragraph'],
          blocks: ['heading_1'],
        },
      ],
      unchanged: 0,
    });
    expect(changed.pages[0]?.id).toBe(changed.pages[0]?.id.toLowerCase());
  });

  it('ignores renamed stem and stem-fallback title when sequence is unchanged', () => {
    const oldDir = writeFolder(
      { [`Draft ${NOTES_ID}.html`]: bareHtml(`<p id="${U1}">same</p>`) },
      'old',
    );
    const newDir = writeFolder(
      { [`Final ${NOTES_ID}.html`]: bareHtml(`<p id="${U1}">edited</p>`) },
      'new',
    );
    expect(pageTitle(bareHtml('<p>x</p>'), 'Draft')).toBe('Draft');
    expect(compareBlockTypes(oldDir, newDir)).toEqual({ pages: [], unchanged: 1 });
  });
});

describe('canonical tuple, titles, and duplicate versions', () => {
  it('picks minimum file.name by code-unit path comparison including directory prefix', () => {
    const I = DUP_ID;
    const files = {
      [`B-note ${I}.html`]: pageHtml(`<h1 id="${U1}">b</h1>`, 'From B'),
      [`a-dir/A-note ${I}.html`]: pageHtml(`<blockquote id="${U2}">q</blockquote>`, 'From A-dir'),
    };
    const found = findPages(openHtmlExport(writeFolder(files, 'probe')).counted).map(
      ({ file }) => file.name,
    );
    expect(found).toContain(`B-note ${I}.html`);
    expect(found).toContain(`a-dir/A-note ${I}.html`);
    expect('B-note' < 'a-dir').toBe(true);

    const oldDir = writeFolder(files, 'old');
    const newDir = writeFolder(
      { [`B-note ${I}.html`]: pageHtml(`<h1 id="${U1}">b</h1>`, 'From B') },
      'new',
    );
    expect(compareBlockTypes(oldDir, newDir)).toEqual({ pages: [], unchanged: 1 });
  });

  it('uses sequence then title tie-breaks only when earlier tuple fields tie', () => {
    const I = DUP_ID;
    // Same file.name cannot occur twice in a folder, so sequence tie-break is covered by
    // cross-checking against the oracle over many multi-file IDs.
    const oldFiles: Files = {
      [`A ${I}.html`]: pageHtml(`<h1 id="${U1}">one</h1>`, 'A title'),
      [`B ${I}.html`]: pageHtml(`<p id="${U2}">two</p>`, 'B title'),
      [`C ${I}.html`]: pageHtml(`<h2 id="${U3}">three</h2>`, 'C title'),
      [`Notes ${NOTES_ID}.html`]: pageHtml(`<p id="${U1}">keep</p>`, 'Old Keep'),
    };
    const newFiles: Files = {
      [`C ${I}.html`]: pageHtml(
        `<blockquote id="${U3}">changed non-canonical</blockquote>`,
        'Changed C',
      ),
      [`B ${I}.html`]: pageHtml(`<p id="${U2}">still non-canonical</p>`, 'B title'),
      [`A ${I}.html`]: pageHtml(`<h1 id="${U1}">one</h1>`, 'A title'),
      [`Notes ${NOTES_ID}.html`]: pageHtml(`<p id="${U1}">keep changed text</p>`, 'New Keep'),
    };
    const oldDir = writeFolder(oldFiles, 'old');
    const newDir = writeFolder(newFiles, 'new');
    expect(compareBlockTypes(oldDir, newDir)).toEqual({ pages: [], unchanged: 2 });
    expect(compareBlockTypes(oldDir, newDir)).toEqual(oracleCompare(oldDir, newDir));
  });

  it('falls back to stem name for blank or missing title and uses canonical new or old title by change', () => {
    const I = DUP_ID;
    const blankOld = writeFolder(
      { [`Notes ${I}.html`]: pageHtml(`<p id="${U1}">a</p>`, '   ') },
      'old',
    );
    const blankNew = writeFolder(
      { [`Notes ${I}.html`]: pageHtml(`<h1 id="${U1}">a</h1>`, '') },
      'new',
    );
    expect(compareBlockTypes(blankOld, blankNew)).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'Notes',
          id: I,
          previousBlocks: ['paragraph'],
          blocks: ['heading_1'],
        },
      ],
      unchanged: 0,
    });

    const titleChanged = compareBlockTypes(
      writeFolder({ [`Notes ${I}.html`]: pageHtml(`<p id="${U1}">a</p>`, 'Old Title') }, 'old2'),
      writeFolder({ [`Notes ${I}.html`]: pageHtml(`<p id="${U1}">b</p>`, 'New Title') }, 'new2'),
    );
    expect(titleChanged).toEqual({ pages: [], unchanged: 1 });

    const renamedTitle = compareBlockTypes(
      writeFolder({ [`Notes ${I}.html`]: pageHtml(`<p id="${U1}">a</p>`, 'Old') }, 'old3'),
      writeFolder({ [`Notes ${I}.html`]: pageHtml(`<h1 id="${U1}">a</h1>`, 'New') }, 'new3'),
    );
    expect(renamedTitle.pages[0]?.title).toBe('New');
    expect(renamedTitle.pages[0] && 'previousTitle' in renamedTitle.pages[0]).toBe(false);

    const removedOnly = compareBlockTypes(
      writeFolder(
        { [`Removed ${OLD_ID}.html`]: pageHtml(`<p id="${U1}">x</p>`, 'Old Only Title') },
        'old4',
      ),
      writeFolder({ [NOTES_FILE]: pageHtml(`<p id="${U1}">y</p>`) }, 'new4'),
    );
    expect(removedOnly.pages.find(({ change }) => change === 'removed')).toEqual({
      change: 'removed',
      title: 'Old Only Title',
      id: OLD_ID,
      previousBlocks: ['paragraph'],
      blocks: [],
    });
  });

  it('matches A-note/B-note vectors invariantly across folder and ZIP creation orders', () => {
    const aName = `A-note ${DUP_ID}.html`;
    const bName = `B-note ${DUP_ID}.html`;
    const aHtml = pageHtml(`<h1 id="${U1}">heading</h1>`, 'From A');
    const bHtml = pageHtml(`<blockquote id="${U2}">quote</blockquote>`, 'From B');
    const abEntries: ZipEntry[] = [
      { name: aName, content: aHtml },
      { name: bName, content: bHtml },
    ];
    const baEntries: ZipEntry[] = [
      { name: bName, content: bHtml },
      { name: aName, content: aHtml },
    ];

    const expectedCase1: BlockTypeComparison = { pages: [], unchanged: 1 };
    const expectedCase2: BlockTypeComparison = {
      pages: [
        {
          change: 'changed',
          title: 'From B',
          id: DUP_ID,
          previousBlocks: ['heading_1'],
          blocks: ['quote'],
        },
      ],
      unchanged: 0,
    };

    const oldPaths = [
      writeFolder({ [aName]: aHtml, [bName]: bHtml }, 'old-ab'),
      writeFolder({ [bName]: bHtml, [aName]: aHtml }, 'old-ba'),
      writeZip(abEntries, 'old-ab.zip'),
      writeZip(baEntries, 'old-ba.zip'),
    ];
    const newAPaths = [
      writeFolder({ [aName]: aHtml }, 'new-a1'),
      writeFolder({ [aName]: aHtml }, 'new-a2'),
      writeZip([{ name: aName, content: aHtml }], 'new-a.zip'),
      writePartZip({ [aName]: aHtml }),
    ];
    const newBPaths = [
      writeFolder({ [bName]: bHtml }, 'new-b1'),
      writeFolder({ [bName]: bHtml }, 'new-b2'),
      writeZip([{ name: bName, content: bHtml }], 'new-b.zip'),
      writePartZip({ [bName]: bHtml }),
    ];
    for (const oldPath of oldPaths) {
      for (const newA of newAPaths) {
        expect(compareBlockTypes(oldPath, newA)).toEqual(expectedCase1);
      }
      for (const newB of newBPaths) {
        const result = compareBlockTypes(oldPath, newB);
        expect(result).toEqual(expectedCase2);
        expect(result.pages[0]?.previousBlocks).not.toEqual(result.pages[0]?.blocks);
        expect(JSON.parse(run('compare-block-types', oldPath, newB, '--json').stdout)).toEqual(
          expectedCase2,
        );
      }
      expect(compareBlockTypes(oldPath, oldPath)).toEqual(oracleCompare(oldPath, oldPath));
    }
  });
});

describe('text report, JSON report, containers, escaping, and privacy', () => {
  it('prints exact mixed text report and 2-space JSON with exit 0 and flag positions', () => {
    const oldDir = writeFolder(exampleFilesOld(), 'old');
    const newDir = writeFolder(exampleFilesNew(), 'new');
    expect(run('compare-block-types', oldDir, newDir)).toEqual({
      exitCode: 0,
      stdout: EXAMPLE_TEXT,
      stderr: '',
    });

    const expectedJson = `${JSON.stringify(EXAMPLE_EXPECTED, null, 2)}\n`;
    for (const args of [
      [oldDir, newDir, '--json'],
      ['--json', oldDir, newDir],
      [oldDir, '--json', newDir],
      ['--json', oldDir, '--json', newDir, '--json'],
    ]) {
      const result = run('compare-block-types', ...args);
      expect(result).toEqual({ exitCode: 0, stdout: expectedJson, stderr: '' });
      const parsed: unknown = JSON.parse(result.stdout);
      expect(parsed).toEqual(compareBlockTypes(oldDir, newDir));
      expect(Object.keys(parsed as object)).toEqual(['pages', 'unchanged']);
      expect(Object.keys((parsed as { pages: object[] }).pages[0] as object)).toEqual([
        'change',
        'title',
        'id',
        'previousBlocks',
        'blocks',
      ]);
    }
  });

  it('renders none for empty sequences and joins three or more block types', () => {
    const oldFiles: Files = {
      [`GoneEmpty ${OLD_ID}.html`]: pageHtml('', 'GoneEmpty'),
      [`ToPara ${NOTES_ID}.html`]: pageHtml('', 'ToPara'),
      [`FromThree ${KEEP_ID}.html`]: pageHtml(
        `<p id="${U1}">a</p><h1 id="${U2}">b</h1><blockquote id="${U3}">c</blockquote>`,
        'FromThree',
      ),
    };
    const newFiles: Files = {
      [`AddedEmpty ${BUDGET_ID}.html`]: pageHtml('', 'AddedEmpty'),
      [`ToPara ${NOTES_ID}.html`]: pageHtml(`<p id="${U1}">a</p>`, 'ToPara'),
      [`FromThree ${KEEP_ID}.html`]: pageHtml('', 'FromThree'),
    };
    const result = run(
      'compare-block-types',
      writeFolder(oldFiles, 'old'),
      writeFolder(newFiles, 'new'),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(
      [
        `Added: AddedEmpty -> https://app.notion.com/p/${BUDGET_ID} (blocks: none)`,
        `Removed: GoneEmpty -> https://app.notion.com/p/${OLD_ID} (was: none)`,
        `Changed: ToPara -> https://app.notion.com/p/${NOTES_ID} (was: none, now: paragraph)`,
        `Changed: FromThree -> https://app.notion.com/p/${KEEP_ID} (was: paragraph, heading_1, quote, now: none)`,
        '',
        'Added:        1',
        'Removed:      1',
        'Changed:      2',
        'Unchanged:    0',
        '',
      ].join('\n'),
    );
  });

  it('gives identical results across all nine folder, zip, and part-zip container pairings', () => {
    const subKeep = `sub/${KEEP_FILE}`;
    const oldFiles: Files = {
      [NOTES_FILE]: pageHtml(`<p id="${U1}">same</p>`, 'Notes'),
      [OLD_FILE]: pageHtml(`<blockquote id="${U2}">gone</blockquote>`, 'Old'),
      [subKeep]: pageHtml(`<p id="${U1}">same</p>`, 'Keep'),
    };
    const newFiles: Files = {
      [subKeep]: pageHtml(`<p id="${U1}">same</p>`, 'Keep'),
      [BUDGET_FILE]: pageHtml(`<p id="${U3}">new</p>`, 'Budget'),
      [NOTES_FILE]: pageHtml(`<h1 id="${U1}">same</h1>`, 'Notes'),
    };
    const oldContainers = [
      writeFolder(oldFiles, 'old-folder'),
      writeZip(entriesOf(oldFiles), 'old.zip'),
      writePartZip(oldFiles),
    ];
    const newContainers = [
      writeFolder(newFiles, 'new-folder'),
      writeZip(entriesOf(newFiles), 'new.zip'),
      writePartZip(newFiles),
    ];
    const reference = compareBlockTypes(oldContainers[0] ?? '', newContainers[0] ?? '');
    expect(reference.pages.length).toBeGreaterThan(0);
    for (const oldContainer of oldContainers) {
      for (const newContainer of newContainers) {
        expect(compareBlockTypes(oldContainer, newContainer)).toEqual(reference);
        expect(
          JSON.parse(run('compare-block-types', oldContainer, newContainer, '--json').stdout),
        ).toEqual(reference);
      }
    }
  });

  it('escapes control characters in text titles and round-trips them in JSON', () => {
    const weirdTitle = 'Bad\u0007\u000a\u001bTitle';
    const oldDir = writeFolder(
      { [NOTES_FILE]: pageHtml(`<p id="${U1}">a</p>`, weirdTitle) },
      'old',
    );
    const newDir = writeFolder(
      { [NOTES_FILE]: pageHtml(`<h1 id="${U1}">a</h1>`, weirdTitle) },
      'new',
    );
    const result = compareBlockTypes(oldDir, newDir);
    expect(result.pages[0]?.title).toBe(weirdTitle);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);

    const textRun = run('compare-block-types', oldDir, newDir);
    expect(textRun.exitCode).toBe(0);
    expect(textRun.stderr).toBe('');
    expect(textRun.stdout).toContain('Bad\\u0007\\u000a\\u001bTitle');
    expect(textRun.stdout).not.toContain('\u0007');
    expect(textRun.stdout).not.toContain('\u001b');
    expect(textRun.stdout).toBe(
      `Changed: Bad\\u0007\\u000a\\u001bTitle -> https://app.notion.com/p/${NOTES_ID} (was: paragraph, now: heading_1)\n\nAdded:        0\nRemoved:      0\nChanged:      1\nUnchanged:    0\n`,
    );

    const jsonRun = run('compare-block-types', oldDir, newDir, '--json');
    expect(jsonRun.exitCode).toBe(0);
    expect(/[\u007f-\u009f]/.test(jsonRun.stdout)).toBe(false);
    expect(JSON.parse(jsonRun.stdout)).toEqual(result);
  });

  it('never prints SECRET from body text, links, non-title attributes, or attachment names', () => {
    const secretHtml = (tag: string, text: string) =>
      `<html><head><title>Private</title></head><body><div class="page-body" data-note="SECRET-attr"><${tag} id="${U1}" class="SECRET-class"><a href="https://example.invalid/SECRET-link">${text}</a></${tag}></div><img src="SECRET-attachment.png"></body></html>`;
    const files: Files = {
      [`Private ${NOTES_ID}.html`]: secretHtml('p', 'SECRET body'),
      'SECRET-attachment.png': 'binary-placeholder',
    };
    const newFiles: Files = {
      [`Private ${NOTES_ID}.html`]: secretHtml('h1', 'SECRET body edited'),
      'SECRET-attachment.png': 'changed bytes',
    };
    const oldDir = writeFolder(files, 'old');
    const newDir = writeFolder(newFiles, 'new');
    for (const args of [
      [oldDir, newDir],
      [oldDir, newDir, '--json'],
    ]) {
      const result = run('compare-block-types', ...args);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('SECRET');
      expect(result.stderr).not.toContain('SECRET');
      expect(result.stdout).toContain('Private');
    }
  });
});

describe('errors, exit codes, and scale budget', () => {
  it('throws NotNoteError with expected codes, instanceof, and messages', () => {
    const valid = writeFolder({ [NOTES_FILE]: pageHtml(`<p id="${U1}">ok</p>`) }, 'valid');
    const missingOld = join(newPath('missing-parent'), 'missing-old');
    const missingNew = join(newPath('missing-parent-2'), 'missing-new');
    const txtFile = newPath('plain.txt');
    writeFileSync(txtFile, 'not an export');
    const markdownDir = writeFolder(
      { [`Notes ${NOTES_ID}.md`]: '# Markdown only' },
      'markdown-only',
    );

    expectNotNoteCode(() => compareBlockTypes(missingOld, valid), 'export_not_found');
    expectNotNoteCode(() => compareBlockTypes(valid, missingNew), 'export_not_found');
    expectNotNoteCode(() => compareBlockTypes('', valid), 'export_not_found');
    expectNotNoteCode(() => compareBlockTypes(txtFile, valid), 'export_not_a_folder');
    expectNotNoteCode(() => compareBlockTypes(valid, txtFile), 'export_not_a_folder');
    const mdError = expectNotNoteCode(() => compareBlockTypes(markdownDir, valid), 'no_html_page');
    expect(mdError.message).toContain('Markdown export');
    expect(mdError.message).toContain('this is a Markdown export, export it from Notion as HTML');

    const oldFirst = caughtError(() => compareBlockTypes(missingOld, missingNew));
    expect(oldFirst.message).toContain(missingOld);
    expect(oldFirst.message).not.toContain(missingNew);
  });

  it('exits 1 with empty stdout and escaped error message on stderr in CLI text and JSON modes', () => {
    const valid = writeFolder({ [NOTES_FILE]: pageHtml(`<p id="${U1}">ok</p>`) }, 'valid');
    const missing = join(newPath('missing-parent'), 'missing-folder');
    const txtFile = newPath('plain.txt');
    writeFileSync(txtFile, 'plain');
    const markdownDir = writeFolder({ [`Notes ${NOTES_ID}.md`]: '# md' }, 'md-dir');

    const cases: [string, () => void][] = [
      [missing, () => compareBlockTypes(missing, valid)],
      [txtFile, () => compareBlockTypes(txtFile, valid)],
      [markdownDir, () => compareBlockTypes(markdownDir, valid)],
    ];
    for (const [bad, action] of cases) {
      const expectedMessage = `${caughtError(action).message}\n`;
      for (const args of [
        [bad, valid],
        [bad, valid, '--json'],
        ['--json', bad, valid],
      ]) {
        expect(run('compare-block-types', ...args)).toEqual({
          exitCode: 1,
          stdout: '',
          stderr: expectedMessage,
        });
      }
      const missingNewMessage = caughtError(() => compareBlockTypes(valid, bad)).message;
      expect(run('compare-block-types', valid, bad, '--json')).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `${missingNewMessage}\n`,
      });
    }
  });

  it('compares two 100-page by 100-UUID-block folders in under 2000 ms with repeat toEqual', () => {
    const oldFiles: Files = {};
    const newFiles: Files = {};
    for (let page = 0; page < 100; page += 1) {
      const id = page.toString(16).padStart(32, '0');
      const render = (swap: boolean) => {
        let blocks = '';
        for (let block = 0; block < 100; block += 1) {
          const tag = swap && block === 0 ? 'h1' : 'p';
          blocks += `<${tag} id="${blockUuid(page, block)}">t ${page}-${block}</${tag}>`;
        }
        return pageHtml(blocks, `Page ${page}`);
      };
      const file = `Page ${id}.html`;
      oldFiles[file] = render(false);
      newFiles[file] = render(page % 10 === 0);
    }
    const oldDir = writeFolder(oldFiles, 'scale-old');
    const newDir = writeFolder(newFiles, 'scale-new');

    const start = performance.now();
    const first = compareBlockTypes(oldDir, newDir);
    const elapsedFirst = performance.now() - start;
    expect(elapsedFirst).toBeLessThan(TIME_LIMIT_MS);
    expect(first.pages.length).toBeGreaterThan(0);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);

    const repeatStart = performance.now();
    const second = compareBlockTypes(oldDir, newDir);
    const elapsedSecond = performance.now() - repeatStart;
    expect(elapsedSecond).toBeLessThan(TIME_LIMIT_MS);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(run('compare-block-types', oldDir, newDir, '--json').exitCode).toBe(0);
  });
});

function oracleCanonical(
  path: string,
): Map<string, { key: string[]; seq: string[]; title: string }> {
  const map = new Map<string, { key: string[]; seq: string[]; title: string }>();
  for (const { file, name, id } of findPages(openHtmlExport(path).counted)) {
    const html = file.readText();
    const seq = findFidelityBlockTypes(html);
    const title = pageTitle(html, name);
    const key = [file.name, JSON.stringify(seq), title];
    const lower = id.toLowerCase();
    const current = map.get(lower);
    if (current === undefined || compareTuple(key, current.key) < 0) {
      map.set(lower, { key, seq, title });
    }
  }
  return map;
}

function compareTuple(a: readonly string[], b: readonly string[]): number {
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index] ?? '';
    const right = b[index] ?? '';
    if (left < right) return -1;
    if (left > right) return 1;
  }
  return 0;
}

function oracleCompare(oldPath: string, newPath: string): BlockTypeComparison {
  const oldMap = oracleCanonical(oldPath);
  const newMap = oracleCanonical(newPath);
  const added: BlockTypePageChange[] = [];
  const removed: BlockTypePageChange[] = [];
  const changed: BlockTypePageChange[] = [];
  let unchanged = 0;
  for (const [id, next] of newMap) {
    const prev = oldMap.get(id);
    if (prev === undefined) {
      added.push({
        change: 'added',
        title: next.title,
        id,
        previousBlocks: [],
        blocks: [...next.seq],
      });
    } else if (
      prev.seq.length === next.seq.length &&
      prev.seq.every((value, index) => value === next.seq[index])
    ) {
      unchanged += 1;
    } else {
      changed.push({
        change: 'changed',
        title: next.title,
        id,
        previousBlocks: [...prev.seq],
        blocks: [...next.seq],
      });
    }
  }
  for (const [id, prev] of oldMap) {
    if (!newMap.has(id)) {
      removed.push({
        change: 'removed',
        title: prev.title,
        id,
        previousBlocks: [...prev.seq],
        blocks: [],
      });
    }
  }
  const byId = (a: BlockTypePageChange, b: BlockTypePageChange) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return {
    pages: [...added.sort(byId), ...removed.sort(byId), ...changed.sort(byId)],
    unchanged,
  };
}
