import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import { buildZip, entriesOf } from './zip-helpers';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

const HOME_ID = '0123456789abcdef0123456789abcdef';
const CHILD_ID = '11112222333344445555666677778888';
const CALL_ID = '22223333444455556666777788889999';
const ORPHAN_ID = '3333444455556666777788889999aaaa';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const PROJECTS_ID = '99998888777766665555444433332222';
const WORK_ID = 'fedcba9876543210fedcba9876543210';
const DATA_SOURCE_ID = '55556666777788889999aaaabbbbcccc';
const PART = 'Export-1-Part-1.zip';
const CSV = 'Name,Project\n';
const PAGE = '<title>Row</title><table class="properties"></table><div class="page-body"></div>';

const HOME = `Home ${HOME_ID}.html`;
const CHILD = `Child ${CHILD_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const ORPHAN = `Orphan ${ORPHAN_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}`;
const PROJECTS = `Projects ${PROJECTS_ID}`;
const WORK = `Work ${WORK_ID}`;

const COUNTED_CSV_FILES = [
  `${TASKS}.csv`,
  `${PROJECTS}_Work ${DATA_SOURCE_ID}.csv`,
  `Projects/${WORK}.csv`,
];
const PAGE_FILES = [
  HOME,
  `Home ${HOME_ID}/${CHILD}`,
  `Tasks/${CALL}`,
  `Projects/Work/${CALL}`,
  `Elsewhere/${ORPHAN}`,
];
const OTHER_FILES = [
  'index.html',
  'data.csv',
  `${TASKS}_all.csv`,
  `${TASKS}.html`,
  'Tasks/picture.png',
  'Tasks/Notes.html',
  'Other/NotAPage.html',
  `__MACOSX/Tasks/${CALL}`,
  'Tasks/Export-1-Part-1.zip',
];
const FILES = Object.fromEntries(
  [...COUNTED_CSV_FILES, ...PAGE_FILES, ...OTHER_FILES].map((name) => [
    name,
    name.endsWith('.csv') ? CSV : PAGE,
  ]),
);

let parent = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-compare-parents-reads-'));
  for (const name of ['old', 'new']) {
    writeFolder(name);
  }
  writeZip('old.zip');
  writeZip('new.zip');
  writePartZip('old-part.zip');
  writePartZip('new-part.zip');
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  rmSync(parent, { recursive: true });
});

function writeFolder(name: string): void {
  for (const [file, content] of Object.entries(FILES)) {
    const path = join(parent, name, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

function writeZip(name: string): void {
  writeFileSync(join(parent, name), buildZip(entriesOf(FILES)));
}

function writePartZip(name: string): void {
  writeFileSync(
    join(parent, name),
    buildZip([{ name: PART, content: buildZip(entriesOf(FILES)), stored: true }]),
  );
}

function filesReadFor(oldName: string, newName: string, flags: readonly string[]): string[] {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(
    ['compare-parents', join(parent, oldName), join(parent, newName), ...flags],
    {
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
    },
  );

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  if (flags.includes('--json')) {
    expect(JSON.parse(stdout)).toEqual({ pages: [], unchanged: 4 });
  } else {
    expect(stdout).toBe('Added:        0\nRemoved:      0\nChanged:      0\nUnchanged:    4\n');
  }
  return vi.mocked(readFileSync).mock.calls.map(([path]) => relative(parent, String(path)));
}

function inFolder(name: string, pages: readonly string[]): string[] {
  return pages.map((page) => `${name}/${page}`).sort();
}

it.each([[[]], [['--json']]])(
  'compare-parents reads each listed page once per folder, the old export first %j',
  (flags) => {
    expect(filesReadFor('old', 'new', flags)).toEqual([
      ...inFolder('old', PAGE_FILES),
      ...inFolder('new', PAGE_FILES),
    ]);
  },
);

it.each([[[]], [['--json']]])(
  'compare-parents reads each ZIP once, the old export first %j',
  (flags) => {
    expect(filesReadFor('old.zip', 'new.zip', flags)).toEqual(['old.zip', 'new.zip']);
  },
);

it.each([[[]], [['--json']]])(
  'compare-parents reads each part ZIP once, the old export first %j',
  (flags) => {
    expect(filesReadFor('old-part.zip', 'new-part.zip', flags)).toEqual([
      'old-part.zip',
      'new-part.zip',
    ]);
  },
);
