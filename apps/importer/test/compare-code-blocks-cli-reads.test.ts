import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli, usage } from '../src/cli';
import { compareCodeBlocks } from '../src/compare-code-blocks';
import { buildZip, entriesOf, type Files } from './zip-helpers';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

const A = '11112222333344445555666677778888';
const B = '99998888777766665555444433332222';
const C = 'cccccccccccccccccccccccccccccccc';
const D = 'dddddddddddddddddddddddddddddddd';
const DB = '22222222222222222222222222222222';
const PART = 'Export-1-Part-1.zip';

const pg = (t: string, b: string): string => `<title>${t}</title><div class="page-body">${b}</div>`;
const pre = (t: string, lang = 'language-Python'): string =>
  `<pre class="code"><code class="${lang}">${t}</code></pre>`;

const OLD_COUNTED = [`Alpha ${A}.html`, `Sub/Beta ${B}.html`, `EmptyOld ${C}.html`];
const NEW_COUNTED = [`Alpha renamed ${A}.html`, `Deep/Sub/Gamma ${D}.html`, `EmptyNew ${B}.html`];

const OLD_FILES: Files = {
  [`Alpha ${A}.html`]: pg('Alpha', pre('old-a')),
  [`Sub/Beta ${B}.html`]: pg('Beta', pre('b')),
  [`EmptyOld ${C}.html`]: pg('EmptyOld', '<p>none</p>'),
  'index.html': pre('old-index-decoy'),
  [`Db ${DB}.csv`]: 'Name\n',
  [`Db ${DB}.html`]: pre('old-db-decoy'),
  [`__MACOSX/Alpha ${A}.html`]: pre('old-mac-decoy'),
  '.DS_Store': 'x',
  [PART]: 'leftover-part-old',
};

const NEW_FILES: Files = {
  [`Alpha renamed ${A}.html`]: pg('Alpha renamed', pre('new-a')),
  [`Deep/Sub/Gamma ${D}.html`]: pg('Gamma', pre('g')),
  [`EmptyNew ${B}.html`]: pg('EmptyNew', '<p>none</p>'),
  'index.html': pre('new-index-decoy'),
  [`Db ${DB}.csv`]: 'Name\n',
  [`Db ${DB}.html`]: pre('new-db-decoy'),
  [`__MACOSX/Other ${B}.html`]: pre('new-mac-decoy'),
  [PART]: 'leftover-part-new',
};

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
  vi.mocked(readFileSync).mockClear();
});

function newParent(): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-cb-cli-reads-'));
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

function writeZipAt(file: string, files: Files): string {
  writeFileSync(file, buildZip(entriesOf(files)));
  return file;
}

