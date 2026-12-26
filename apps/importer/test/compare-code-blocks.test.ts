import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as compareModule from '../src/compare-code-blocks';
import {
  compareCodeBlocks,
  type CodeBlockPageChange,
  type CodeBlocksComparison,
} from '../src/compare-code-blocks';
import { listCodeBlocks, type CodeBlock } from '../src/code-blocks';
import * as rootModule from '../src/index';
import { buildZip, entriesOf, type Files } from './zip-helpers';

vi.mock('../src/code-blocks', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/code-blocks')>();
  return { ...mod, listCodeBlocks: vi.fn(mod.listCodeBlocks) };
});

const B = (id: string | null, language: string | null, text: string | null): CodeBlock => ({
  id,
  language,
  text,
});
const id = (c: string): string => c.repeat(32);
const pg = (t: string, b: string): string => `<title>${t}</title>${b}`;
const pre = (text: string, cls: string | null = null, preId: string | null = null): string =>
  `<pre${preId ? ` id='${preId}'` : ''} class='code'><code${cls ? ` class='${cls}'` : ''}>${text}</code></pre>`;
const ch = (
  c: CodeBlockPageChange['change'],
  t: string,
  pageId: string,
  p: readonly CodeBlock[],
  b: readonly CodeBlock[],
): CodeBlockPageChange => ({ change: c, title: t, id: pageId, previousBlocks: p, blocks: b });

const b1 = pre('one', 'language-Python', '1');
const b2 = pre('two', 'language-Python', '2');
const ab = 'ab'.repeat(16);
const bOne = B('1', 'python', 'one'),
  bTwo = B('2', 'python', 'two');
const dupNew = { [`B ${ab.toUpperCase()}.html`]: pg('BT', b2), [`A ${ab}.html`]: pg('AT', b1) };
const CASES: readonly (readonly [Files, Files, CodeBlocksComparison])[] = [
  [
    {
      [`Alpha ${id('1')}.html`]: pg('Alpha', pre('p1', 'language-Python', 'b1')),
      [`Beta ${id('2')}.html`]: pg('Beta', pre('only')),
      [`Gamma ${id('3')}.html`]: pg('Gamma Old', '<p>none</p>'),
      [`Delta ${id('4')}.html`]: pg('Delta', pre('same', 'language-Plain Text', 'k')),
      [`Empty ${id('5')}.html`]: pg('Empty', '<p>nothing</p>'),
      'index.html': pre('decoy'),
    },
    {
      [`Renamed ${id('1')}.html`]: pg('Alpha Two', pre('p2', 'language-Python', 'b1')),
      [`Sub/AlsoRenamed ${id('2')}.html`]: pg('Beta New', '<p>none</p>'),
      [`Gamma ${id('3')}.html`]: pg('Gamma', pre('int x;', 'language-C++')),
      [`Sub/Delta ${id('4')}.html`]: pg('Delta Renamed', pre('same', 'language-Plain Text', 'k')),
      [`Empty ${id('5')}.html`]: pg('Empty', '<p>still nothing</p>'),
    },
    {
      pages: [
        ch('added', 'Gamma', id('3'), [], [B(null, 'c++', 'int x;')]),
        ch('removed', 'Beta', id('2'), [B(null, null, 'only')], []),
        ch('changed', 'Alpha Two', id('1'), [B('b1', 'python', 'p1')], [B('b1', 'python', 'p2')]),
      ],
      unchanged: 1,
    },
  ],
  [
    { [`Only ${ab}.html`]: pg('OldTitle', b1) },
    dupNew,
    {
      pages: [ch('changed', 'AT', ab, [bOne], [bOne, bTwo])],
      unchanged: 0,
    },
  ],
];

const [case0] = CASES;
if (case0 === undefined) {
  throw new Error('CASES fixture 0 is missing');
}

const FORMS = ['folder', 'zip', 'partZip'] as const;
type Form = (typeof FORMS)[number];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

beforeEach(() => {
  vi.mocked(listCodeBlocks).mockClear();
});

function newTempPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-code-blocks-'));
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
  return join(parent, name);
}

function writeFolder(files: Files): string {
  const folder = newTempPath('export');
  writeIntoFolder(folder, files);
  return folder;
}

function writeIntoFolder(folder: string, files: Files): void {
  mkdirSync(folder, { recursive: true });
  for (const [name, html] of Object.entries(files)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, html, 'utf8');
  }
}

function writeForm(files: Files, form: Form): string {
  if (form === 'folder') {
    return writeFolder(files);
  }
  const zipPath = newTempPath(form === 'zip' ? 'export.zip' : 'parts.zip');
  const bytes =
    form === 'zip'
      ? buildZip(entriesOf(files))
      : buildZip([
          {
            name: 'Export-1-Part-1.zip',
            content: buildZip(entriesOf(files)),
            stored: true,
          },
        ]);
  writeFileSync(zipPath, bytes);
  return zipPath;
}

