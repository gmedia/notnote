import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli, usage } from '../src/cli';
import {
  compareEquations,
  type EquationComparison,
  type EquationPageChange,
} from '../src/compare-equations';
import { findPages, openHtmlExport } from '../src/inspect';
import * as inspectModule from '../src/inspect';
import * as root from '../src/index';
import { findContent, findEquations, type Equation } from '../src/links';
import { pageTitle } from '../src/pages';
import type { ExportFile } from '../src/zip';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const NOTES_ID = '1'.repeat(32);
const OLD_ID = '2'.repeat(32);
const BUDGET_ID = '3'.repeat(32);
const KEEP_ID = '4'.repeat(32);
const PLAN_ID = '5'.repeat(32);
const MATH_ID = '6'.repeat(32);
const DUP_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CASE_ID = 'abcdef1234567890abcdef1234567890';
const PART = 'Export-1-Part-1.zip';
const NOTES_FILE = `Notes ${NOTES_ID}.html`;

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-equations-'));
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
  return join(parent, name);
}

function pageHtml(equationsHtml: string, title = 'Notes'): string {
  return `<html><head><title>${title}</title></head><body><div class="page-body">${equationsHtml}</div></body></html>`;
}

function bareHtml(equationsHtml: string): string {
  return `<html><body><div class="page-body">${equationsHtml}</div></body></html>`;
}

function blockEq(latex: string): string {
  return `<figure class="equation"><annotation>${latex}</annotation></figure>`;
}

function inlineEq(latex: string): string {
  return `<span class="notion-text-equation-token"><annotation>${latex}</annotation></span>`;
}

function b(latex: string): Equation {
  return { kind: 'block', latex };
}

