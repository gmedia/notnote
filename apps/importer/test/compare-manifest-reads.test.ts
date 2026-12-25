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

const HOME = 'Home 0123456789abcdef0123456789abcdef.html';
const TASKS = 'Tasks aaaabbbbccccddddeeeeffff00001111.csv';
const FILES: Files = {
  [HOME]: '<title>Home</title>',
  [TASKS]: 'Name\n',
  'index.html': 'sitemap',
  'manifest.json': 'attachment',
  'Home/photo.png': 'attachment',
};
const MANIFEST = JSON.stringify({ pages: [], databases: [] });

let parent = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-reads-'));
  for (const [name, content] of Object.entries(FILES)) {
    const path = join(parent, 'export', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  writeFileSync(join(parent, 'export.zip'), buildZip(entriesOf(FILES)));
  writeFileSync(join(parent, 'old.json'), MANIFEST);
  writeFileSync(join(parent, 'new.json'), MANIFEST);
  writeFileSync(join(parent, 'bad.json'), '{}');
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  rmSync(parent, { recursive: true });
});

function readsFor(oldName: string, newName: string, flags: readonly string[]) {
  const exitCode = runCli(
    ['compare-manifest', join(parent, oldName), join(parent, newName), ...flags],
    { stdout: { write: () => true }, stderr: { write: () => true } },
  );
  const files = vi.mocked(readFileSync).mock.calls.map(([path]) => relative(parent, String(path)));
  return { exitCode, files };
}

const FLAGS = [[[]], [['--json']]];

it.each(FLAGS)('reads each manifest once, the old one first %j', (flags) => {
  expect(readsFor('old.json', 'new.json', flags)).toEqual({
    exitCode: 0,
    files: ['old.json', 'new.json'],
  });
});

it.each(FLAGS)('reads a manifest once and only pages and databases of a folder %j', (flags) => {
  const { exitCode, files } = readsFor('old.json', 'export', flags);

  expect(exitCode).toBe(0);
  expect(files[0]).toBe('old.json');
  expect(files.filter((file) => file === 'old.json')).toHaveLength(1);
  expect([...new Set(files)].sort()).toEqual([`export/${HOME}`, `export/${TASKS}`, 'old.json']);
});

it.each(FLAGS)('reads a ZIP and a manifest once each %j', (flags) => {
  expect(readsFor('export.zip', 'new.json', flags)).toEqual({
    exitCode: 0,
    files: ['export.zip', 'new.json'],
  });
});

it.each(FLAGS)('does not read the new side if the old one is bad %j', (flags) => {
  expect(readsFor('bad.json', 'new.json', flags)).toEqual({ exitCode: 1, files: ['bad.json'] });
});
