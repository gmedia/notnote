import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: vi.fn(fs.openSync),
    readSync: vi.fn(fs.readSync),
    closeSync: vi.fn(fs.closeSync),
    readFileSync: vi.fn(fs.readFileSync),
  };
});

const MAX_PIECE_SIZE = 2 ** 20;
const LARGE_SIZE = 3 * MAX_PIECE_SIZE + 1;
const LARGE = 'Home/large.mp4';

const ATTACHMENTS = ['ExportBlock-1-Part-1.zip', 'Home/index.html', LARGE, 'Home/table.csv'];

const FILES = [
  ...ATTACHMENTS,
  'Home 0123456789abcdef0123456789abcdef.html',
  'Tasks 1123456789abcdef0123456789abcdef.csv',
  'index.html',
  '.DS_Store',
  '__MACOSX/photo.png',
  'Export-1-Part-1.zip',
];

let folder = '';

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'notnote-reads-'));
  for (const name of FILES) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, name === LARGE ? Buffer.alloc(LARGE_SIZE, 'notnote') : 'Name\nA\n');
  }
  for (const mock of [openSync, readSync, closeSync, readFileSync]) {
    vi.mocked(mock).mockClear();
  }
});

afterEach(() => {
  rmSync(folder, { recursive: true });
});

function run(...options: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(['checksums', folder, ...options], {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

function openedFiles(): string[] {
  return vi.mocked(openSync).mock.calls.map(([path]) => relative(folder, String(path)));
}

function openedDescriptors(): unknown[] {
  return vi.mocked(openSync).mock.results.map(({ value }) => value);
}

function closedDescriptors(): unknown[] {
  return vi.mocked(closeSync).mock.calls.map(([descriptor]) => descriptor);
}

it.each([[[]], [['--json']]])(
  'opens and closes each listed file once, and no other file, with the options %j',
  (options) => {
    expect(run(...options)).toMatchObject({ exitCode: 0, stderr: '' });

    expect(openedFiles()).toEqual(ATTACHMENTS);
    expect(closedDescriptors()).toEqual(openedDescriptors());
    expect(readFileSync).not.toHaveBeenCalled();
  },
);

it('reads each file in pieces of at most 1 MiB', () => {
  expect(run().exitCode).toBe(0);

  const pieces = vi.mocked(readSync).mock.calls.map(([, buffer]) => buffer.byteLength);
  const bytesRead = vi
    .mocked(readSync)
    .mock.results.reduce((total, { value }) => total + Number(value), 0);

  expect(Math.max(...pieces)).toBeLessThanOrEqual(MAX_PIECE_SIZE);
  expect(bytesRead).toBe(LARGE_SIZE + 3 * 'Name\nA\n'.length);
});

it('closes a file that fails while it is read, and prints no list', () => {
  vi.mocked(readSync).mockImplementationOnce(() => {
    throw Object.assign(new Error('made up'), { code: 'EIO' });
  });

  expect(run()).toEqual({
    exitCode: 1,
    stdout: '',
    stderr: 'Cannot read ExportBlock-1-Part-1.zip: EIO\n',
  });
  expect(openedFiles()).toEqual(ATTACHMENTS.slice(0, 1));
  expect(closedDescriptors()).toEqual(openedDescriptors());
});
