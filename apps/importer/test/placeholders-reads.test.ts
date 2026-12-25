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
const PART = 'Export-1-Part-1.zip';
const CONTENT =
  '<title>Name</title><div class="page-body">' +
  '<div id="11111111-1111-1111-1111-111111111111" class="new-widget"></div></div>';

const PAGE_FILES = [HOME, `Home/${CALL}`, `Home/Tasks/${CALL}`];
const OTHER_FILES = [
  'index.html',
  'data.csv',
  '11112222333344445555666677778888.html',
  `${TASKS}.csv`,
  `${TASKS}_all.csv`,
  `${TASKS}.html`,
  'Home/picture.png',
  `Home/${PART}`,
  `__MACOSX/${HOME}`,
];
const FILES = Object.fromEntries([...PAGE_FILES, ...OTHER_FILES].map((name) => [name, CONTENT]));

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
  const exitCode = runCli(['placeholders', ...args], {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  if (args.includes('--json')) {
    expect(JSON.parse(stdout).placeholders).toHaveLength(PAGE_FILES.length);
  } else {
    expect(stdout).toMatch(/\n\nPlaceholders: 3\nPages: {8}3 of 3\n$/);
  }
  return vi
    .mocked(readFileSync)
    .mock.calls.map(([path]) => relative(parent, String(path)))
    .sort();
}

it.each([[[]], [['--json']]])('placeholders reads each page once and nothing else %j', (flags) => {
  expect(filesReadFor(folder, ...flags)).toEqual(PAGE_FILES.map((name) => `export/${name}`).sort());
});

it.each([[[]], [['--json']]])('placeholders reads a ZIP once and nothing else %j', (flags) => {
  expect(filesReadFor(zip, ...flags)).toEqual(['export.zip']);
});

it.each([[[]], [['--json']]])(
  'placeholders reads a ZIP with a part once and nothing else %j',
  (flags) => {
    expect(filesReadFor(part, ...flags)).toEqual(['part.zip']);
  },
);