function i(latex: string): Equation {
  return { kind: 'inline', latex };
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

function refEscape(text: string): string {
  return [...text]
    .map((ch) => (/\p{Cc}/u.test(ch) ? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}` : ch))
    .join('');
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length === 0) {
    return [[]];
  }
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

function exportFile(name: string, html: string): ExportFile {
  return {
    name,
    readText: () => html,
    readSize: () => Buffer.byteLength(html),
    readPieces: () => [Buffer.from(html)],
  };
}

function exampleFilesOld(): Files {
  return {
    [`Math ${MATH_ID}.html`]: pageHtml(inlineEq('t') + inlineEq('t') + blockEq('m'), 'Math'),
    [`Keep ${KEEP_ID}.html`]: pageHtml(inlineEq('z'), 'Keep'),
    [NOTES_FILE]: pageHtml(blockEq('y = x + 1') + inlineEq('a + b'), 'Notes'),
    [`Plan ${PLAN_ID}.html`]: pageHtml(blockEq('a') + inlineEq('b'), 'Plan'),
    [`Old ${OLD_ID}.html`]: pageHtml(blockEq('E = mc^2'), 'Old'),
  };
}

function exampleFilesNew(): Files {
  return {
    [`Math ${MATH_ID}.html`]: pageHtml(inlineEq('t') + blockEq('n'), 'Math'),
    [`Plan ${PLAN_ID}.html`]: pageHtml(inlineEq('b') + blockEq('a'), 'Plan'),
    [`Home/Keep ${KEEP_ID}.html`]: pageHtml(inlineEq('z'), 'Keep renamed'),
    [NOTES_FILE]: pageHtml(inlineEq('y = x + 1') + inlineEq('a + b'), 'Notes'),
    [`Budget ${BUDGET_ID}.html`]: pageHtml(blockEq('b^2 - 4ac') + inlineEq('x^2'), 'Budget'),
  };
}

const EXAMPLE_EXPECTED: EquationComparison = {
  pages: [
    {
      change: 'added',
      title: 'Budget',
      id: BUDGET_ID,
      added: [b('b^2 - 4ac'), i('x^2')],
      removed: [],
      reordered: false,
    },
    {
      change: 'removed',
      title: 'Old',
      id: OLD_ID,
      added: [],
      removed: [b('E = mc^2')],
      reordered: false,
    },
    {
      change: 'changed',
      title: 'Notes',
      id: NOTES_ID,
      added: [i('y = x + 1')],
      removed: [b('y = x + 1')],
      reordered: false,
    },
    {
      change: 'changed',
      title: 'Plan',
      id: PLAN_ID,
      added: [],
      removed: [],
      reordered: true,
    },
    {
      change: 'changed',
      title: 'Math',
      id: MATH_ID,
      added: [b('n')],
      removed: [i('t'), b('m')],
      reordered: false,
    },
  ],
  unchanged: 1,
};

const EXAMPLE_TEXT =
  [
    `Added: Budget -> https://app.notion.com/p/${BUDGET_ID}`,
    '  Block equation added: b^2 - 4ac',
    '  Inline equation added: x^2',
    `Removed: Old -> https://app.notion.com/p/${OLD_ID}`,
    '  Block equation removed: E = mc^2',
    `Changed: Notes -> https://app.notion.com/p/${NOTES_ID}`,
    '  Inline equation added: y = x + 1',
    '  Block equation removed: y = x + 1',
    `Changed: Plan -> https://app.notion.com/p/${PLAN_ID}`,
    '  Equations reordered',
    `Changed: Math -> https://app.notion.com/p/${MATH_ID}`,
    '  Block equation added: n',
    '  Inline equation removed: t',
    '  Block equation removed: m',
    '',
    'Added:        1',
    'Removed:      1',
    'Changed:      3',
    'Unchanged:    1',
  ].join('\n') + '\n';

describe('compareEquations module contract', () => {
  it('exports compareEquations with arity 2 and readonly result shapes with exact keys', () => {
    expect(typeof compareEquations).toBe('function');
    expect(compareEquations.length).toBe(2);
    expect(Object.keys(root)).toEqual(['runCli', 'usage']);
    expect(root).not.toHaveProperty('compareEquations');

    const oldDir = writeFolder(exampleFilesOld(), 'contract-old');
    const newDir = writeFolder(exampleFilesNew(), 'contract-new');
    const result: EquationComparison = compareEquations(oldDir, newDir);
    const first: EquationPageChange | undefined = result.pages[0];
    expect(first).toBeDefined();
    expect(Object.keys(result)).toEqual(['pages', 'unchanged']);
    for (const entry of result.pages) {
      expect(Object.keys(entry)).toEqual([
        'change',
        'title',
        'id',
        'added',
        'removed',
        'reordered',
      ]);
      expect('previousTitle' in entry).toBe(false);
      for (const item of [...entry.added, ...entry.removed]) {
        expect(Object.keys(item)).toEqual(['kind', 'latex']);
      }
    }
    expect(result.pages.map(({ change }) => change)).toEqual([
      'added',
      'removed',
      'changed',
      'changed',
      'changed',
    ]);
    expect(result).toEqual(EXAMPLE_EXPECTED);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(Number.isInteger(result.unchanged)).toBe(true);
  });

  it('returns fresh objects and arrays on repeated calls', () => {
    const oldDir = writeFolder(exampleFilesOld(), 'fresh-old');
    const newDir = writeFolder(exampleFilesNew(), 'fresh-new');
    const first = compareEquations(oldDir, newDir);
    const second = compareEquations(oldDir, newDir);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(second.pages).not.toBe(first.pages);
    for (let index = 0; index < first.pages.length; index += 1) {
      expect(second.pages[index]).not.toBe(first.pages[index]);
      expect(second.pages[index]?.added).not.toBe(first.pages[index]?.added);
      expect(second.pages[index]?.removed).not.toBe(first.pages[index]?.removed);
    }
    expect(compareEquations(oldDir, oldDir)).toEqual({ pages: [], unchanged: 5 });
  });
});

describe('worked example across containers and CLI modes', () => {
  const kinds = ['folder', 'zip', 'partZip'] as const;
  const matrix = kinds.flatMap((oldKind) =>
    kinds.map((newKind) => ({ label: `${oldKind}/${newKind}`, oldKind, newKind })),
  );

  function writeContainer(kind: (typeof kinds)[number], files: Files, label: string): string {
    if (kind === 'folder') return writeFolder(files, label);
    if (kind === 'zip') return writeZip(entriesOf(files), `${label}.zip`);
    return writePartZip(files);
  }

  it.each(matrix)('matches exact text and JSON for $label', ({ oldKind, newKind }) => {
    const oldPath = writeContainer(oldKind, exampleFilesOld(), `old-${oldKind}`);
    const newPath = writeContainer(newKind, exampleFilesNew(), `new-${newKind}`);
    expect(compareEquations(oldPath, newPath)).toEqual(EXAMPLE_EXPECTED);
    expect(compareEquations(oldPath, newPath)).toEqual(EXAMPLE_EXPECTED);
    expect(run('compare-equations', oldPath, newPath)).toEqual({
      exitCode: 0,
      stdout: EXAMPLE_TEXT,
      stderr: '',
    });
    expect(run('compare-equations', oldPath, newPath, '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify(EXAMPLE_EXPECTED, null, 2)}\n`,
      stderr: '',
    });
  });

  it('accepts --json in every position and repeated occurrences with exact key order', () => {
    const oldDir = writeFolder(exampleFilesOld(), 'flags-old');
    const newDir = writeFolder(exampleFilesNew(), 'flags-new');
    const expectedJson = `${JSON.stringify(EXAMPLE_EXPECTED, null, 2)}\n`;
    for (const args of [
      [oldDir, newDir, '--json'],
      ['--json', oldDir, newDir],
      [oldDir, '--json', newDir],
      ['--json', oldDir, '--json', newDir, '--json'],
    ]) {
      const result = run('compare-equations', ...args);
      expect(result).toEqual({ exitCode: 0, stdout: expectedJson, stderr: '' });
      const parsed = JSON.parse(result.stdout);
      expect(Object.keys(parsed)).toEqual(['pages', 'unchanged']);
      for (const entry of parsed.pages) {
        expect(Object.keys(entry)).toEqual([
          'change',
          'title',
          'id',
          'added',
          'removed',
          'reordered',
        ]);
        for (const item of [...entry.added, ...entry.removed]) {
          expect(Object.keys(item)).toEqual(['kind', 'latex']);
        }
      }
    }
  });

  it('orders buckets by ascending lowercase id code units with unique ids', () => {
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
    const allIds = [...addedIds, ...removedIds, ...changedIds, ...unchangedIds];
    const oldFiles: Record<string, string> = {};
    const newFiles: Record<string, string> = {};
    for (let index = 0; index < allIds.length; index += 1) {
      const id = allIds[index] ?? '';
      const file = `Page ${index} ${id}.html`;
      if (unchangedIds.includes(id)) {
        oldFiles[file] = pageHtml(blockEq('keep'), `Keep ${index}`);
        newFiles[file] = pageHtml(blockEq('keep'), `Keep renamed ${index}`);
      } else if (changedIds.includes(id)) {
        oldFiles[file] = pageHtml(blockEq('before'), `Old ${index}`);
        newFiles[file] = pageHtml(blockEq('after'), `New ${index}`);
      } else if (removedIds.includes(id)) {
        oldFiles[file] = pageHtml(blockEq('gone'), `Gone ${index}`);
      } else {
        newFiles[file] =
          index % 2 === 0
            ? pageHtml('', `Empty ${index}`)
            : pageHtml(blockEq('new'), `New ${index}`);
      }
    }
    const result = compareEquations(
      writeFolder(oldFiles, 'order-old'),
      writeFolder(newFiles, 'order-new'),
    );
    expect(result.pages.map(({ id }) => id)).toEqual([
      ...addedIds.slice().sort(),
      ...removedIds.slice().sort(),
      ...changedIds.slice().sort(),
    ]);
    expect(new Set(result.pages.map(({ id }) => id)).size).toBe(result.pages.length);
    for (const entry of result.pages) expect(entry.id).toMatch(/^[0-9a-f]{32}$/);
    expect(result.unchanged).toBe(2);
  });
});

describe('equation diff semantics', () => {
  function diffPair(oldHtml: string, newHtml: string): EquationComparison {
    return compareEquations(
      writeFolder({ [NOTES_FILE]: oldHtml }, 'old'),
      writeFolder({ [NOTES_FILE]: newHtml }, 'new'),
    );
  }

  it('detects block-to-inline and inline-to-block kind-only changes missed by findContent', () => {
    const oldBlock = pageHtml(blockEq('x'));
    const newInline = pageHtml(inlineEq('x'));
    expect(findContent(oldBlock)).toEqual(findContent(newInline));
    expect(findEquations(oldBlock)).toEqual([b('x')]);
    expect(findEquations(newInline)).toEqual([i('x')]);
    expect(diffPair(oldBlock, newInline)).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'Notes',
          id: NOTES_ID,
          added: [i('x')],
          removed: [b('x')],
          reordered: false,
        },
      ],
      unchanged: 0,
    });
    expect(diffPair(newInline, oldBlock)).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'Notes',
          id: NOTES_ID,
          added: [b('x')],
          removed: [i('x')],
          reordered: false,
        },
      ],
      unchanged: 0,
    });
  });

  it.each([
    ['x', ' x'],
    ['x', 'x '],
    ['x', '\nx\n'],
    ['\tx', 'x'],
    ['a  b', 'a b'],
    ['X^2', 'x^2'],
  ])('preserves verbatim whitespace and case for %j -> %j', (oldLatex, newLatex) => {
    expect(diffPair(pageHtml(blockEq(oldLatex)), pageHtml(blockEq(newLatex)))).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'Notes',
          id: NOTES_ID,
          added: [b(newLatex)],
          removed: [b(oldLatex)],
          reordered: false,
        },
      ],
      unchanged: 0,
    });
  });

  it('keeps leading and trailing annotation whitespace verbatim', () => {
    const html = pageHtml('<figure class="equation"><annotation>  x\n\ty  </annotation></figure>');
    expect(findEquations(html)).toEqual([b('  x\n\ty  ')]);
    const result = diffPair(pageHtml(blockEq('other')), html);
    expect(result.pages[0]?.added).toEqual([b('  x\n\ty  ')]);
  });

  it('decodes entities once and follows numeric and nbsp entity rules', () => {
    const result = diffPair(
      pageHtml(blockEq('x')),
      pageHtml(
        '<figure class="equation"><annotation>&amp;lt; &amp;amp; &nbsp;&#9;</annotation></figure>',
      ),
    );
    expect(result.pages[0]?.added).toEqual([b('&lt; &amp; \u00a0\t')]);
    expect(
      diffPair(pageHtml(blockEq('a')), pageHtml(blockEq('x &lt; y &amp; z'))).pages[0]?.added,
    ).toEqual([b('x < y & z')]);
    expect(
      diffPair(pageHtml(blockEq('a')), pageHtml(blockEq('&#x41;&#65;'))).pages[0]?.added,
    ).toEqual([b('AA')]);
    expect(diffPair(pageHtml(blockEq('a')), pageHtml(blockEq('&#0;'))).pages[0]?.added).toEqual([
      b('\ufffd'),
    ]);
  });

  it('computes multiset excess with duplicates in document order rather than sorted order', () => {
    const excessRemoved = diffPair(
      pageHtml(blockEq('a') + blockEq('b') + blockEq('a')),
      pageHtml(blockEq('a')),
    );
    expect(excessRemoved.pages[0]).toEqual({
      change: 'changed',
      title: 'Notes',
      id: NOTES_ID,
      added: [],
      removed: [b('b'), b('a')],
      reordered: false,
    });
    const partialDup = diffPair(
      pageHtml(blockEq('y')),
      pageHtml(blockEq('y') + blockEq('z') + blockEq('y')),
    );
    expect(partialDup.pages[0]?.added).toEqual([b('z'), b('y')]);
    expect(partialDup.pages[0]?.removed).toEqual([]);
    const allNewDup = diffPair(
      pageHtml(blockEq('x')),
      pageHtml(blockEq('y') + blockEq('z') + blockEq('y')),
    );
    expect(allNewDup.pages[0]?.added).toEqual([b('y'), b('z'), b('y')]);
  });

  it.each([
    {
      name: 'pure reorder of distinct equations',
      oldEq: [b('a'), i('b'), b('c')],
      newEq: [i('b'), b('c'), b('a')],
      added: [],
      removed: [],
      reordered: true,
    },
    {
      name: 'reorder of identical duplicates',
      oldEq: [b('a'), b('a'), b('b')],
      newEq: [b('a'), b('b'), b('a')],
      added: [],
      removed: [],
      reordered: true,
    },
    {
      name: 'swap plus one addition',
      oldEq: [b('a'), b('b')],
      newEq: [b('b'), b('a'), b('c')],
      added: [b('c')],
      removed: [],
      reordered: false,
    },
    {
      name: 'swap plus one removal',
      oldEq: [b('a'), b('b'), b('c')],
      newEq: [b('b'), b('a')],
      added: [],
      removed: [b('c')],
      reordered: false,
    },
  ])(
    'computes reordered iff excess is empty: $name',
    ({ oldEq, newEq, added, removed, reordered }) => {
      const toHtml = (list: Equation[]) =>
        list
          .map((item) => (item.kind === 'block' ? blockEq(item.latex) : inlineEq(item.latex)))
          .join('');
      const result = diffPair(pageHtml(toHtml(oldEq)), pageHtml(toHtml(newEq)));
      expect(result.pages[0]).toEqual({
        change: 'changed',
        title: 'Notes',
        id: NOTES_ID,
        added,
        removed,
        reordered,
      });
      const text = run(
        'compare-equations',
        writeFolder({ [NOTES_FILE]: pageHtml(toHtml(oldEq)) }, 'reorder-text-old'),
        writeFolder({ [NOTES_FILE]: pageHtml(toHtml(newEq)) }, 'reorder-text-new'),
      );
      expect(text.exitCode).toBe(0);
      if (reordered) {
        expect(text.stdout).toContain(`  Equations reordered\n`);
        expect(text.stdout).toContain('\n\nAdded:        0\n');
      } else {
        expect(text.stdout).not.toContain('Equations reordered');
      }
    },
  );

  it('omits unchanged equations and unchanged pages from details and text', () => {
    const oldDir = writeFolder(
      {
        [NOTES_FILE]: pageHtml(blockEq('alpha-keep') + blockEq('old-beta'), 'Notes'),
        [`Keep ${KEEP_ID}.html`]: pageHtml(blockEq('untouched-keep'), 'Keep'),
      },
      'omit-old',
    );
    const newDir = writeFolder(
      {
        [NOTES_FILE]: pageHtml(blockEq('alpha-keep') + blockEq('new-gamma'), 'Notes'),
        [`Keep ${KEEP_ID}.html`]: pageHtml(blockEq('untouched-keep'), 'Keep'),
      },
      'omit-new',
    );
    const result = compareEquations(oldDir, newDir);
    expect(result).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'Notes',
          id: NOTES_ID,
          added: [b('new-gamma')],
          removed: [b('old-beta')],
          reordered: false,
        },
      ],
      unchanged: 1,
    });
    const text = run('compare-equations', oldDir, newDir);
    expect(text.stdout).toContain('  Block equation added: new-gamma\n');
    expect(text.stdout).toContain('  Block equation removed: old-beta\n');
    expect(text.stdout).not.toContain('alpha-keep');
    expect(text.stdout).not.toContain('untouched-keep');
    expect(text.stdout).not.toContain(KEEP_ID);
  });

  it('classifies N-to-0 and 0-to-M as changed and keeps zero-equation added/removed pages', () => {
    const three = blockEq('one') + inlineEq('two') + blockEq('one');
    const nToZero = diffPair(pageHtml(three, 'Full'), pageHtml('', 'Empty now'));
    expect(nToZero).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'Empty now',
          id: NOTES_ID,
          added: [],
          removed: [b('one'), i('two'), b('one')],
          reordered: false,
        },
      ],
      unchanged: 0,
    });
    const zeroToM = diffPair(pageHtml('', 'Empty'), pageHtml(three, 'Full now'));
    expect(zeroToM.pages[0]).toEqual({
      change: 'changed',
      title: 'Full now',
      id: NOTES_ID,
      added: [b('one'), i('two'), b('one')],
      removed: [],
      reordered: false,
    });

    const result = compareEquations(
      writeFolder(
        {
          [`OnlyOld ${OLD_ID}.html`]: pageHtml('', 'OnlyOld'),
          [`Both ${NOTES_ID}.html`]: pageHtml('', 'Both'),
          [`Shared ${KEEP_ID}.html`]: pageHtml(blockEq('k'), 'Shared'),
        },
        'zero-old',
      ),
      writeFolder(
        {
          [`OnlyNew ${BUDGET_ID}.html`]: pageHtml('', 'OnlyNew'),
          [`Both ${NOTES_ID}.html`]: pageHtml('', 'Both renamed'),
          [`Shared ${KEEP_ID}.html`]: pageHtml(blockEq('k'), 'Shared'),
        },
        'zero-new',
      ),
    );
    expect(result).toEqual({
      pages: [
        {
          change: 'added',
          title: 'OnlyNew',
          id: BUDGET_ID,
          added: [],
          removed: [],
          reordered: false,
        },
        {
          change: 'removed',
          title: 'OnlyOld',
          id: OLD_ID,
          added: [],
          removed: [],
          reordered: false,
        },
      ],
      unchanged: 2,
    });
  });

  it('satisfies distinct-ID union accounting and keeps title-only edits unchanged', () => {
    const oldIds = [NOTES_ID, OLD_ID, KEEP_ID, PLAN_ID, MATH_ID];
    const newIds = [BUDGET_ID, NOTES_ID, KEEP_ID, PLAN_ID, MATH_ID];
    const result = compareEquations(
      writeFolder(
        {
          [`N ${NOTES_ID}.html`]: pageHtml(blockEq('a') + blockEq('b'), 'N'),
          [`O ${OLD_ID}.html`]: pageHtml('', 'O'),
          [`K ${KEEP_ID}.html`]: pageHtml('', 'K'),
          [`P ${PLAN_ID}.html`]: pageHtml(blockEq('p'), 'P'),
          [`M ${MATH_ID}.html`]: pageHtml(blockEq('m'), 'Old M'),
        },
        'acct-old',
      ),
      writeFolder(
        {
          [`B ${BUDGET_ID}.html`]: pageHtml('', 'B'),
          [`N ${NOTES_ID}.html`]: pageHtml('', 'N renamed'),
          [`K ${KEEP_ID}.html`]: pageHtml('', 'K'),
          [`P ${PLAN_ID}.html`]: pageHtml(blockEq('p'), 'P'),
          [`M ${MATH_ID}.html`]: pageHtml(blockEq('m'), 'New M'),
        },
        'acct-new',
      ),
    );
    const addedCount = result.pages.filter((entry) => entry.change === 'added').length;
    const removedCount = result.pages.filter((entry) => entry.change === 'removed').length;
    const changedCount = result.pages.filter((entry) => entry.change === 'changed').length;
    expect(addedCount + removedCount + changedCount + result.unchanged).toBe(
      new Set([...oldIds, ...newIds]).size,
    );
    expect(result.unchanged).toBe(3);

    const sameEqTitleOnly = compareEquations(
      writeFolder({ [`Old Name ${NOTES_ID}.html`]: pageHtml(blockEq('x'), 'Old Name') }, 't-old'),
      writeFolder({ [`New Name ${NOTES_ID}.html`]: pageHtml(blockEq('x'), 'New Name') }, 't-new'),
    );
    expect(sameEqTitleOnly).toEqual({ pages: [], unchanged: 1 });
    const summaryOnly = run(
      'compare-equations',
      writeFolder({ [`Old Name ${NOTES_ID}.html`]: pageHtml(blockEq('x'), 'Old Name') }, 'ts-old'),
      writeFolder({ [`New Name ${NOTES_ID}.html`]: pageHtml(blockEq('x'), 'New Name') }, 'ts-new'),
    );
    expect(summaryOnly).toEqual({
      exitCode: 0,
      stdout: 'Added:        0\nRemoved:      0\nChanged:      0\nUnchanged:    1\n',
      stderr: '',
    });
  });
});

