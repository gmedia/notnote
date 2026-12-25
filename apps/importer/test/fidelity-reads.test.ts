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
const CALL = 'Call 11112222333344445555666677778888.html';
const TASKS = 'Tasks aaaabbbbccccddddeeeeffff00001111';
const ROW_PAGE = `Tasks/${CALL}`;
const CONTENT =
  '<title>Name</title><div class="page-body">' +
  '<p id="11111111-1111-1111-1111-111111111111">Note</p></div>';

const CSV_FILES = [`${TASKS}.csv`, `${TASKS}_all.csv`];
const PAGES = [HOME, 'index.html', `${TASKS}.html`, ROW_PAGE, `Home/${CALL}`, `Home/Tasks/${CALL}`];
const OTHER_FILES = [
  'data.csv',
  '11112222333344445555666677778888.html',
  'Home/index.html',
  'Home/picture.png',
  `__MACOSX/${HOME}`,
];
const FILES = [...CSV_FILES, ...PAGES, ...OTHER_FILES];
const FLAGS = [[[]], [['--json']], [['--check']], [['--json', '--check']]];

let parent = '';
let folder = '';
let zip = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-reads-'));
  folder = join(parent, 'export');
  zip = join(parent, 'export.zip');
  for (const name of FILES) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, CONTENT);
  }
  writeFileSync(zip, buildZip(entriesOf(Object.fromEntries(FILES.map((name) => [name, CONTENT])))));
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  rmSync(parent, { recursive: true });
});

function filesReadFor(...args: string[]): string[] {
  let stderr = '';
  const exitCode = runCli(['fidelity', ...args], {
    stdout: { write: () => true },
    stderr: { write: (text) => (stderr += text) },
  });

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  return vi
    .mocked(readFileSync)
    .mock.calls.map(([path]) => relative(parent, String(path)))
    .sort();
}

function inFolder(names: readonly string[]): string[] {
  return names.map((name) => `export/${name}`).sort();
}

it.each(FLAGS)(
  'fidelity reads each page, sitemap and counted CSV once, each row page twice and nothing else %j',
  (flags) => {
    expect(filesReadFor(folder, ...flags)).toEqual(
      inFolder([...PAGES, `${TASKS}_all.csv`, ROW_PAGE]),
    );
  },
);

it.each(FLAGS)(
  'fidelity reads each page and sitemap once and nothing else without a database %j',
  (flags) => {
    for (const name of CSV_FILES) {
      rmSync(join(folder, name));
    }

    expect(filesReadFor(folder, ...flags)).toEqual(inFolder(PAGES));
  },
);

it.each(FLAGS)('fidelity reads a ZIP once and nothing else %j', (flags) => {
  expect(filesReadFor(zip, ...flags)).toEqual(['export.zip']);
});
