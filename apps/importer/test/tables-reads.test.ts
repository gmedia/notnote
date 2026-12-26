import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { NotNoteError } from '@notnote/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import { findTables, listTables } from '../src/tables';
import { buildZip, entriesOf, type Files } from './zip-helpers';

const failures = vi.hoisted(() => ({
  readPaths: new Map<string, string>(),
  readdirPaths: new Map<string, string>(),
  statPaths: new Map<string, string>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: vi.fn((...args: Parameters<typeof fs.readFileSync>) => {
      const code = failures.readPaths.get(String(args[0]));
      if (code !== undefined) {
        throw Object.assign(new Error('SECRET raw fs failure\n\u001b[31m'), { code });
      }
      return fs.readFileSync(...args);
    }),
    readdirSync: vi.fn((...args: Parameters<typeof fs.readdirSync>) => {
      const code = failures.readdirPaths.get(String(args[0]).replace(/\/$/, ''));
      if (code !== undefined) {
        throw Object.assign(new Error('SECRET raw fs failure\n\u001b[31m'), { code });
      }
      return fs.readdirSync(...args);
    }),
    statSync: vi.fn((...args: Parameters<typeof fs.statSync>) => {
      const code = failures.statPaths.get(String(args[0]));
      if (code !== undefined) {
        throw Object.assign(new Error('SECRET raw fs failure\n\u001b[31m'), { code });
      }
      return fs.statSync(...args);
    }),
  };
});

const A_ID = '0123456789abcdef0123456789abcdef';
const Z_ID = '99998888777766665555444433332222';
const E_ID = '22223333444455556666777788889999';
const CSV_ID = 'aaaabbbbccccddddeeeeffff00001111';
const A_NAME = `A ${A_ID}.html`;
const Z_NAME = `Sub/Z ${Z_ID}.html`;
const E_NAME = `M ${E_ID}.html`;
const PART = 'Export-1-Part-1.zip';

const A_HTML = `<title>A</title><div class="page-body"><table><tr><td>SECRET_A</td></tr></table></div>`;
const Z_HTML = `<title>Z</title><div class="page-body"><table><tr><td>SECRET_Z</td></tr></table></div>`;
const E_HTML = '<title>Empty</title><div class="page-body"><p>none</p></div>';

const FILES: Files = {
  [A_NAME]: A_HTML,
  [Z_NAME]: Z_HTML,
  [E_NAME]: E_HTML,
  [`Tasks ${CSV_ID}.csv`]: 'Name\n',
  [`Tasks ${CSV_ID}.html`]: Z_HTML,
  'index.html': A_HTML,
  '.DS_Store': 'meta',
};

let parent = '';
let folder = '';
let zip = '';
let partZip = '';
const chmodded: { path: string; mode: number }[] = [];

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-tables-reads-'));
  folder = join(parent, 'export');
  zip = join(parent, 'export.zip');
  partZip = join(parent, 'part.zip');
  mkdirSync(folder, { recursive: true });
  for (const [name, content] of Object.entries(FILES)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  writeFileSync(zip, buildZip(entriesOf(FILES)));
  writeFileSync(
    partZip,
    buildZip([{ name: PART, content: buildZip(entriesOf(FILES)), stored: true }]),
  );
  vi.mocked(readFileSync).mockClear();
  vi.mocked(readdirSync).mockClear();
  vi.mocked(statSync).mockClear();
});

afterEach(() => {
  failures.readPaths.clear();
  failures.readdirPaths.clear();
  failures.statPaths.clear();
  for (const entry of chmodded.splice(0).reverse()) {
    chmodSync(entry.path, entry.mode);
  }
  rmSync(parent, { recursive: true, force: true });
});