describe('matching, canonical duplicates, titles, and file inclusion', () => {
  it('matches lowercased 32-hex IDs across renames, folder moves, hex case, and .HTML extension', () => {
    const upper = CASE_ID.toUpperCase();
    const oldDir = writeFolder({ [`Draft ${upper}.html`]: pageHtml(blockEq('x')) }, 'case-old');
    const movedSame = writeFolder(
      { [`sub/folder/Final ${CASE_ID}.HTML`]: pageHtml(blockEq('x')) },
      'case-new-same',
    );
    expect(compareEquations(oldDir, movedSame)).toEqual({ pages: [], unchanged: 1 });

    const movedChanged = writeFolder(
      { [`sub/folder/Final ${CASE_ID}.HTML`]: pageHtml(inlineEq('x'), 'Final title') },
      'case-new-changed',
    );
    const changed = compareEquations(oldDir, movedChanged);
    expect(changed).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'Final title',
          id: CASE_ID,
          added: [i('x')],
          removed: [b('x')],
          reordered: false,
        },
      ],
      unchanged: 0,
    });
    expect(changed.pages[0]?.id).toMatch(/^[0-9a-f]{32}$/);
  });

  it('selects canonical duplicate by code-unit minimum of [file.name, JSON.stringify(equations), title]', () => {
    const bName = `B-note ${DUP_ID}.html`;
    const aName = `a-dir/A-note ${DUP_ID}.html`;
    const bHtml = pageHtml(blockEq('b'), 'From B');
    const aHtml = pageHtml(blockEq('q'), 'From A-dir');
    expect('B-note' < 'a-dir').toBe(true);
    const oldDir = writeFolder({ [bName]: bHtml, [aName]: aHtml }, 'dup-old');
    expect(compareEquations(oldDir, writeFolder({ [bName]: bHtml }, 'only-b'))).toEqual({
      pages: [],
      unchanged: 1,
    });
    expect(compareEquations(oldDir, writeFolder({ [aName]: aHtml }, 'only-a'))).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'From A-dir',
          id: DUP_ID,
          added: [b('q')],
          removed: [b('b')],
          reordered: false,
        },
      ],
      unchanged: 0,
    });

    const altOld = writeFolder(
      {
        [`A ${DUP_ID}.html`]: pageHtml(blockEq('canon'), 'Canon'),
        [`B ${DUP_ID}.html`]: pageHtml(blockEq('other'), 'Other'),
        [`C ${DUP_ID}.html`]: pageHtml(blockEq('third'), 'Third'),
      },
      'noncanon-old',
    );
    const noncanonEdited = writeFolder(
      {
        [`A ${DUP_ID}.html`]: pageHtml(blockEq('canon'), 'Canon'),
        [`B ${DUP_ID}.html`]: pageHtml(blockEq('changed-b'), 'Changed B'),
        [`C ${DUP_ID}.html`]: pageHtml(blockEq('changed-c'), 'Changed C'),
      },
      'noncanon-new',
    );
    expect(compareEquations(altOld, noncanonEdited)).toEqual({ pages: [], unchanged: 1 });
    const canonEdited = writeFolder(
      { [`A ${DUP_ID}.html`]: pageHtml(blockEq('canon-2'), 'Canon 2') },
      'canon-edited',
    );
    expect(compareEquations(altOld, canonEdited).pages[0]).toEqual({
      change: 'changed',
      title: 'Canon 2',
      id: DUP_ID,
      added: [b('canon-2')],
      removed: [b('canon')],
      reordered: false,
    });
  });

  it('breaks exact file.name ties by JSON.stringify(equations) then title by code units', () => {
    const sharedName = `Shared ${DUP_ID}.html`;
    const byEquationsWinsDespiteLaterTitle = pageHtml(blockEq('a'), 'Zulu title');
    const byTitleWinsAmongEqualEquations = pageHtml(blockEq('a'), 'Alpha title');
    const sameTupleDifferentMarkup = pageHtml(
      blockEq('a') + '<p>non-equation tail</p>',
      'Alpha title',
    );
    const equationsOnlyWinnerBeatsHigherTitle = pageHtml(blockEq('z'), 'Aardvark title');
    const pool = [
      equationsOnlyWinnerBeatsHigherTitle,
      byEquationsWinsDespiteLaterTitle,
      byTitleWinsAmongEqualEquations,
      sameTupleDifferentMarkup,
    ];
    const expectedKeys = pool.map((html) => [
      sharedName,
      JSON.stringify(findEquations(html)),
      pageTitle(html, sharedName),
    ]);
    expect(expectedKeys[0]?.[0]).toBe(expectedKeys[1]?.[0]);
    expect(expectedKeys[1]?.[0]).toBe(expectedKeys[2]?.[0]);
    expect(expectedKeys[1]?.[1]).not.toBe(expectedKeys[0]?.[1]);
    expect(expectedKeys[0]?.[2]).toBe('Aardvark title');
    expect('Zulu title' > 'Aardvark title').toBe(true);
    expect('Alpha title' < 'Zulu title').toBe(true);
    expect(expectedKeys[2]).toEqual(expectedKeys[3]);

    const allOrders = permutations(pool);
    expect(allOrders).toHaveLength(24);
    const spy = vi.spyOn(inspectModule, 'openHtmlExport');
    try {
      const baselineFiles = [
        exportFile(`Baseline ${DUP_ID}.html`, pageHtml(blockEq('baseline'), 'Baseline')),
      ];
      const expected: EquationComparison = {
        pages: [
          {
            change: 'changed',
            title: 'Alpha title',
            id: DUP_ID,
            added: [b('a')],
            removed: [b('baseline')],
            reordered: false,
          },
        ],
        unchanged: 0,
      };
      for (const order of allOrders) {
        const collidingFiles = order.map((html) => exportFile(sharedName, html));
        spy.mockImplementation((path: string) => {
          const files = path === 'colliding-new' ? collidingFiles : baselineFiles;
          return { files, exported: files, counted: files };
        });
        expect(compareEquations('baseline-old', 'colliding-new')).toEqual(expected);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps A-note/B-note canonical choice invariant across creation order and containers', () => {
    const aName = `A-note ${DUP_ID}.html`;
    const bName = `B-note ${DUP_ID}.html`;
    const aHtml = pageHtml(blockEq('one'), 'From A');
    const bHtml = pageHtml(blockEq('two'), 'From B');
    const abEntries: ZipEntry[] = [
      { name: aName, content: aHtml },
      { name: bName, content: bHtml },
    ];
    const baEntries: ZipEntry[] = [
      { name: bName, content: bHtml },
      { name: aName, content: aHtml },
    ];
    const expectedCase1: EquationComparison = { pages: [], unchanged: 1 };
    const expectedCase2: EquationComparison = {
      pages: [
        {
          change: 'changed',
          title: 'From B',
          id: DUP_ID,
          added: [b('two')],
          removed: [b('one')],
          reordered: false,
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
        expect(compareEquations(oldPath, newA)).toEqual(expectedCase1);
      }
      for (const newB of newBPaths) {
        expect(compareEquations(oldPath, newB)).toEqual(expectedCase2);
        expect(JSON.parse(run('compare-equations', oldPath, newB, '--json').stdout)).toEqual(
          expectedCase2,
        );
      }
      expect(compareEquations(oldPath, oldPath)).toEqual({ pages: [], unchanged: 1 });
    }
  });

  it('matches an independent oracle on a mixed duplicate fixture', () => {
    const oldFiles: Files = {
      [`B ${DUP_ID}.html`]: pageHtml(blockEq('b'), 'B'),
      [`A ${DUP_ID}.html`]: pageHtml(blockEq('a'), 'A'),
      [`Keep ${KEEP_ID}.html`]: pageHtml(blockEq('keep'), 'Keep'),
      [`Gone ${OLD_ID}.html`]: pageHtml(inlineEq('gone') + blockEq('gone2'), 'Gone'),
      [`Empty ${PLAN_ID}.html`]: pageHtml('', 'Empty'),
    };
    const newFiles: Files = {
      [`A ${DUP_ID}.html`]: pageHtml(blockEq('a2'), 'A2'),
      [`Keep ${KEEP_ID}.html`]: pageHtml(blockEq('keep'), 'Keep renamed'),
      [`New ${BUDGET_ID}.html`]: pageHtml(inlineEq('new'), 'New'),
      [`Empty ${PLAN_ID}.html`]: pageHtml(blockEq('now'), 'Empty to full'),
    };
    const oldDir = writeFolder(oldFiles, 'oracle-old');
    const newDir = writeFolder(newFiles, 'oracle-new');
    expect(compareEquations(oldDir, newDir)).toEqual(oracleCompare(oldDir, newDir));
    expect(compareEquations(oldDir, newDir)).toEqual(
      oracleCompare(writeFolder(oldFiles, 'oracle-old2'), writeFolder(newFiles, 'oracle-new2')),
    );
  });

  it('handles verbatim and blank titles, entity decoding, stem fallback, and side-specific titles', () => {
    const spaced = compareEquations(
      writeFolder({ [NOTES_FILE]: pageHtml(blockEq('a'), 'Old') }, 'title-old'),
      writeFolder({ [NOTES_FILE]: pageHtml(blockEq('b'), '  My Title  ') }, 'title-new'),
    );
    expect(spaced.pages[0]?.title).toBe('  My Title  ');

    const entityTitle = compareEquations(
      writeFolder({ [NOTES_FILE]: pageHtml(blockEq('a')) }, 'ent-old'),
      writeFolder({ [NOTES_FILE]: pageHtml(blockEq('b'), '&amp;amp;') }, 'ent-new'),
    );
    expect(entityTitle.pages[0]?.title).toBe('&amp;');

    const fallback = compareEquations(
      writeFolder(
        {
          [`My Draft ${OLD_ID}.html`]: bareHtml(blockEq('gone')),
          [`Blank ${NOTES_ID}.html`]: pageHtml(blockEq('x'), '   '),
        },
        'fb-old',
      ),
      writeFolder(
        {
          [`My Draft ${BUDGET_ID}.html`]: bareHtml(blockEq('new')),
          [`Blank ${NOTES_ID}.html`]: pageHtml(blockEq('y'), '   '),
        },
        'fb-new',
      ),
    );
    const fallbackById = new Map(fallback.pages.map((entry) => [entry.id, entry]));
    expect(fallbackById.get(OLD_ID)).toMatchObject({ change: 'removed', title: 'My Draft' });
    expect(fallbackById.get(BUDGET_ID)).toMatchObject({ change: 'added', title: 'My Draft' });
    expect(fallbackById.get(NOTES_ID)).toMatchObject({ change: 'changed', title: 'Blank' });
    for (const entry of fallback.pages) {
      expect(entry.title).not.toContain('Home/');
      expect(entry.title).not.toContain('.html');
    }

    const sideTitles = compareEquations(
      writeFolder(
        { [`Gone ${OLD_ID}.html`]: pageHtml(blockEq('g'), 'Removed Old Title') },
        'side-old',
      ),
      writeFolder(
        { [`Here ${BUDGET_ID}.html`]: pageHtml(blockEq('n'), 'Added New Title') },
        'side-new',
      ),
    );
    expect(sideTitles.pages.map(({ title }) => title)).toEqual([
      'Added New Title',
      'Removed Old Title',
    ]);
    expect('previousTitle' in (sideTitles.pages[0] ?? {})).toBe(false);
  });

  it('includes top, nested, row, and uppercase-extension pages and excludes all decoys', () => {
    const HOME_ID = '0123456789abcdef0123456789abcdef';
    const CALL_ID = '11112222333344445555666677778888';
    const ROW_ID = '99998888777766665555444433332222';
    const UPPER_ID = '0000111122223333444455556666777f';
    const MAC_ID = 'bbbbccccddddeeeeffffaaaabbbbcccc';
    const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
    const HOME = `Home ${HOME_ID}.html`;
    const CALL = `Home/Tasks/Call ${CALL_ID}.html`;
    const ROW = `Tasks/Row ${ROW_ID}.html`;
    const UPPER = `Upper ${UPPER_ID}.HTML`;
    const TASKS_CSV = `Tasks ${TASKS_ID}.csv`;
    const TASKS_HTML = `Tasks ${TASKS_ID}.html`;
    const decoyHtml = pageHtml(blockEq('DECOY'), 'Decoy');
    const decoys: Files = {
      'index.html': decoyHtml,
      'data.csv': 'Name\n',
      [TASKS_CSV]: 'Name\n',
      [TASKS_HTML]: pageHtml(blockEq('container-eq'), 'Container'),
      'Home/picture.png': 'binary',
      [`Home/${PART}`]: 'part-bytes',
      [`__MACOSX/${HOME}`]: decoyHtml,
      [`__MACOSX/OnlyMac ${MAC_ID}.html`]: decoyHtml,
      '.DS_Store': 'x',
      'Thumbs.db': 'x',
      'Home/NotAPage.html': decoyHtml,
      [`Home/Plain ${DUP_ID}.md`]: '# md',
    };
    const real: Files = {
      [HOME]: pageHtml(blockEq('home-eq'), 'Home'),
      [CALL]: pageHtml(inlineEq('call-eq'), 'Call'),
      [ROW]: pageHtml(blockEq('row-eq'), 'Row'),
      [UPPER]: pageHtml(blockEq('upper-eq'), 'Upper'),
    };
    const oldDir = writeFolder({ ...real, ...decoys }, 'incl-old');
    const newDir = writeFolder(
      {
        ...real,
        [CALL]: pageHtml(inlineEq('call-eq-2'), 'Call'),
        ...decoys,
      },
      'incl-new',
    );
    const result = compareEquations(oldDir, newDir);
    expect(result).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'Call',
          id: CALL_ID,
          added: [i('call-eq-2')],
          removed: [i('call-eq')],
          reordered: false,
        },
      ],
      unchanged: 3,
    });
    const ids = result.pages.map(({ id }) => id);
    for (const badId of [TASKS_ID, MAC_ID]) expect(ids).not.toContain(badId);
    for (const args of [
      [oldDir, newDir],
      [oldDir, newDir, '--json'],
    ]) {
      const output = run('compare-equations', ...args);
      expect(output.exitCode).toBe(0);
      expect(output.stdout).not.toContain('DECOY');
      expect(output.stdout).not.toContain('container-eq');
      expect(output.stdout).not.toContain(TASKS_ID);
      expect(output.stdout).not.toContain(MAC_ID);
      expect(output.stderr).not.toContain('DECOY');
    }
  });
});