function expectSyncNotNoteError(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    if (!(error instanceof Error)) {
      throw new Error('expected an Error instance');
    }
    expect(error).toMatchObject({ name: 'NotNoteError', code });
    expect(error.message.length).toBeGreaterThan(0);
    return;
  }
  throw new Error('expected synchronous NotNoteError, but call returned');
}

for (const [caseIndex, [oldFiles, newFiles, expected]] of CASES.entries()) {
  for (const oldForm of FORMS) {
    for (const newForm of FORMS) {
      it(`matches CASES[${caseIndex}] for old ${oldForm} vs new ${newForm}`, () => {
        const oldPath = writeForm(oldFiles, oldForm);
        const newPath = writeForm(newFiles, newForm);
        expect(compareCodeBlocks(oldPath, newPath)).toEqual(expected);
      });
    }
  }
}

it('exposes only named compareCodeBlocks with arity 2, plain prototypes, key order, and untouched root', () => {
  expect(Object.keys(compareModule)).toEqual(['compareCodeBlocks']);
  expect(compareCodeBlocks.length).toBe(2);
  expect(Object.keys(rootModule)).toEqual(['runCli', 'usage']);

  const result = compareCodeBlocks(writeFolder(case0[0]), writeFolder(case0[1]));
  expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  expect(Object.keys(result)).toEqual(['pages', 'unchanged']);
  for (const entry of result.pages) {
    expect(Object.getPrototypeOf(entry)).toBe(Object.prototype);
    expect(Object.keys(entry)).toEqual(['change', 'title', 'id', 'previousBlocks', 'blocks']);
  }
});

it('returns deep-equal results with no shared mutable arrays or objects across calls', () => {
  const oldFolder = writeFolder(case0[0]);
  const newFolder = writeFolder(case0[1]);
  const first = compareCodeBlocks(oldFolder, newFolder);
  const second = compareCodeBlocks(oldFolder, newFolder);

  expect(first).toEqual(case0[2]);
  expect(second).toEqual(case0[2]);
  expect(first).toEqual(second);
  expect(first).not.toBe(second);
  expect(first.pages).not.toBe(second.pages);

  for (const [i, firstChange] of first.pages.entries()) {
    const secondChange = second.pages[i];
    if (secondChange === undefined) {
      throw new Error('missing change at index');
    }
    expect(firstChange).not.toBe(secondChange);
    expect(firstChange.previousBlocks).not.toBe(secondChange.previousBlocks);
    expect(firstChange.blocks).not.toBe(secondChange.blocks);

    for (const [j, firstBlock] of firstChange.previousBlocks.entries()) {
      if (secondChange.previousBlocks[j] === undefined) {
        throw new Error('missing previous block at index');
      }
      expect(firstBlock).not.toBe(secondChange.previousBlocks[j]);
    }
    for (const [j, firstBlock] of firstChange.blocks.entries()) {
      if (secondChange.blocks[j] === undefined) {
        throw new Error('missing block at index');
      }
      expect(firstBlock).not.toBe(secondChange.blocks[j]);
    }
  }
});

it('returns fresh empty arrays for added previousBlocks and removed blocks', () => {
  const result = compareCodeBlocks(writeFolder(case0[0]), writeFolder(case0[1]));
  for (const entry of result.pages) {
    if (entry.change === 'added' || entry.change === 'removed') {
      const empty = entry.change === 'added' ? entry.previousBlocks : entry.blocks;
      const other = entry.change === 'added' ? entry.blocks : entry.previousBlocks;
      expect(empty).toEqual([]);
      expect(Object.isFrozen(empty)).toBe(false);
      expect(other).not.toBe(empty);
    }
  }
});

it('sorts 3 unsorted items per change group by id and concatenates added, removed, changed', () => {
  const oldFiles: Files = {
    [`A ${id('5')}.html`]: pg('Old5A', pre('old')),
    [`B ${id('6')}.html`]: pg('Old6B', pre('old')),
    [`C ${id('4')}.html`]: pg('Old4C', pre('old')),
    [`X ${id('2')}.html`]: pg('Changed2X', pre('old')),
    [`Y ${id('3')}.html`]: pg('Changed3Y', pre('old')),
    [`Z ${id('1')}.html`]: pg('Changed1Z', pre('old')),
  };
  const newFiles: Files = {
    [`A ${id('8')}.html`]: pg('Add8A', pre('add')),
    [`B ${id('9')}.html`]: pg('Add9B', pre('add')),
    [`C ${id('7')}.html`]: pg('Add7C', pre('add')),
    [`X ${id('2')}.html`]: pg('Ch2X', pre('new')),
    [`Y ${id('3')}.html`]: pg('Ch3Y', pre('new')),
    [`Z ${id('1')}.html`]: pg('Ch1Z', pre('new')),
  };
  const expected: CodeBlocksComparison = {
    pages: [
      ch('added', 'Add7C', id('7'), [], [B(null, null, 'add')]),
      ch('added', 'Add8A', id('8'), [], [B(null, null, 'add')]),
      ch('added', 'Add9B', id('9'), [], [B(null, null, 'add')]),
      ch('removed', 'Old4C', id('4'), [B(null, null, 'old')], []),
      ch('removed', 'Old5A', id('5'), [B(null, null, 'old')], []),
      ch('removed', 'Old6B', id('6'), [B(null, null, 'old')], []),
      ch('changed', 'Ch1Z', id('1'), [B(null, null, 'old')], [B(null, null, 'new')]),
      ch('changed', 'Ch2X', id('2'), [B(null, null, 'old')], [B(null, null, 'new')]),
      ch('changed', 'Ch3Y', id('3'), [B(null, null, 'old')], [B(null, null, 'new')]),
    ],
    unchanged: 0,
  };

  for (const form of FORMS) {
    expect(compareCodeBlocks(writeForm(oldFiles, form), writeForm(newFiles, form))).toEqual(
      expected,
    );
  }
});

