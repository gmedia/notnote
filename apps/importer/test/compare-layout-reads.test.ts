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
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const CALL_ID = '0000111122223333444455556666777f';
const TASKS = `Tasks ${TASKS_ID}.csv`;
const ROW_PAGE = `Tasks ${TASKS_ID}/Call ${CALL_ID}.html`;

const OTHER_FILES = [
  'index.html',
  'data.csv',
  `Tasks ${TASKS_ID}.html`,
  'Home/picture.png',
  `.DS_Store`,
  'Thumbs.db',
  `__MACOSX/${HOME}`,
];

const READ_PAGES = [TASKS, ROW_PAGE];

let parent = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-reads-'));
  writeExport('old');
  writeExport('new');
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  rmSync(parent, { recursive: true });
});

function writeExport(name: string): void {
  const files: [string, string][] = [
    [HOME, `<title>${name}</title>`],
    [TASKS, 'Name,Status\nCall,Open\n'],
    [
      ROW_PAGE,
      '<title>Call</title><table class="properties"><tbody>' +
        '<tr class="property-row property-row-select"><th>Status</th><td>Open</td></tr>' +
        '</tbody></table>',
    ],
    ...OTHER_FILES.map((file): [string, string] => [file, 'ignored']),
  ];
  for (const [file, content] of files) {
    const path = join(parent, name, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  writeFileSync(join(parent, name, 'Export-1-Part-1.zip'), 'ignored');
  writeFileSync(join(parent, `${name}.zip`), buildZip(entriesOf(Object.fromEntries(files))));
}

function filesReadFor(oldName: string, newName: string, flags: readonly string[]): string[] {
  let stderr = '';
  const exitCode = runCli(
    ['compare-layout', join(parent, oldName), join(parent, newName), ...flags],
    {
      stdout: { write: () => true },
      stderr: { write: (text) => (stderr += text) },
    },
  );

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  return vi.mocked(readFileSync).mock.calls.map(([path]) => relative(parent, String(path)));
}

it.each([[[]], [['--json']]])(
  'compare-layout reads only the chosen CSVs and row pages once, old then new %j',
  (flags) => {
    expect(filesReadFor('old', 'new', flags)).toEqual([
      ...READ_PAGES.map((file) => `old/${file}`),
      ...READ_PAGES.map((file) => `new/${file}`),
    ]);
  },
);

it.each([[[]], [['--json']]])('compare-layout reads each ZIP once and nothing else %j', (flags) => {
  expect(filesReadFor('old.zip', 'new.zip', flags)).toEqual(['old.zip', 'new.zip']);
});