describe('usage and CLI argument handling', () => {
  it('places compare-equations in all four usage spots without an experimental notice', () => {
    const text = usage();
    expect(text).toContain(
      '  notnote-import compare-block-types <old> <new>\n  notnote-import compare-equations <old> <new>\n  notnote-import broken-anchors <folder>',
    );
    expect(text.indexOf('  notnote-import compare-equations <old> <new>')).toBeGreaterThan(
      text.indexOf('  notnote-import compare-block-types <old> <new>'),
    );
    expect(text).toContain(
      'For compare, compare-parents, compare-layout, compare-checksums, compare-content, compare-formatting, compare-block-types, compare-equations and compare-code-blocks, <old> and <new> are each a folder or a ZIP file, and the older export comes first.',
    );
    expect(text).toContain(
      'Add --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.',
    );
    expect(text).toContain(
      'Only inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. The other commands follow in Phase 0/1.',
    );
    expect(text).not.toContain('compare-equations is experimental');
    expect(text).toContain('compare-content is experimental: its name and output may change.');
    expect(text).toContain('content is experimental: its name and output may change.');
    expect(text).toContain(
      'For compare-manifest, <old> and <new> are each a folder, a ZIP file or a .json file saved with manifest --json, and the older one comes first.',
    );
    expect(run('--help')).toEqual({ exitCode: 0, stdout: `${text}\n`, stderr: '' });
    expect(run('-h')).toEqual({ exitCode: 0, stdout: `${text}\n`, stderr: '' });
  });

  it.each([
    [],
    ['one'],
    ['a', 'b', 'c'],
    ['a', 'b', '--jsn'],
    ['--jsn', 'a', 'b'],
    ['--check', 'a', 'b'],
    ['a', '--check', 'b'],
    ['--bogus', 'b'],
    ['a', '--bogus'],
    ['--', 'b'],
    ['--json'],
    ['--json', 'a'],
    ['', 'b'],
    ['a', ''],
    ['', ''],
    ['--check'],
    ['--bogus', '--check'],
  ])('rejects bad arguments %j with exact usage and exit 1', (...args: string[]) => {
    const expected = { exitCode: 1, stdout: '', stderr: `${usage()}\n` };
    expect(run('compare-equations', ...args)).toEqual(expected);
    expect(run('compare-equations', '--json', ...args, '--json')).toEqual(expected);
    if (args.length >= 2) {
      expect(run('compare-equations', args[0] ?? '', '--json', ...args.slice(1))).toEqual(expected);
    }
  });

  it('exits 0 when differences are absent or present and never uses exit 2', () => {
    const same = writeFolder({ [NOTES_FILE]: pageHtml(blockEq('a')) }, 'same');
    expect(run('compare-equations', same, same)).toEqual({
      exitCode: 0,
      stdout: 'Added:        0\nRemoved:      0\nChanged:      0\nUnchanged:    1\n',
      stderr: '',
    });
    const other = writeFolder({ [NOTES_FILE]: pageHtml(blockEq('b')) }, 'other');
    expect(run('compare-equations', same, other).exitCode).toBe(0);
    expect(run('compare-equations', '--json', same, other).exitCode).toBe(0);
  });
});

