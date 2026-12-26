import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli, usage } from '../src/cli';
import { listCodeBlocks } from '../src/code-blocks';
import { buildZip, entriesOf, type Files } from './zip-helpers';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

const G = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const N = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const E = 'cccccccccccccccccccccccccccccccc';
const R = 'dddddddddddddddddddddddddddddddd';
const DB = '11111111111111111111111111111111';
const PART = 'Export-1-Part-1.zip';

const pg = (t: string, b: string): string => `<title>${t}</title><div class="page-body">${b}</div>`;
const pre = (t: string): string =>
  `<pre class="code"><code class="language-Python">${t}</code></pre>`;

const COUNTED = [
  `Guide ${G}.html`,
  `Sub/Notes ${N}.html`,
  `Sub/Empty ${E}.html`,
  `RootEmpty ${R}.html`,
];

const FILES: Files = {
  [`Guide ${G}.html`]: pg('Guide', pre('print(1)')),
  [`Sub/Notes ${N}.html`]: pg('Notes', pre('print(2)') + pre('print(3)')),
  [`Sub/Empty ${E}.html`]: pg('SubEmpty', '<p>no code</p>'),
  [`RootEmpty ${R}.html`]: '<p>code-less root</p>',
  'index.html': pg('IndexDecoy', pre('decoy-index')),
  [`Tasks ${DB}.csv`]: 'Name\n',
  [`Tasks ${DB}.html`]: pg('TasksDbDecoy', pre('decoy-db')),
  [`__MACOSX/Guide ${G}.html`]: pg('MacDecoy', pre('decoy-mac')),
  '.DS_Store': 'metadata',
  'notes.txt': 'notes',
  [PART]: 'leftover part zip placeholder',
};

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
  vi.mocked(readFileSync).mockClear();
});

function newParent(): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-code-blocks-cli-reads-'));
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
  return parent;
}

function writeFolderAt(folder: string, files: Files): string {
  mkdirSync(folder, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return folder;
}

function writeFolder(files: Files): string {
  return writeFolderAt(join(newParent(), 'export'), files);
}

function writeBytes(name: string, bytes: Buffer): string {
  const file = join(newParent(), name);
  writeFileSync(file, bytes);
  return file;
}

function run(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

const posixRelative = (base: string, target: string) => relative(base, target).split(sep).join('/');

describe('code-blocks read budgets', () => {
  it('reads each counted page HTML once including code-less pages and zero decoys in text and JSON', () => {
    const folder = writeFolder(FILES);
    const expectedOrder = [...COUNTED].sort();

    for (const extra of [[], ['--json']]) {
      vi.mocked(readFileSync).mockClear();
      const result = run('code-blocks', folder, ...extra);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).not.toContain('decoy');
      expect(result.stdout).not.toContain('Decoy');

      const readPaths = vi
        .mocked(readFileSync)
        .mock.calls.map(([path]) => posixRelative(folder, String(path)));
      expect(readPaths).toEqual(expectedOrder);
      expect(vi.mocked(readFileSync)).toHaveBeenCalledTimes(COUNTED.length);
      expect(readPaths).toContain(`Sub/Empty ${E}.html`);
      expect(readPaths).toContain(`RootEmpty ${R}.html`);
    }

    const parsed = JSON.parse(run('code-blocks', folder, '--json').stdout) as {
      pages: unknown[];
      pagesRead: number;
    };
    expect(parsed.pages).toHaveLength(2);
    expect(parsed.pagesRead).toBe(COUNTED.length);
  });

  it('reads an outer ZIP or part ZIP archive file exactly once per runCli in text and JSON', () => {
    const ZIP_FILES = Object.fromEntries(Object.entries(FILES).filter(([name]) => name !== PART));
    const zipPath = writeBytes('export.zip', buildZip(entriesOf(ZIP_FILES)));
    const storedPart = writeBytes(
      'part-stored.zip',
      buildZip([{ name: PART, content: buildZip(entriesOf(ZIP_FILES)), stored: true }]),
    );
    const deflatedPart = writeBytes(
      'part-deflated.zip',
      buildZip([{ name: PART, content: buildZip(entriesOf(ZIP_FILES)) }]),
    );

    const cases: [string, string][] = [
      [zipPath, 'export.zip'],
      [storedPart, 'part-stored.zip'],
      [deflatedPart, 'part-deflated.zip'],
    ];
    for (const [path, fileName] of cases) {
      for (const extra of [[], ['--json']]) {
        vi.mocked(readFileSync).mockClear();
        const result = run('code-blocks', path, ...extra);
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe('');
        const parent = dirname(path);
        expect(
          vi.mocked(readFileSync).mock.calls.map(([p]) => posixRelative(parent, String(p))),
        ).toEqual([fileName]);
        expect(vi.mocked(readFileSync)).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('performs zero readFileSync calls on bad arguments even with valid folder operands', () => {
    const folder = writeFolder(FILES);
    const other = writeFolder({ [`Other ${G}.html`]: pg('Other', pre('x')) });
    expect(usage()).toContain('  notnote-import code-blocks <folder>');

    const badVectors = [
      [],
      ['--json'],
      [folder, 'extra'],
      [folder, other],
      [folder, '--unknown'],
      ['--unknown', folder],
      [folder, '--json=true'],
      [folder, 'extra', '--json'],
      [''],
      ['', folder],
    ];
    for (const args of badVectors) {
      for (const flags of [[], ['--json']]) {
        vi.mocked(readFileSync).mockClear();
        const result = run('code-blocks', ...args, ...flags);
        expect(result).toEqual({ exitCode: 1, stdout: '', stderr: `${usage()}\n` });
        expect(vi.mocked(readFileSync)).not.toHaveBeenCalled();
      }
    }
  });
});

describe('code-blocks CLI speed', () => {
  it('runs 10,000-block pages 3 timed text and 3 timed JSON runs after warm-up under 2,000 ms', () => {
    const blocks = pre('x = 1').repeat(10_000);
    const folder = writeFolder({ [`Big ${G}.html`]: pg('Big', blocks) });
    const expectedText =
      `Page: Big -> https://app.notion.com/p/${G}\n` +
      `${'  python: x = 1\n'.repeat(10_000)}` +
      '\n' +
      'Blocks:       10000\n' +
      'Pages:        1 of 1\n';
    const expectedJson = `${JSON.stringify(listCodeBlocks(folder), null, 2)}\n`;

    for (const extra of [[], ['--json']]) {
      const expected = extra.length > 0 ? expectedJson : expectedText;
      const warm = run('code-blocks', folder, ...extra);
      expect(warm.exitCode).toBe(0);
      expect(warm.stderr).toBe('');
      expect(warm.stdout).toBe(expected);

      vi.mocked(readFileSync).mockClear();
      for (let runIndex = 0; runIndex < 3; runIndex += 1) {
        const startedAt = performance.now();
        const result = run('code-blocks', folder, ...extra);
        const elapsed = performance.now() - startedAt;
        expect(elapsed).toBeLessThan(2_000);
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe('');
        expect(result.stdout).toBe(expected);
      }
    }
  }, 20_000);
});
