import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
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
    statSync: vi.fn(fs.statSync),
    lstatSync: vi.fn(fs.lstatSync),
    readFileSync: vi.fn(fs.readFileSync),
  };
});

const ATTACHMENTS = [
  'ExportBlock-1-Part-1.zip',
  'Home/files.zip',
  'Home/index.html',
  'Home/table.csv',
];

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
    writeFileSync(file, 'Name\nA\n');
  }
  vi.mocked(statSync).mockClear();
  vi.mocked(lstatSync).mockClear();
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  rmSync(folder, { recursive: true });
});

function filesLookedUpBy(command: string): string[] {
  const output = { write: () => true };
  expect(runCli([command, folder], { stdout: output, stderr: output })).toBe(0);
  return [...vi.mocked(statSync).mock.calls, ...vi.mocked(lstatSync).mock.calls]
    .map(([path]) => relative(folder, String(path)))
    .filter((name) => name !== '')
    .sort();
}

it('attachments looks up the size of each listed file once and reads no file', () => {
  expect(filesLookedUpBy('attachments')).toEqual(ATTACHMENTS);
  expect(readFileSync).not.toHaveBeenCalled();
});

it.each(['inspect', 'pages', 'databases', 'properties'])(
  'guard: %s looks up no size of a file',
  (command) => {
    expect(filesLookedUpBy(command)).toEqual([]);
  },
);
