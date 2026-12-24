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
const CALL = 'Call 11112222333344445555666677778888.html';
const TASKS = 'Tasks aaaabbbbccccddddeeeeffff00001111';

const FILES = [
  HOME,
  'index.html',
  'data.csv',
  '11112222333344445555666677778888.html',
  `${TASKS}.csv`,
  `${TASKS}_all.csv`,
  `${TASKS}.html`,
  `Home/${CALL}`,
  `Home/Tasks/${CALL}`,
  'Home/picture.png',
  `__MACOSX/${HOME}`,
];

let folder = '';

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'notnote-reads-'));
  for (const name of FILES) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '<title>Name</title>');
  }
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  rmSync(folder, { recursive: true });
});

it('pages reads each listed page once and nothing else', () => {
  const output = { write: () => true };

  expect(runCli(['pages', folder], { stdout: output, stderr: output })).toBe(0);
  expect(
    vi
      .mocked(readFileSync)
      .mock.calls.map(([path]) => relative(folder, String(path)))
      .sort(),
  ).toEqual([HOME, `Home/${CALL}`, `Home/Tasks/${CALL}`].sort());
});