function writePartZipAt(file: string, files: Files, stored = true): string {
  writeFileSync(
    file,
    buildZip([
      { name: PART, content: buildZip(entriesOf(files)), ...(stored ? { stored: true } : {}) },
    ]),
  );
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

describe('compare-code-blocks read budgets', () => {
  it('reads each counted page HTML once per side, zero decoys and old before new in text and JSON', () => {
    const parent = newParent();
    const oldFolder = writeFolderAt(join(parent, 'old'), OLD_FILES);
    const newFolder = writeFolderAt(join(parent, 'new'), NEW_FILES);
    const expected = [
      ...[...OLD_COUNTED].sort().map((p) => `old/${p}`),
      ...[...NEW_COUNTED].sort().map((p) => `new/${p}`),
    ];

    for (const extra of [[], ['--json']]) {
      vi.mocked(readFileSync).mockClear();
      const result = run('compare-code-blocks', oldFolder, newFolder, ...extra);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).not.toContain('decoy');

      const readPaths = vi
        .mocked(readFileSync)
        .mock.calls.map(([path]) => posixRelative(parent, String(path)));
      expect(readPaths).toEqual(expected);
      expect(vi.mocked(readFileSync)).toHaveBeenCalledTimes(expected.length);
      const newStart = readPaths.findIndex((p) => p.startsWith('new/'));
      expect(newStart).toBe(OLD_COUNTED.length);
      expect(readPaths.slice(0, newStart).every((p) => p.startsWith('old/'))).toBe(true);
      expect(readPaths.slice(newStart).every((p) => p.startsWith('new/'))).toBe(true);
    }
  });

  it('reads each outer ZIP and part ZIP archive once per side old before new in text and JSON', () => {
    const cases: [string, [string, string], [string, string]][] = [
      ['plain zip', ['old.zip', ''], ['new.zip', '']],
      ['stored part zip', ['old-part.zip', 'stored'], ['new-part.zip', 'stored']],
      ['deflated part zip', ['old-part.zip', 'deflated'], ['new-part.zip', 'deflated']],
    ];

    for (const [_label, [oldName, mode], [newName, _mode]] of cases) {
      const parent = newParent();
      const makeZip = (name: string, files: Files, kind: string) =>
        kind === '' || kind === undefined
          ? writeZipAt(join(parent, name), files)
          : writePartZipAt(join(parent, name), files, kind === 'stored');
      const withoutPart = (files: Files) =>
        Object.fromEntries(Object.entries(files).filter(([key]) => key !== PART));
      const oldPath = makeZip(oldName, withoutPart(OLD_FILES), mode);
      const newPath = makeZip(newName, withoutPart(NEW_FILES), mode);

      for (const extra of [[], ['--json']]) {
        vi.mocked(readFileSync).mockClear();
        const result = run('compare-code-blocks', oldPath, newPath, ...extra);
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe('');
        expect(vi.mocked(readFileSync)).toHaveBeenCalledTimes(2);
        expect(
          vi.mocked(readFileSync).mock.calls.map(([p]) => posixRelative(parent, String(p))),
        ).toEqual([oldName, newName]);
      }
    }
  });

  it('performs zero readFileSync calls on bad arguments even with valid paths', () => {
    const parent = newParent();
    const oldFolder = writeFolderAt(join(parent, 'old'), OLD_FILES);
    const newFolder = writeFolderAt(join(parent, 'new'), NEW_FILES);
    expect(usage()).toContain('  notnote-import compare-code-blocks <old> <new>');

    const badVectors = [
      [],
      ['--json'],
      [oldFolder],
      [oldFolder, '--json'],
      [oldFolder, newFolder, 'extra'],
      [oldFolder, newFolder, '--bad'],
      ['--bad', oldFolder, newFolder],
      [oldFolder, '--bad', newFolder],
      [oldFolder, newFolder, '--json=true'],
      ['', newFolder],
      [oldFolder, ''],
    ];
    for (const args of badVectors) {
      for (const flags of [[], ['--json']]) {
        vi.mocked(readFileSync).mockClear();
        const result = run('compare-code-blocks', ...args, ...flags);
        expect(result).toEqual({ exitCode: 1, stdout: '', stderr: `${usage()}\n` });
        expect(vi.mocked(readFileSync)).not.toHaveBeenCalled();
      }
    }
  });
});

describe('compare-code-blocks CLI speed', () => {
  it('runs 10,000-block pages (last block changed) 3 timed text and JSON runs under 2,000 ms', () => {
    const parent = newParent();
    const oldBlock = pre('x = 1');
    const newBlock = pre('x = 2');
    const oldFolder = writeFolderAt(join(parent, 'old'), {
      [`Big ${A}.html`]: pg('Big', oldBlock.repeat(10_000)),
    });
    const newFolder = writeFolderAt(join(parent, 'new'), {
      [`Big ${A}.html`]: pg('Big', oldBlock.repeat(9_999) + newBlock),
    });
    const expectedText =
      `Changed: Big -> https://app.notion.com/p/${A}\n` +
      '  - python: x = 1\n' +
      '  + python: x = 2\n' +
      '\n' +
      'Added:        0\n' +
      'Removed:      0\n' +
      'Changed:      1\n' +
      'Unchanged:    0\n';
    const expectedJson = `${JSON.stringify(compareCodeBlocks(oldFolder, newFolder), null, 2)}\n`;

    for (const extra of [[], ['--json']]) {
      const expected = extra.length > 0 ? expectedJson : expectedText;
      const warm = run('compare-code-blocks', oldFolder, newFolder, ...extra);
      expect(warm.exitCode).toBe(0);
      expect(warm.stderr).toBe('');
      expect(warm.stdout).toBe(expected);

      vi.mocked(readFileSync).mockClear();
      for (let runIndex = 0; runIndex < 3; runIndex += 1) {
        const startedAt = performance.now();
        const result = run('compare-code-blocks', oldFolder, newFolder, ...extra);
        const elapsed = performance.now() - startedAt;
        expect(elapsed).toBeLessThan(2_000);
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe('');
        expect(result.stdout).toBe(expected);
      }
    }
  }, 20_000);
});
