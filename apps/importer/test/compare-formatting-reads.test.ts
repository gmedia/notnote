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
const CALL_ID = '11112222333344445555666677778888';
const ROW_ID = '99998888777766665555444433332222';
const UPPER_ID = '0000111122223333444455556666777f';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const PART = 'Export-1-Part-1.zip';
const HOME = `Home ${HOME_ID}.html`;
const NESTED_HOME = `Home/Home ${HOME_ID}.html`;
const CALL = `Home/Tasks/Call ${CALL_ID}.html`;
const ROW = `Tasks/Row ${ROW_ID}.html`;
const UPPER = `Upper ${UPPER_ID}.HTML`;
const TASKS_CSV = `Tasks ${TASKS_ID}.csv`;
const TASKS_HTML = `Tasks ${TASKS_ID}.html`;

const OLD_PAGES = [HOME, NESTED_HOME, CALL, ROW, UPPER];
const NEW_PAGES = [HOME, CALL, ROW, UPPER];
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
  'Home/NotAPage.html',
];

let parent = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-compare-formatting-reads-'));
  writeExport('old', OLD_PAGES);
  writeExport('new', NEW_PAGES);
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  rmSync(parent, { recursive: true });
});

function writeExport(name: string, pages: readonly string[]): void {
  const files = [...pages, ...OTHER_FILES].map((file) => [file, `<title>${name}</title>`]);
  for (const [file = '', content = ''] of files) {
    const path = join(parent, name, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  const entries = entriesOf(Object.fromEntries(files));
  writeFileSync(join(parent, `${name}.zip`), buildZip(entries));
  writeFileSync(
    join(parent, `${name}-part.zip`),
    buildZip([{ name: PART, content: buildZip(entries), stored: true }]),
  );
}

function filesReadFor(oldName: string, newName: string, flags: readonly string[]): string[] {
  vi.mocked(readFileSync).mockClear();
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(
    ['compare-formatting', join(parent, oldName), join(parent, newName), ...flags],
    {
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
    },
  );

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  if (flags.includes('--json')) {
    const parsed = JSON.parse(stdout) as { pages: unknown[]; unchanged: number };
    expect(Array.isArray(parsed.pages)).toBe(true);
  } else {
    expect(stdout).toContain('Unchanged:');
  }
  return vi.mocked(readFileSync).mock.calls.map(([path]) => relative(parent, String(path)));
}

function inFolder(name: string, pages: readonly string[]): string[] {
  return pages.map((page) => `${name}/${page}`).sort();
}

it.each([[[]], [['--json']]])(
  'reads each old page file once, then each new page file once, and nothing else %j',
  (flags) => {
    expect(filesReadFor('old', 'new', flags)).toEqual([
      ...inFolder('old', OLD_PAGES),
      ...inFolder('new', NEW_PAGES),
    ]);
  },
);

it.each([[[]], [['--json']]])('reads each ZIP once per side and nothing else %j', (flags) => {
  expect(filesReadFor('old.zip', 'new.zip', flags)).toEqual(['old.zip', 'new.zip']);
});

it.each([[[]], [['--json']]])(
  'reads each ZIP with a part once per side and nothing else %j',
  (flags) => {
    expect(filesReadFor('old-part.zip', 'new-part.zip', flags)).toEqual([
      'old-part.zip',
      'new-part.zip',
    ]);
  },
);
