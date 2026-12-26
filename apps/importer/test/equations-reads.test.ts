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
const CALL_ID = '11112222333344445555666677778888';
const ROW_ID = '99998888777766665555444433332222';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const UPPER_ID = '0000111122223333444455556666777f';
const EMPTY_ID = 'bbbbbbbbccccdddd0000111122223333';
const PART = 'Export-1-Part-1.zip';
const HOME = `Home ${HOME_ID}.html`;
const CALL = `Home/Tasks/Call ${CALL_ID}.html`;
const ROW = `Tasks/Row ${ROW_ID}.html`;
const UPPER = `Upper ${UPPER_ID}.HTML`;
const EMPTY = `Empty ${EMPTY_ID}.html`;
const TASKS_CSV = `Tasks ${TASKS_ID}.csv`;
const TASKS_HTML = `Tasks ${TASKS_ID}.html`;

const PAGE_FILES = [HOME, CALL, ROW, UPPER, EMPTY];
const EQUATION_PAGES = 4;
const OTHER_FILES = [
  'index.html',
  'data.csv',
  TASKS_CSV,
  TASKS_HTML,
  'Home/picture.png',
  `Home/${PART}`,
  `__MACOSX/${HOME}`,
  '.DS_Store',
  'Thumbs.db',
  `Notes ${HOME_ID}.md`,
  'Home/NotAPage.html',
];
const DECOY = '<figure class="equation"><annotation>DECOY</annotation></figure>';
const REAL_BLOCK = (latex: string) =>
  `<figure class="equation"><annotation>${latex}</annotation></figure>`;
const FILES: Files = Object.fromEntries(
  [...PAGE_FILES, ...OTHER_FILES].map((name) => [
    name,
    name === TASKS_CSV
      ? 'Name\n'
      : name === HOME
        ? `<title>Home</title>${REAL_BLOCK('h')}`
        : name === CALL
          ? `<title>Call</title><span class="notion-text-equation-token"><annotation>c</annotation></span>`
          : name === ROW
            ? `<title>Row</title>${REAL_BLOCK('r')}`
            : name === UPPER
              ? `<title>Upper</title>${REAL_BLOCK('u')}`
              : name === EMPTY
                ? '<title>Empty</title><p>no equations</p>'
                : DECOY,
  ]),
);

let parent = '';
let folder = '';
let zip = '';
let part = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-equations-reads-'));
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
  const exitCode = runCli(['equations', ...args], {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  expect(stdout).not.toContain('DECOY');
  if (args.includes('--json')) {
    const parsed = JSON.parse(stdout) as { pages: unknown[] };
    expect(parsed.pages).toHaveLength(EQUATION_PAGES);
  } else {
    expect(stdout).toContain(`Pages:        ${EQUATION_PAGES} of ${PAGE_FILES.length}\n`);
  }
  return vi.mocked(readFileSync).mock.calls.map(([path]) => relative(parent, String(path)));
}

it('reads each findPages page file once (including zero-equation pages) and nothing else, in text and JSON order', () => {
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
