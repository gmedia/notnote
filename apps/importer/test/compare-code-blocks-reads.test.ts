import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { dirname, join, relative, sep } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  compareCodeBlocks,
  type CodeBlockPageChange,
  type CodeBlocksComparison,
} from '../src/compare-code-blocks';
import type { CodeBlock } from '../src/code-blocks';
import type { Files } from './zip-helpers';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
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

const CASE0: readonly [Files, Files, CodeBlocksComparison] = [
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
];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function writeFolder(name: string, files: Files): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-code-blocks-reads-'));
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
  const folder = join(parent, name);
  mkdirSync(folder, { recursive: true });
  for (const [fileName, html] of Object.entries(files)) {
    const file = join(folder, fileName);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, html, 'utf8');
  }
  return folder;
}

it('reads the 10 non-index HTML pages once on CASES[0] folders, old before new', () => {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-code-blocks-reads-'));
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
  const oldFolder = join(parent, 'old');
  const newFolder = join(parent, 'new');
  for (const [folder, files] of [
    [oldFolder, CASE0[0]],
    [newFolder, CASE0[1]],
  ] as const) {
    mkdirSync(folder, { recursive: true });
    for (const [name, html] of Object.entries(files)) {
      const file = join(folder, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, html, 'utf8');
    }
  }

  vi.mocked(readFileSync).mockClear();
  const result = compareCodeBlocks(oldFolder, newFolder);

  expect(result).toEqual(CASE0[2]);
  expect(vi.mocked(readFileSync)).toHaveBeenCalledTimes(10);
  const readPaths = vi
    .mocked(readFileSync)
    .mock.calls.map(([path]) => relative(parent, String(path)).split(sep).join('/'));
  const sortedReadPaths = [...readPaths].sort();
  expect(sortedReadPaths).toEqual(
    [
      `new/Empty ${id('5')}.html`,
      `new/Gamma ${id('3')}.html`,
      `new/Renamed ${id('1')}.html`,
      `new/Sub/AlsoRenamed ${id('2')}.html`,
      `new/Sub/Delta ${id('4')}.html`,
      `old/Alpha ${id('1')}.html`,
      `old/Beta ${id('2')}.html`,
      `old/Delta ${id('4')}.html`,
      `old/Empty ${id('5')}.html`,
      `old/Gamma ${id('3')}.html`,
    ].sort(),
  );
  expect(readPaths).toHaveLength(10);
  expect(readPaths.slice(0, 5).every((p) => p.startsWith('old/'))).toBe(true);
  expect(readPaths.slice(5).every((p) => p.startsWith('new/'))).toBe(true);
  expect(readPaths.some((p) => p.endsWith('index.html'))).toBe(false);
});

it('compares 20,000-block code pages within the 2,000 ms budget', () => {
  const pyH = pre('x', 'language-Python');
  const oldFolder = writeFolder('old', { [`S ${id('7')}.html`]: pg('S', pyH.repeat(20_000)) });
  const newFolder = writeFolder('new', {
    [`S ${id('7')}.html`]: pg('S', pyH.repeat(19_999) + pre('y', 'language-Go')),
  });
  const py = B(null, 'python', 'x');
  const rep = (x: CodeBlock, n: number): CodeBlock[] => Array.from({ length: n }, () => x);
  const expected: CodeBlocksComparison = {
    pages: [ch('changed', 'S', id('7'), rep(py, 20_000), [...rep(py, 19_999), B(null, 'go', 'y')])],
    unchanged: 0,
  };

  expect(compareCodeBlocks(oldFolder, newFolder)).toEqual(expected);

  for (let run = 0; run < 3; run += 1) {
    const startedAt = performance.now();
    const result = compareCodeBlocks(oldFolder, newFolder);
    const elapsed = performance.now() - startedAt;
    expect(result).toEqual(expected);
    expect(elapsed).toBeLessThan(2_000);
  }
}, 20_000);
