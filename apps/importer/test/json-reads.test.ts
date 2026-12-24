import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import { buildZip, entriesOf, type Files } from './zip-helpers';

const unreadable = vi.hoisted(() => ({ path: '' }));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    statSync: vi.fn(fs.statSync),
    lstatSync: vi.fn(fs.lstatSync),
    readFileSync: vi.fn((...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === unreadable.path) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return fs.readFileSync(...args);
    }),
  };
});

const HOME = 'Home 0123456789abcdef0123456789abcdef.html';
const CALL = 'Home/Tasks/Call 0000111122223333444455556666777f.html';
const MAIL = 'Home/Tasks/Mail 0000111122223333444455556666888f.html';
const TASKS = 'Home/Tasks aaaabbbbccccddddeeeeffff00001111.csv';
const PROJECTS = 'Projects 99998888777766665555444433332222.csv';

const FILES: Files = {
  [HOME]: '<title>Home</title><img src="Home/photo.png">',
  [CALL]: '<title>Call</title>',
  [MAIL]: '<title>Mail</title>',
  [TASKS]: 'Name,Project\nCall,Site\nMail,Site\n',
  [PROJECTS]: 'Name\nSite\n',
  'Home/photo.png': 'image',
  'Home/plan.pdf': 'plan',
  'index.html': '',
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
  writeFileSync(zip, buildZip(entriesOf(FILES)));
});

afterEach(() => {
  unreadable.path = '';
  rmSync(parent, { recursive: true });
});

function run(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

function callsOf(...argv: string[]) {
  const wrapped = {
    statSync: vi.mocked(statSync),
    lstatSync: vi.mocked(lstatSync),
    readFileSync: vi.mocked(readFileSync),
  };
  for (const mocked of Object.values(wrapped)) {
    mocked.mockClear();
  }
  expect(run(...argv)).toMatchObject({ exitCode: 0, stderr: '' });
  return Object.entries(wrapped)
    .flatMap(([name, { mock }]) =>
      mock.calls.map((args, index) => ({
        name,
        args,
        position: mock.invocationCallOrder[index] ?? 0,
      })),
    )
    .sort((a, b) => a.position - b.position)
    .map(({ name, args }) => [name, ...args]);
}

describe('with --json', () => {
  it.each([
    ['inspect', 5],
    ['pages', 4],
    ['databases', 3],
    ['properties', 5],
    ['attachments', 3],
  ])('%s makes the same calls in the same order, for a folder', (command, count) => {
    const calls = callsOf(command, folder);

    expect(calls).toHaveLength(count);
    expect(callsOf(command, folder, '--json')).toEqual(calls);
  });

  it.each(['inspect', 'pages', 'databases', 'properties', 'attachments'])(
    '%s makes the same calls in the same order, for a ZIP',
    (command) => {
      const calls = callsOf(command, zip);

      expect(calls.map(([name]) => name)).toEqual(['statSync', 'readFileSync']);
      expect(callsOf(command, zip, '--json')).toEqual(calls);
    },
  );

  it.each([
    ['inspect', MAIL],
    ['pages', MAIL],
    ['databases', PROJECTS],
    ['properties', PROJECTS],
  ])('%s gives the same error for a file that cannot be read', (command, name) => {
    unreadable.path = `${folder}/${name}`;
    const result = { exitCode: 1, stdout: '', stderr: `Cannot read ${name}: EACCES\n` };

    expect(run(command, folder)).toEqual(result);
    expect(run(command, folder, '--json')).toEqual(result);
    expect(run(command, '--json', folder)).toEqual(result);
  });
});
