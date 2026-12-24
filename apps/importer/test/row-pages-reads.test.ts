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

const HOME = 'Home 0123456789abcdef0123456789abcdef.html';
const CALL = 'Call 0000111122223333444455556666777f.html';
const MAIL = 'Mail 0000111122223333444455556666888f.html';
const TASKS = 'Tasks aaaabbbbccccddddeeeeffff00001111';
const PROJECTS = 'Projects 99998888777766665555444433332222';
const WORK = 'Work fedcba9876543210fedcba9876543210';
const DATA_SOURCE_ID = '11112222333344445555666677778888';
const PART = 'Export-1-Part-1.zip';
const CSV = 'Name,Project\n';
const PAGE = '<title>Row</title><table class="properties"></table><div class="page-body"></div>';

const COUNTED_CSV_FILES = [`${TASKS}_all.csv`, `${PROJECTS}.csv`, `Projects/${WORK}.csv`];
const ROW_PAGES = [
  `Tasks/${CALL}`,
  `Tasks/${MAIL}`,
  `Projects/${CALL}`,
  `Projects/Work/${CALL}`,
  `Projects/Work/${MAIL}`,
];
const OTHER_FILES = [
  HOME,
  'index.html',
  'data.csv',
  CALL,
  `${TASKS}.csv`,
  `${TASKS}.html`,
  `${PROJECTS}_Work ${DATA_SOURCE_ID}.csv`,
  'Tasks/picture.png',
  'Tasks/Notes.html',
  `Tasks/${TASKS}.html`,
  `Tasks/Call/${MAIL}`,
  `Other/${CALL}`,
  `__MACOSX/Tasks/${CALL}`,
];
const FILES = Object.fromEntries(
  [...COUNTED_CSV_FILES, ...ROW_PAGES, ...OTHER_FILES].map((name) => [
    name,
    name.endsWith('.csv') ? CSV : PAGE,
  ]),
);

let parent = '';
let folder = '';
let zip = '';
let part = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-reads-'));
  folder = join(parent, 'export');
  zip = join(parent, 'export.zip');
  part = join(parent, 'part.zip');
  for (const [name, content] of Object.entries(FILES)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  writeFileSync(zip, buildZip(entriesOf(FILES)));
  writeFileSync(
    part,
    buildZip([{ name: PART, content: buildZip(entriesOf(FILES)), stored: true }]),
  );
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  rmSync(parent, { recursive: true });
});

function filesReadFor(...args: string[]): string[] {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(['row-pages', ...args], {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  if (args.includes('--json')) {
    expect(JSON.parse(stdout).rowPages).toHaveLength(5);
  } else {
    expect(stdout).toMatch(/Row pages: {4}5\n$/);
  }
  return vi
    .mocked(readFileSync)
    .mock.calls.map(([path]) => relative(parent, String(path)))
    .sort();
}

it.each([[[]], [['--json']]])(
  'row-pages reads each counted CSV once and each row page twice and nothing else %j',
  (flags) => {
    expect(filesReadFor(folder, ...flags)).toEqual(
      [
        ...COUNTED_CSV_FILES.map((name) => `export/${name}`),
        ...ROW_PAGES.flatMap((name) => [`export/${name}`, `export/${name}`]),
      ].sort(),
    );
  },
);

it.each([[[]], [['--json']]])('row-pages reads a ZIP once and nothing else %j', (flags) => {
  expect(filesReadFor(zip, ...flags)).toEqual(['export.zip']);
});

it.each([[[]], [['--json']]])(
  'row-pages reads a ZIP with a part once and nothing else %j',
  (flags) => {
    expect(filesReadFor(part, ...flags)).toEqual(['part.zip']);
  },
);
