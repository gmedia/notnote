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
const PLAN = 'Plan 99998888777766665555444433332222.html';
const TASKS = 'Tasks aaaabbbbccccddddeeeeffff00001111';

const OTHER_FILES = [
  'index.html',
  'data.csv',
  '11112222333344445555666677778888.html',
  `${TASKS}.csv`,
  `${TASKS}_all.csv`,
  `${TASKS}.html`,
  'Home/picture.png',
  `__MACOSX/${HOME}`,
];
const OLD_PAGES = [HOME, `Home/${CALL}`, `Home/Tasks/${CALL}`];
const NEW_PAGES = [HOME, `Home/${CALL}`, PLAN];

let parent = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-reads-'));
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
  writeFileSync(join(parent, `${name}.zip`), buildZip(entriesOf(Object.fromEntries(files))));
}

function filesReadFor(oldName: string, newName: string, flags: readonly string[]): string[] {
  let stderr = '';
  const exitCode = runCli(['compare', join(parent, oldName), join(parent, newName), ...flags], {
    stdout: { write: () => true },
    stderr: { write: (text) => (stderr += text) },
  });

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  return vi.mocked(readFileSync).mock.calls.map(([path]) => relative(parent, String(path)));
}

function inFolder(name: string, pages: readonly string[]): string[] {
  return pages.map((page) => `${name}/${page}`).sort();
}

it.each([[[]], [['--json']]])(
  'compare reads each listed page once per export, the old export first %j',
  (flags) => {
    expect(filesReadFor('old', 'new', flags)).toEqual([
      ...inFolder('old', OLD_PAGES),
      ...inFolder('new', NEW_PAGES),
    ]);
  },
);

it.each([[[]], [['--json']]])('compare reads each ZIP once and nothing else %j', (flags) => {
  expect(filesReadFor('old.zip', 'new.zip', flags)).toEqual(['old.zip', 'new.zip']);
});