describe('errors, escaping, summary-only output, and privacy', () => {
  function expectCliFailure(
    bad: string,
    valid: string,
    expectedStderr: string,
    code: string,
  ): void {
    for (const args of [
      [bad, valid],
      [bad, valid, '--json'],
      ['--json', bad, valid],
      [bad, '--json', valid],
    ]) {
      expect(run('compare-equations', ...args)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: expectedStderr,
      });
    }
    for (const args of [
      [valid, bad],
      [valid, bad, '--json'],
      ['--json', valid, bad],
    ]) {
      const newSideMessage = caughtError(() => compareEquations(valid, bad)).message;
      expect(run('compare-equations', ...args)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `${newSideMessage}\n`,
      });
    }
    expect(expectedStderr.endsWith('\n')).toBe(true);
    expect(code.length).toBeGreaterThan(0);
  }

  it('reports export_not_found on either side and old-side precedence when both are missing', () => {
    const valid = writeFolder({ [NOTES_FILE]: pageHtml(blockEq('ok')) }, 'valid');
    const missingOld = join(newPath('missing-old-parent'), 'missing-old');
    const missingNew = join(newPath('missing-new-parent'), 'missing-new');
    const oldErr = expectNotNoteCode(() => compareEquations(missingOld, valid), 'export_not_found');
    const newErr = expectNotNoteCode(() => compareEquations(valid, missingNew), 'export_not_found');
    expect(oldErr.message).toBe(`Cannot inspect ${missingOld}: it does not exist`);
    expectCliFailure(missingOld, valid, `${oldErr.message}\n`, oldErr.code);
    expect(newErr.message).toBe(`Cannot inspect ${missingNew}: it does not exist`);

    const bothErr = caughtError(() => compareEquations(missingOld, missingNew));
    expect(bothErr.message).toContain(missingOld);
    expect(bothErr.message).not.toContain(missingNew);
    expect(run('compare-equations', missingOld, missingNew)).toEqual(
      run('compare-equations', missingOld, valid),
    );
    expect(run('compare-equations', missingOld, missingNew, '--json')).toEqual(
      run('compare-equations', missingOld, valid, '--json'),
    );
  });

  it('reports export_not_a_folder, no_html_page Markdown/part inputs, and damaged ZIP errors', () => {
    const valid = writeFolder({ [NOTES_FILE]: pageHtml(blockEq('ok')) }, 'valid2');
    const txt = newPath('plain.txt');
    writeFileSync(txt, 'plain');
    const txtErr = expectNotNoteCode(() => compareEquations(txt, valid), 'export_not_a_folder');
    expect(txtErr.message).toBe(`Cannot inspect ${txt}: it is not a folder`);
    expectCliFailure(txt, valid, `${txtErr.message}\n`, txtErr.code);

    const mdDir = writeFolder({ [`Notes ${NOTES_ID}.md`]: '# Markdown only' }, 'markdown-only');
    const mdErr = expectNotNoteCode(() => compareEquations(mdDir, valid), 'no_html_page');
    expect(mdErr.message).toContain('Markdown export');
    expect(mdErr.message).toContain('this is a Markdown export, export it from Notion as HTML');
    expectCliFailure(mdDir, valid, `${mdErr.message}\n`, mdErr.code);

    const partDir = writeFolder(
      { [PART]: buildZip(entriesOf({ [NOTES_FILE]: pageHtml(blockEq('z')) })).toString('latin1') },
      'unextracted-part',
    );
    writeFileSync(
      join(partDir, PART),
      buildZip(entriesOf({ [NOTES_FILE]: pageHtml(blockEq('z')) })),
    );
    const partErr = expectNotNoteCode(() => compareEquations(partDir, valid), 'no_html_page');
    expect(partErr.message).toContain('unzip the Export-...-Part-....zip files first');
    expectCliFailure(partDir, valid, `${partErr.message}\n`, partErr.code);

    const damaged = newPath('damaged.zip');
    writeFileSync(damaged, buildZip([{ name: NOTES_FILE, content: blockEq('x'), checksum: 1 }]));
    const zipErr = expectNotNoteCode(() => compareEquations(damaged, valid), 'export_damaged');
    expectCliFailure(damaged, valid, `${zipErr.message}\n`, zipErr.code);
  });

  it('reports unreadable EACCES through reading in text and JSON on both sides', () => {
    const valid = writeFolder({ [NOTES_FILE]: pageHtml(blockEq('ok')) }, 'valid-readable');
    const locked = writeFolder({ [NOTES_FILE]: pageHtml(blockEq('locked')) }, 'locked');
    chmodSync(join(locked, NOTES_FILE), 0);
    const err = expectNotNoteCode(() => compareEquations(locked, valid), 'unreadable');
    expect(err.message).toBe(`Cannot read ${NOTES_FILE}: EACCES`);
    for (const args of [
      [locked, valid],
      [locked, valid, '--json'],
      ['--json', locked, valid],
    ]) {
      expect(run('compare-equations', ...args)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `Cannot read ${NOTES_FILE}: EACCES\n`,
      });
    }
    expect(run('compare-equations', valid, locked, '--json')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Cannot read ${NOTES_FILE}: EACCES\n`,
    });
  });

  it('escapes control characters in error stderr onto a single line', () => {
    const valid = writeFolder({ [NOTES_FILE]: pageHtml(blockEq('ok')) }, 'valid-esc');
    const badPath = join(newPath('base'), 'no\npe\u001b');
    const rawMessage = caughtError(() => compareEquations(badPath, valid)).message;
    expect(rawMessage).toContain('\n');
    expect(rawMessage).toContain('\u001b');
    const result = run('compare-equations', badPath, valid);
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: `${refEscape(rawMessage)}\n` });
    expect(result.stderr).toContain('no\\u000ape');
    expect(result.stderr.slice(0, -1)).not.toMatch(/\p{Cc}/u);
  });

  it('returns raw control chars from the helper and escapes them in text and JSON CLI output', () => {
    const rawLatex = 'x\ny\rz\t\u001b[31m\u009b';
    const rawTitle = 'New\u000d\u0009\u001b\u009bTitle';
    const oldDir = writeFolder(
      {
        [NOTES_FILE]: `<html><head><title>Old\u000aT</title></head><body>${blockEq('alpha')}</body></html>`,
      },
      'ctrl-old',
    );
    const newDir = writeFolder(
      {
        [NOTES_FILE]: `<html><head><title>${rawTitle}</title></head><body>${blockEq(rawLatex)}</body></html>`,
      },
      'ctrl-new',
    );
    const result = compareEquations(oldDir, newDir);
    expect(result.pages[0]?.title).toBe(rawTitle);
    expect(result.pages[0]?.added[0]?.latex).toBe(rawLatex);

    const text = run('compare-equations', oldDir, newDir);
    expect(text.exitCode).toBe(0);
    expect(text.stderr).toBe('');
    expect(text.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(text.stdout).toContain('Changed: New\\u000d\\u0009\\u001b\\u009bTitle');
    expect(text.stdout).toContain(
      '  Block equation added: x\\u000ay\\u000dz\\u0009\\u001b[31m\\u009b\n',
    );
    expect(text.stdout).toContain('  Block equation removed: alpha\n');
    expect(text.stdout.endsWith('\n')).toBe(true);
    expect(text.stdout.endsWith('\n\n')).toBe(false);

    const json = run('compare-equations', oldDir, newDir, '--json');
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe('');
    expect(JSON.parse(json.stdout)).toEqual(result);
    expect(json.stdout).toContain('\\u000a');
    expect(json.stdout).toContain('\\u000d');
    expect(json.stdout).toContain('\\u0009');
    expect(json.stdout).toContain('\\u001b');
    expect(json.stdout).toContain('\\u009b');
    expect(json.stdout).toContain('"title": "New\\u000d\\u0009\\u001b\\u009bTitle"');
    expect(json.stdout).toContain('"latex": "x\\u000ay\\u000dz\\u0009\\u001b[31m\\u009b"');
    expect(json.stdout).not.toContain('\\n');
    expect(json.stdout).not.toContain('\\r');
    expect(json.stdout).not.toContain('\\t');
    for (const line of json.stdout.slice(0, -1).split('\n')) {
      expect(line).not.toMatch(/\p{Cc}/u);
    }
  });

  it('keeps literal backslash escape sequences intact while escaping JSON control characters', () => {
    const oldDir = writeFolder(
      { [NOTES_FILE]: pageHtml(blockEq('alpha')) },
      'literal-backslash-old',
    );
    const newDir = writeFolder(
      { [NOTES_FILE]: pageHtml(blockEq('\\n\\r\\t\\u000a\n')) },
      'literal-backslash-new',
    );
    const result = compareEquations(oldDir, newDir);
    const json = run('compare-equations', oldDir, newDir, '--json');
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe('');
    expect(json.stdout).toContain('"latex": "\\\\n\\\\r\\\\t\\\\u000a\\u000a"');
    expect(JSON.parse(json.stdout)).toEqual(result);
  });

  it('prints exactly four padded summary lines with no leading blank when pages is empty', () => {
    const dir = writeFolder(
      {
        [NOTES_FILE]: pageHtml(blockEq('a')),
        [`Empty ${KEEP_ID}.html`]: pageHtml('', 'Empty'),
      },
      'summary-dir',
    );
    expect(compareEquations(dir, dir)).toEqual({ pages: [], unchanged: 2 });
    const text = run('compare-equations', dir, dir);
    expect(text).toEqual({
      exitCode: 0,
      stdout: 'Added:        0\nRemoved:      0\nChanged:      0\nUnchanged:    2\n',
      stderr: '',
    });
    const lines = text.stdout.split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[4]).toBe('');
    const labels = ['Added:', 'Removed:', 'Changed:', 'Unchanged:'];
    for (let index = 0; index < labels.length; index += 1) {
      expect(lines[index]).toBe(`${(labels[index] ?? '').padEnd(14)}${index === 3 ? 2 : 0}`);
    }
    expect(run('compare-equations', dir, dir, '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify({ pages: [], unchanged: 2 }, null, 2)}\n`,
      stderr: '',
    });
  });

  it('never leaks body, attribute, link, or attachment SECRET values', () => {
    const extra =
      '<p>SECRET body</p><div data-note="SECRET-attr"><a href="https://example.invalid/SECRET-link">x</a></div>';
    const oldDir = writeFolder(
      {
        [NOTES_FILE]: `<html><head><title>Private</title></head><body><div class="page-body">${blockEq('a')}${extra}</div></body></html>`,
        [`File ${KEEP_ID}.png`]: 'SECRET-attachment',
      },
      'secret-old',
    );
    const newDir = writeFolder(
      {
        [NOTES_FILE]: `<html><head><title>Private</title></head><body><div class="page-body">${blockEq('b')}${extra}</div></body></html>`,
        [`File ${KEEP_ID}.png`]: 'SECRET-attachment',
      },
      'secret-new',
    );
    for (const args of [
      [oldDir, newDir],
      [oldDir, newDir, '--json'],
    ]) {
      const output = run('compare-equations', ...args);
      expect(output.exitCode).toBe(0);
      expect(output.stdout).not.toContain('SECRET');
      expect(output.stderr).not.toContain('SECRET');
      expect(output.stdout).toContain('Private');
      if (args.includes('--json')) {
        expect(output.stdout).toContain('"kind": "block"');
      } else {
        expect(output.stdout).toContain('Block equation');
      }
    }
  });
});

