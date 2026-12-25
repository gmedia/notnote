import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import { buildZip, entriesOf, type Files } from './zip-helpers';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

const HOME_ID = '0123456789abcdef0123456789abcdef';
const PLAN_ID = '11111111111111111111111111111111';
const CALL_ID = '22223333444455556666777788889999';
const ROW_ID = '3333444455556666777788889999aaaa';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const PART = 'Export-1-Part-1.zip';

const HOME = `Home ${HOME_ID}.html`;
const PLAN = `Plan ${PLAN_ID}.html`;
const CALL = `Tasks/Plan ${CALL_ID}.html`;
const ROW = `Tasks/Row ${ROW_ID}.html`;
const TASKS_CSV = `Tasks ${TASKS_ID}.csv`;
const TASKS_HTML = `Tasks ${TASKS_ID}.html`;

const PAGE_FILES = [HOME, PLAN, CALL, ROW];
const OTHER_FILES = [
  'index.html',
  'data.csv',
  TASKS_CSV,
  TASKS_HTML,
  'Tasks/picture.png',
  'Tasks/Notes.html',
  'Other/NotAPage.html',
  `__MACOSX/Tasks/${CALL_ID}.html`,
  'Tasks/Export-1-Part-1.zip',
  '.DS_Store',
  'Thumbs.db',
  `Notes ${PLAN_ID}.md`,
];
const FILES: Files = Object.fromEntries(
  [...PAGE_FILES, ...OTHER_FILES].map((name) => [
    name,
    name === TASKS_CSV ? 'Name\n' : name === HOME ? '<title>Home</title>' : '<title>Plan</title>',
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
  vi.mocked(readFileSync).mockClear();
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(['duplicate-titles', ...args], {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  if (args.includes('--json')) {
    expect(JSON.parse(stdout)).toHaveProperty('duplicateTitles');
  } else {
    expect(stdout).toMatch(/Duplicate titles: 1\nPages: {8}3 \(including database rows\)\n$/);
  }
  return vi.mocked(readFileSync).mock.calls.map(([path]) => relative(parent, String(path)));
}

it('reads each listed page once and nothing else, in text and JSON order', () => {
  const expected = PAGE_FILES.map((name) => `export/${name}`).sort();
  const textReads = filesReadFor(folder);

  expect(textReads).toEqual(expected);
  expect(new Set(textReads).size).toBe(PAGE_FILES.length);
  expect(filesReadFor(folder, '--json')).toEqual(textReads);
});

it('reads a ZIP once and nothing else, in text and JSON order', () => {
  const textReads = filesReadFor(zip);

  expect(textReads).toEqual(['export.zip']);
  expect(filesReadFor(zip, '--json')).toEqual(textReads);
});

it('reads a ZIP with a part once and nothing else, in text and JSON order', () => {
  const textReads = filesReadFor(part);

  expect(textReads).toEqual(['part.zip']);
  expect(filesReadFor(part, '--json')).toEqual(textReads);
});
