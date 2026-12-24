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
const PAGE = '<title>Home</title><div class="page-body"></div>';
const CSV = 'Name\nA\n';
const PART = 'Export-1-Part-1.zip';

const TASKS_ID = 'bbbbaaaaccccddddeeeeffff00001111';
const TASKS_ALL_ALPHA = `Tasks ${TASKS_ID}_Alpha 22223333444455556666777788889999_all.csv`;
const TASKS_ALPHA = `Tasks ${TASKS_ID}_Alpha 22223333444455556666777788889999.csv`;
const TASKS_BETA = `Tasks ${TASKS_ID}_Beta 3333444455556666777788889999aaaa.csv`;
const TASKS_PLAIN = `Tasks ${TASKS_ID}.csv`;
const DUP_WINNING =
  'a/Dup ccccddddeeeeffff0000111122223333_One 444455556666777788889999aaaabbbb.csv';
const DUP_LOSING =
  'b/Dup ccccddddeeeeffff0000111122223333_One 444455556666777788889999aaaabbbb.csv';

const WINNING = [TASKS_ALL_ALPHA, TASKS_BETA, DUP_WINNING];

const OTHER_FILES = [
  HOME,
  'index.html',
  'data.csv',
  'Home/Call 0000111122223333444455556666777f.html',
  'Tasks/photo.png',
  'Tasks/Notes.html',
  `${TASKS_ID}.html`,
  `Plain 99998888777766665555444433332222.csv`,
  `All 88887777666655554444333322221111_all.csv`,
  `Lone aaaabbbbccccddddeeeeffff00001111_One 11112222333344445555666677778888.csv`,
  `Lone aaaabbbbccccddddeeeeffff00001111.csv`,
  TASKS_ALPHA,
  TASKS_PLAIN,
  DUP_LOSING,
  '.DS_Store',
  'Thumbs.db',
  `__MACOSX/${TASKS_ALL_ALPHA}`,
];

const FILES = Object.fromEntries(
  [...WINNING, ...OTHER_FILES].map((name) => [name, name.endsWith('.csv') ? CSV : PAGE]),
);

let parent = '';
let folder = '';
let zip = '';
let part = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-data-sources-reads-'));
  folder = join(parent, 'export');
  zip = join(parent, 'export.zip');
  part = join(parent, 'part.zip');
  for (const [name, content] of Object.entries(FILES)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  writeFileSync(join(folder, PART), PAGE);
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
  const exitCode = runCli(['data-sources', ...args], {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  if (args.includes('--json')) {
    expect(JSON.parse(stdout).dataSources).toHaveLength(3);
  } else {
    expect(stdout).toMatch(/Data sources: 3\n$/);
  }
  return vi
    .mocked(readFileSync)
    .mock.calls.map(([path]) => relative(parent, String(path)))
    .sort();
}

it.each([[[]], [['--json']]])(
  'data-sources reads only winning counted data source CSVs once %j',
  (flags) => {
    expect(filesReadFor(folder, ...flags)).toEqual(WINNING.map((name) => `export/${name}`).sort());
  },
);

it.each([[[]], [['--json']]])('data-sources reads a ZIP once and nothing else %j', (flags) => {
  expect(filesReadFor(zip, ...flags)).toEqual(['export.zip']);
});

it.each([[[]], [['--json']]])(
  'data-sources reads a ZIP with a part once and nothing else %j',
  (flags) => {
    expect(filesReadFor(part, ...flags)).toEqual(['part.zip']);
  },
);
