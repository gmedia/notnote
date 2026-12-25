import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const PLAN = 'Plan fedcba9876543210fedcba9876543210.html';
const TASKS = 'Tasks aaaabbbbccccddddeeeeffff00001111';
const PART = 'Export-1-Part-1.zip';
const FLAGS = [[[]], [['--json']]];

const SITEMAPS = ['One/index.html', 'Two/index.html'];
const PAGE = `One/${HOME}`;
const OTHER_FILES = [
  PAGE,
  `One/${TASKS}.csv`,
  `One/${TASKS}_all.csv`,
  `One/${TASKS}.html`,
  `One/Tasks/${CALL}`,
  'One/Tasks/index.html',
  'One/picture.png',
  `Two/${CALL}`,
  'Two/sitemap.html',
  '__MACOSX/index.html',
  '.DS_Store',
];
const FILES = Object.fromEntries(
  [...SITEMAPS, ...OTHER_FILES].map((name) => [name, `<a href="${PLAN}">Plan</a>`]),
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
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(['missing-pages', ...args], {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  if (args.includes('--json')) {
    expect(JSON.parse(stdout)).toMatchObject({ sitemap: { total: 1, exported: 0, missing: 1 } });
  } else {
    expect(stdout).toMatch(/\nSitemap: {6}1, 0 exported, 1 missing\n$/);
  }
  return vi
    .mocked(readFileSync)
    .mock.calls.map(([path]) => relative(parent, String(path)))
    .sort();
}

it.each(FLAGS)('missing-pages reads each sitemap once and nothing else %j', (flags) => {
  expect(filesReadFor(folder, ...flags)).toEqual(SITEMAPS.map((name) => `export/${name}`));
});

it.each(FLAGS)('missing-pages does not need to read a page %j', (flags) => {
  chmodSync(join(folder, PAGE), 0);

  expect(filesReadFor(folder, ...flags)).toEqual(SITEMAPS.map((name) => `export/${name}`));
});

it.each(FLAGS)('missing-pages reads a ZIP once and nothing else %j', (flags) => {
  expect(filesReadFor(zip, ...flags)).toEqual(['export.zip']);
});

it.each(FLAGS)('missing-pages reads a ZIP with a part once and nothing else %j', (flags) => {
  expect(filesReadFor(part, ...flags)).toEqual(['part.zip']);
});