function oracleCanonical(
  path: string,
): Map<string, { key: string[]; equations: Equation[]; title: string }> {
  const map = new Map<string, { key: string[]; equations: Equation[]; title: string }>();
  for (const { file, name, id } of findPages(openHtmlExport(path).counted)) {
    const html = file.readText();
    const equations = findEquations(html);
    const title = pageTitle(html, name);
    const key = [file.name, JSON.stringify(equations), title];
    const lower = id.toLowerCase();
    const current = map.get(lower);
    if (current === undefined || compareTuple(key, current.key) < 0) {
      map.set(lower, { key, equations, title });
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

function oracleCompare(oldPath: string, newPath: string): EquationComparison {
  const oldMap = oracleCanonical(oldPath);
  const newMap = oracleCanonical(newPath);
  const pages: EquationPageChange[] = [];
  let unchanged = 0;
  const ids = [...new Set([...oldMap.keys(), ...newMap.keys()])].sort();
  for (const id of ids) {
    const prev = oldMap.get(id);
    const next = newMap.get(id);
    if (prev === undefined && next !== undefined) {
      pages.push({
        change: 'added',
        title: next.title,
        id,
        added: next.equations.map(({ kind, latex }) => ({ kind, latex })),
        removed: [],
        reordered: false,
      });
    } else if (prev !== undefined && next === undefined) {
      pages.push({
        change: 'removed',
        title: prev.title,
        id,
        added: [],
        removed: prev.equations.map(({ kind, latex }) => ({ kind, latex })),
        reordered: false,
      });
    } else if (prev !== undefined && next !== undefined) {
      const same =
        prev.equations.length === next.equations.length &&
        prev.equations.every(
          (item, index) =>
            item.kind === next.equations[index]?.kind &&
            item.latex === next.equations[index]?.latex,
        );
      if (same) {
        unchanged += 1;
        continue;
      }
      const remainingOld = prev.equations.map((item) => `${item.kind}\u0000${item.latex}`);
      const remainingNew = next.equations.map((item) => `${item.kind}\u0000${item.latex}`);
      const removed: Equation[] = [];
      const added: Equation[] = [];
      for (const item of prev.equations) {
        const key = `${item.kind}\u0000${item.latex}`;
        const found = remainingNew.indexOf(key);
        if (found === -1) removed.push({ kind: item.kind, latex: item.latex });
        else remainingNew.splice(found, 1);
      }
      for (const item of next.equations) {
        const key = `${item.kind}\u0000${item.latex}`;
        const found = remainingOld.indexOf(key);
        if (found === -1) added.push({ kind: item.kind, latex: item.latex });
        else remainingOld.splice(found, 1);
      }
      pages.push({
        change: 'changed',
        title: next.title,
        id,
        added,
        removed,
        reordered: added.length === 0 && removed.length === 0,
      });
    }
  }
  const rank = (change: EquationPageChange['change']) =>
    change === 'added' ? 0 : change === 'removed' ? 1 : 2;
  pages.sort((a, b) => rank(a.change) - rank(b.change) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { pages, unchanged };
}
