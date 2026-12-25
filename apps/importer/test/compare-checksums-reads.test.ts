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
import { buildZip, entriesOf, type Files } from './zip-helpers';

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

const HOME = 'Home 0123456789abcdef0123456789abcdef.html';
const TASKS_ID = '1123456789abcdef0123456789abcdef';
const TASKS = `Tasks ${TASKS_ID}.csv`;
const PART = 'Export-1-Part-1.zip';

const OLD_ATTACHMENTS = ['Home/notes.pdf', 'Home/old.png', 'Home/photo.png'];
const NEW_ATTACHMENTS = ['Home/new.pdf', 'Home/notes.pdf', 'Home/photo.png'];

const IGNORED: Files = {
  [HOME]: '<title>Home</title>',
  [TASKS]: 'Name\nCall\n',
  'index.html': 'sitemap',
  '.DS_Store': 'system',
  '__MACOSX/photo.png': 'system',
};

const OLD_FILES: Files = {
  ...IGNORED,
  'Home/notes.pdf': 'pages',
  'Home/old.png': 'old',
  'Home/photo.png': 'image',
};

const NEW_FILES: Files = {
  ...IGNORED,
  'Home/notes.pdf': 'pages',
  'Home/new.pdf': 'new',
  'Home/photo.png': 'photo-v2',
};

let parent = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-reads-'));
  writeExport('old', OLD_FILES);
  writeExport('new', NEW_FILES);
  for (const mock of [openSync, readSync, closeSync, readFileSync]) {
    vi.mocked(mock).mockClear();
  }
});

afterEach(() => {
  rmSync(parent, { recursive: true });
});

function writeExport(name: string, files: Files): void {
  for (const [file, content] of Object.entries(files)) {
    const path = join(parent, name, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  writeFileSync(join(parent, name, PART), 'ignored');
  writeFileSync(join(parent, `${name}.zip`), buildZip(entriesOf(files)));
}

function runPair(oldName: string, newName: string, flags: readonly string[]): void {
  let stderr = '';
  const exitCode = runCli(
    ['compare-checksums', join(parent, oldName), join(parent, newName), ...flags],
    {
      stdout: { write: () => true },
      stderr: { write: (text) => (stderr += text) },
    },
  );

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
}

function openedFiles(): string[] {
  return vi.mocked(openSync).mock.calls.map(([path]) => relative(parent, String(path)));
}

function openedDescriptors(): unknown[] {
  return vi.mocked(openSync).mock.results.map(({ value }) => value);
}

function closedDescriptors(): unknown[] {
  return vi.mocked(closeSync).mock.calls.map(([descriptor]) => descriptor);
}

it.each([[[]], [['--json']]])(
  'opens and closes only the old then new attachment files once, with the options %j',
  (flags) => {
    runPair('old', 'new', flags);

    expect(openedFiles()).toEqual([
      ...OLD_ATTACHMENTS.map((file) => `old/${file}`),
      ...NEW_ATTACHMENTS.map((file) => `new/${file}`),
    ]);
    expect(closedDescriptors()).toEqual(openedDescriptors());
    expect(readFileSync).not.toHaveBeenCalled();
  },
);

it.each([[[]], [['--json']]])(
  'reads each ZIP once, old then new, and nothing else, with the options %j',
  (flags) => {
    runPair('old.zip', 'new.zip', flags);

    expect(
      vi.mocked(readFileSync).mock.calls.map(([path]) => relative(parent, String(path))),
    ).toEqual(['old.zip', 'new.zip']);
    expect(openSync).not.toHaveBeenCalled();
  },
);