const L = 'language-Python';
const EDGES: readonly (readonly [string, string, readonly CodeBlock[], readonly CodeBlock[]])[] = [
  [pre('x', L, 'one'), pre('x', L, 'two'), [B('one', 'python', 'x')], [B('two', 'python', 'x')]],
  [pre('x', L), pre('x', 'language-Go'), [B(null, 'python', 'x')], [B(null, 'go', 'x')]],
  [pre('x', L), pre('y', L), [B(null, 'python', 'x')], [B(null, 'python', 'y')]],
  [pre('x'), pre('x', 'language-Plain Text'), [B(null, null, 'x')], [B(null, 'plain text', 'x')]],
  [
    pre('a', L, '1') + pre('b', L, '2'),
    pre('b', L, '2') + pre('a', L, '1'),
    [B('1', 'python', 'a'), B('2', 'python', 'b')],
    [B('2', 'python', 'b'), B('1', 'python', 'a')],
  ],
];

for (const [index, [a, b, prev, next]] of EDGES.entries()) {
  it(`detects equality edge ${index + 1} as changed`, () => {
    const oldFolder = writeFolder({ [`P ${id('a')}.html`]: pg('P', a) });
    const newFolder = writeFolder({ [`P ${id('a')}.html`]: pg('P', b) });
    expect(compareCodeBlocks(oldFolder, newFolder)).toEqual({
      pages: [ch('changed', 'P', id('a'), prev, next)],
      unchanged: 0,
    });
  });
}

it('returns empty comparison for codeless-only pages in both exports', () => {
  const oldFolder = writeFolder({ [`P ${id('a')}.html`]: pg('P', '<p>old text</p>') });
  const newFolder = writeFolder({ [`P ${id('a')}.html`]: pg('P', '<p>new text</p>') });
  expect(compareCodeBlocks(oldFolder, newFolder)).toEqual({ pages: [], unchanged: 0 });
});

it('calls listCodeBlocks once per path with old path before new path', () => {
  const oldFolder = writeFolder(case0[0]);
  const newFolder = writeFolder(case0[1]);
  vi.mocked(listCodeBlocks).mockClear();

  const result = compareCodeBlocks(oldFolder, newFolder);
  expect(result).toEqual(case0[2]);
  expect(listCodeBlocks).toHaveBeenCalledTimes(2);
  expect(vi.mocked(listCodeBlocks).mock.calls).toEqual([[oldFolder], [newFolder]]);
});

it('throws export_not_found synchronously in both argument orders', () => {
  const input = join(newTempPath('missing-root'), 'does-not-exist');
  const valid = writeFolder(case0[0]);
  expectSyncNotNoteError(() => compareCodeBlocks(input, valid), 'export_not_found');
  expectSyncNotNoteError(() => compareCodeBlocks(valid, input), 'export_not_found');
});

it('throws no_html_page for a Markdown-only folder in both argument orders', () => {
  const input = writeFolder({ [`Note ${id('d')}.md`]: '# Note' });
  const valid = writeFolder(case0[0]);
  expectSyncNotNoteError(() => compareCodeBlocks(input, valid), 'no_html_page');
  expectSyncNotNoteError(() => compareCodeBlocks(valid, input), 'no_html_page');
});

it('throws no_html_page for a Markdown-only ZIP in both argument orders', () => {
  const input = newTempPath('md-only.zip');
  writeFileSync(input, buildZip(entriesOf({ [`Note ${id('d')}.md`]: '# Note' })));
  const valid = writeFolder(case0[0]);
  expectSyncNotNoteError(() => compareCodeBlocks(input, valid), 'no_html_page');
  expectSyncNotNoteError(() => compareCodeBlocks(valid, input), 'no_html_page');
});

it('throws export_damaged for a damaged ZIP in both argument orders', () => {
  const input = newTempPath('damaged.zip');
  writeFileSync(input, Buffer.from('PK\u0003\u0004bad'));
  const valid = writeFolder(case0[0]);
  expectSyncNotNoteError(() => compareCodeBlocks(input, valid), 'export_damaged');
  expectSyncNotNoteError(() => compareCodeBlocks(valid, input), 'export_damaged');
});
