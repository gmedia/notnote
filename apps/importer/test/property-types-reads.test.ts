import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';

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

let folder = '';

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'notnote-reads-'));
  for (const name of [...COUNTED_CSV_FILES, ...ROW_PAGES, ...OTHER_FILES]) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'Name\nA\n');
  }
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  rmSync(folder, { recursive: true });
});

function filesReadBy(command: string): string[] {
  const output = { write: () => true };
  expect(runCli([command, folder], { stdout: output, stderr: output })).toBe(0);
  return vi
    .mocked(readFileSync)
    .mock.calls.map(([path]) => relative(folder, String(path)))
    .sort();
}

it('properties reads each counted CSV and each row page once and nothing else', () => {
  expect(filesReadBy('properties')).toEqual([...COUNTED_CSV_FILES, ...ROW_PAGES].sort());
});

it('guard: databases reads each counted CSV once and no page', () => {
  expect(filesReadBy('databases')).toEqual([...COUNTED_CSV_FILES].sort());
});