function run(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

function expectUnusableNotNoteError(runFn: () => unknown, code: string): void {
  try {
    runFn();
  } catch (error) {
    expect(error).toBeInstanceOf(NotNoteError);
    if (error instanceof NotNoteError) {
      expect(error.code).toBe(code);
    }
    return;
  }
  throw new Error(`Expected NotNoteError with code ${code}`);
}

function relReads(): string[] {
  return vi.mocked(readFileSync).mock.calls.map(([path]) => relative(parent, String(path)));
}

it('reads each findPages page file once including table-less pages and zero decoys', () => {
  const result = listTables(folder);

  expect(result.pages).toHaveLength(2);
  expect(result.pagesRead).toBe(3);
  expect(vi.mocked(readFileSync)).toHaveBeenCalledTimes(3);
  expect(relReads().sort()).toEqual(
    [`export/${A_NAME}`, `export/${E_NAME}`, `export/${Z_NAME}`].sort(),
  );
});

it('reads an outer ZIP or outer part-ZIP file only once for both text and --json', () => {
  for (const path of [zip, partZip]) {
    vi.mocked(readFileSync).mockClear();
    expect(run('tables', path).exitCode).toBe(0);
    expect(relReads()).toEqual([relative(parent, path)]);

    vi.mocked(readFileSync).mockClear();
    expect(run('tables', path, '--json').exitCode).toBe(0);
    expect(relReads()).toEqual([relative(parent, path)]);
  }
});

it('performs zero readFileSync calls on wrong argument count', () => {
  expect(run('tables')).toMatchObject({ exitCode: 1 });
  expect(run('tables', folder, 'extra')).toMatchObject({ exitCode: 1 });
  expect(run('tables', '', '--json')).toMatchObject({ exitCode: 1 });
  expect(vi.mocked(readFileSync)).not.toHaveBeenCalled();
});

it('handles four pathological findTables shapes within 2,000 ms', () => {
  const shapes: [string, unknown][] = [
    [
      '<div class="page-body"><table><tr><td>x</td></tr></table></div>'.repeat(50_000),
      Array.from({ length: 50_000 }, () => ({
        id: null,
        rows: [[{ text: 'x', header: false, colSpan: 1, rowSpan: 1 }]],
      })),
    ],
    [
      `<div class="page-body"><table><tr><td>${'<div>'.repeat(50_000)}${'<span>'.repeat(50_000)}x</table>`,
      [{ id: null, rows: [[{ text: 'x', header: false, colSpan: 1, rowSpan: 1 }]] }],
    ],
    [
      `<div class="page-body"><table><tr><td>${'<div>'.repeat(50_000)}${'</span>'.repeat(50_000)}x</td></tr></table></div>`,
      [{ id: null, rows: [[{ text: 'x', header: false, colSpan: 1, rowSpan: 1 }]] }],
    ],
    [
      `<div class="page-body">${'a < '.repeat(50_000)}${'<table class="properties"><tr><td>p</td></tr></table>'.repeat(25_000)}${'<span class="katex-html">k</span>'.repeat(25_000)}</div>`,
      [],
    ],
  ];

  for (const [html, expected] of shapes) {
    expect(findTables(html)).toEqual(expected);
    for (let runIndex = 0; runIndex < 3; runIndex += 1) {
      const startedAt = performance.now();
      const result = findTables(html);
      const elapsed = performance.now() - startedAt;
      expect(result).toEqual(expected);
      expect(elapsed).toBeLessThan(2_000);
    }
  }
}, 20_000);

it('fails unreadable page files via real chmodSync with empty stdout and wrapped EACCES', () => {
  const pagePath = join(folder, 'Sub', `Z ${Z_ID}.html`);
  chmodSync(pagePath, 0);
  chmodded.push({ path: pagePath, mode: 0o600 });
  const expected = {
    exitCode: 1,
    stdout: '',
    stderr: `Cannot read Sub/Z ${Z_ID}.html: EACCES\n`,
  };

  expect(run('tables', folder)).toEqual(expected);
  expect(run('tables', folder, '--json')).toEqual(expected);
  expect(run('tables', '--json', folder)).toEqual(expected);
  expectUnusableNotNoteError(() => listTables(folder), 'unreadable');
});

it('fails unreadable subdirectories via real chmodSync with relative folder name', () => {
  const subdir = join(folder, 'Sub');
  chmodSync(subdir, 0);
  chmodded.push({ path: subdir, mode: 0o700 });
  const expected = {
    exitCode: 1,
    stdout: '',
    stderr: 'Cannot read Sub: EACCES\n',
  };

  expect(run('tables', folder)).toEqual(expected);
  expect(run('tables', folder, '--json')).toEqual(expected);
});

it('fails unreadable outer ZIP via real chmodSync with full zip path name', () => {
  chmodSync(zip, 0);
  chmodded.push({ path: zip, mode: 0o600 });
  const expected = {
    exitCode: 1,
    stdout: '',
    stderr: `Cannot read ${zip}: EACCES\n`,
  };

  expect(run('tables', zip)).toEqual(expected);
  expect(run('tables', zip, '--json')).toEqual(expected);
});

it('wraps mocked readFileSync failures late after good pages without leaking SECRET or raw errors', () => {
  const control = run('tables', folder);
  expect(control.exitCode).toBe(0);
  expect(control.stdout).toContain('SECRET_A');

  const failingPath = join(folder, 'Sub', `Z ${Z_ID}.html`);
  failures.readPaths.set(failingPath, 'EIO');
  const expected = {
    exitCode: 1,
    stdout: '',
    stderr: `Cannot read Sub/Z ${Z_ID}.html: EIO\n`,
  };
  const failed = run('tables', folder);
  expect(failed).toEqual(expected);
  expect(run('tables', folder, '--json')).toEqual(expected);
  expect(run('tables', '--json', folder)).toEqual(expected);
  expect(failed.stdout).not.toContain('SECRET');
  expect(failed.stderr).not.toContain('SECRET');
  expect(failed.stderr.slice(0, -1)).not.toMatch(/\p{Cc}/u);

  try {
    listTables(folder);
    throw new Error('expected listTables to throw');
  } catch (error) {
    expect(error).toBeInstanceOf(NotNoteError);
    if (error instanceof NotNoteError) {
      expect(error.code).toBe('unreadable');
      expect(error.message).toBe(`Cannot read Sub/Z ${Z_ID}.html: EIO`);
    }
  }
});

it('escapes control characters in mocked fs error codes on stderr', () => {
  const failingPath = join(folder, 'Sub', `Z ${Z_ID}.html`);
  failures.readPaths.set(failingPath, 'EACCES\u0007');

  const failed = run('tables', folder);
  expect(failed.exitCode).toBe(1);
  expect(failed.stdout).toBe('');
  expect(failed.stderr).toBe(`Cannot read Sub/Z ${Z_ID}.html: EACCES\\u0007\n`);
  expect(failed.stderr.slice(0, -1)).not.toMatch(/\p{Cc}/u);
  expect(failed.stderr).not.toContain('SECRET');
});

it('wraps mocked readdirSync root and subdir failures and statSync entry failure at exact names', () => {
  failures.readdirPaths.set(join(folder, 'Sub'), 'EACCES');
  expect(run('tables', folder)).toEqual({
    exitCode: 1,
    stdout: '',
    stderr: 'Cannot read Sub: EACCES\n',
  });
  failures.readdirPaths.clear();

  failures.readdirPaths.set(folder, 'EIO');
  expect(run('tables', folder)).toEqual({
    exitCode: 1,
    stdout: '',
    stderr: `Cannot read ${folder}: EIO\n`,
  });
  failures.readdirPaths.clear();

  failures.statPaths.set(folder, 'EACCES');
  expect(run('tables', folder)).toEqual({
    exitCode: 1,
    stdout: '',
    stderr: `Cannot read ${folder}: EACCES\n`,
  });
});
