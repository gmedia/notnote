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
const TASKS = 'Tasks aaaabbbbccccddddeeeeffff00001111';
const PROJECTS = 'Projects 99998888777766665555444433332222';
const NOTES = 'Notes 0000111122223333444455556666777f';
const WORK_ID = '11112222333344445555666677778888';
const PRIVATE_ID = 'fedcba9876543210fedcba9876543210';

const FILES = [
  HOME,
  'data.csv',
  `${TASKS}.csv`,
  `${TASKS}_all.csv`,
  `Home/${TASKS}.csv`,
  `${PROJECTS}.csv`,
  `${PROJECTS}_Work ${WORK_ID}.csv`,
  `${PROJECTS}_Work ${WORK_ID}_all.csv`,
  `${PROJECTS}_Private ${PRIVATE_ID}.csv`,
  `${NOTES}.csv`,
  `${NOTES}_Work ${WORK_ID}.csv`,
  `__MACOSX/${TASKS}_all.csv`,
];

let folder = '';

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'notnote-reads-'));
  for (const name of FILES) {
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

it.each(['databases', 'properties'])(
  '%s reads each counted CSV once and nothing else',
  (command) => {
    expect(filesReadBy(command)).toEqual(
      [
        `${TASKS}_all.csv`,
        `${PROJECTS}_Work ${WORK_ID}_all.csv`,
        `${PROJECTS}_Private ${PRIVATE_ID}.csv`,
        `${NOTES}.csv`,
      ].sort(),
    );
  },
);

it('guard: inspect reads the page and no CSV', () => {
  expect(filesReadBy('inspect')).toEqual([HOME]);
});
