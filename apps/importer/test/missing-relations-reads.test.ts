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
const MISSING_ID = 'deadbeefdeadbeefdeadbeefdeadbeef';
const CSV = 'Name,Project\n';
const PAGE =
  '<table class="properties"><tr class="property-row-relation"><th>Project</th><td>' +
  [HOME, CALL, MAIL].map((name) => `<a href="${name}">Name</a>`).join('') +
  `<a href="https://app.notion.com/p/Old-${MISSING_ID}?pvs=21">Missing</a>` +
  '</td></tr></table>';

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

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-missing-relations-reads-'));
  folder = join(parent, 'export');
  zip = join(parent, 'export.zip');
  for (const [name, content] of Object.entries(FILES)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  writeFileSync(zip, buildZip(entriesOf(FILES)));
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  rmSync(parent, { recursive: true });
});

function filesReadFor(path: string, flags: readonly string[]): string[] {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(['missing-relations', path, ...flags], {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  if (flags.includes('--json')) {
    const value = JSON.parse(stdout) as {
      missingRelations: { targets: { links: number }[] }[];
    };
    expect(value.missingRelations).toHaveLength(3);
    expect(
      value.missingRelations
        .flatMap(({ targets }) => targets)
        .reduce((total, { links }) => total + links, 0),
    ).toBe(7);
  } else {
    expect(stdout).toContain(
      'Missing relation: Projects 99998888777766665555444433332222 -> Project -> ' +
        `https://app.notion.com/p/${MISSING_ID} (links: 3)`,
    );
    expect(stdout).toContain(
      'Databases:    3\nRow pages:    5\nRelations:    3\nLinks:        28, 7 not in this export\n',
    );
  }
  return vi
    .mocked(readFileSync)
    .mock.calls.map(([file]) => relative(parent, String(file)))
    .sort();
}

it.each([[[]], [['--json']]])(
  'missing-relations reads each counted CSV and each row page once and nothing else %j',
  (flags) => {
    expect(filesReadFor(folder, flags)).toEqual(
      [...COUNTED_CSV_FILES, ...ROW_PAGES].map((name) => `export/${name}`).sort(),
    );
  },
);

it.each([[[]], [['--json']]])('missing-relations reads a ZIP once and nothing else %j', (flags) => {
  expect(filesReadFor(zip, flags)).toEqual(['export.zip']);
});
