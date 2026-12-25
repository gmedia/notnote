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
const MALFORMED_CSV = 'Name,"SECRET\n';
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
  '.DS_Store',
  'Thumbs.db',
];
const FILES = Object.fromEntries(
  [...COUNTED_CSV_FILES, ...PAGE_FILES, ...OTHER_FILES].map((name) => [
    name,
    name === `${TASKS}.csv` ? MALFORMED_CSV : name.endsWith('.csv') ? CSV : PAGE,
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
  const exitCode = runCli(['page-tree', ...args], {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  if (args.includes('--json')) {
    expect(Array.isArray(JSON.parse(stdout).tree)).toBe(true);
  } else {
    expect(stdout).toMatch(/Pages: {8}5 \(including database rows\)\n$/);
  }
  return vi
    .mocked(readFileSync)
    .mock.calls.map(([path]) => relative(parent, String(path)))
    .sort();
}

it.each([[[]], [['--json']]])('page-tree reads each page once and nothing else %j', (flags) => {
  expect(filesReadFor(folder, ...flags)).toEqual(PAGE_FILES.map((name) => `export/${name}`).sort());
});

it.each([[[]], [['--json']]])('page-tree reads a ZIP once and nothing else %j', (flags) => {
  expect(filesReadFor(zip, ...flags)).toEqual(['export.zip']);
});

it.each([[[]], [['--json']]])(
  'page-tree reads a ZIP with a part once and nothing else %j',
  (flags) => {
    expect(filesReadFor(part, ...flags)).toEqual(['part.zip']);
  },
);
