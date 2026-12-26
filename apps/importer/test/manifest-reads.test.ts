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
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const HOME = `Home ${HOME_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}`;
const PART = 'Export-1-Part-1.zip';
const ROW_PAGE =
  '<title>Call</title><table class="properties"><tbody><tr class="property-row property-row-select"><th>Status</th><td>Open</td></tr></tbody></table>';

const FILES: Readonly<Record<string, string>> = {
  [HOME]: '<title>Home</title><p>Welcome</p>',
  'index.html': '<title>Index</title>',
  'data.csv': 'Name\nA\n',
  [`${TASKS}.csv`]: 'Name,Status\nCall,Open\n',
  [`${TASKS}_all.csv`]: 'Name,Status\nCall,Open\n',
  [`${TASKS}.html`]: '<title>Tasks</title>',
  [`${TASKS}/${CALL}`]: ROW_PAGE,
  'Home/picture.png': 'secret',
  [`__MACOSX/${HOME}`]: 'secret',
  [PART]: 'secret',
};

let parent = '';
let folder = '';
let zip = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-reads-'));
  folder = join(parent, 'export');
  zip = join(parent, 'export.zip');
  for (const [name, content] of Object.entries(FILES)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const zipFiles = Object.fromEntries(Object.entries(FILES).filter(([name]) => name !== PART));
  writeFileSync(zip, buildZip(entriesOf(zipFiles)));
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  rmSync(parent, { recursive: true });
});

function filesReadFor(...args: string[]): string[] {
  let stderr = '';
  const exitCode = runCli(['manifest', ...args], {
    stdout: { write: () => true },
    stderr: { write: (text) => (stderr += text) },
  });

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  const files = vi.mocked(readFileSync).mock.calls.map(([path]) => relative(parent, String(path)));
  return [...new Set(files)].sort();
}

it.each([[[]], [['--json']]])(
  'manifest reads each page and the chosen database CSV, and nothing else %j',
  (flags) => {
    expect(filesReadFor(folder, ...flags)).toEqual(
      [HOME, `${TASKS}_all.csv`, `${TASKS}/${CALL}`].map((name) => `export/${name}`).sort(),
    );
  },
);

it.each([[[]], [['--json']]])('manifest reads a ZIP once and nothing else %j', (flags) => {
  expect(filesReadFor(zip, ...flags)).toEqual(['export.zip']);
  expect(vi.mocked(readFileSync).mock.calls).toHaveLength(1);
});
