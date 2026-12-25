import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import { buildZip, entriesOf, type Files } from './zip-helpers';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    statSync: vi.fn(fs.statSync),
    lstatSync: vi.fn(fs.lstatSync),
    readFileSync: vi.fn(fs.readFileSync),
  };
});

const H = 'Home 11111111111111111111111111111111.html';
const P1 = 'sub/Page One 22222222222222222222222222222222.html';
const P2 = 'sub/Page Two 33333333333333333333333333333333.html';
const SHARED_SOURCE = `Shared 44444444444444444444444444444444.html`;
const EXTRA_TARGET = 'sub/shared-target.html';
const UNLINKED = 'unlinked.html';
const PART = 'Export-1-Part-1.zip';
const DB_ID = '55555555555555555555555555555555';
const MAC_HTML = `__MACOSX/Home 66666666666666666666666666666666.html`;

const FILES: Files = {
  [H]:
    `<a href="#selfMissing">self</a>` +
    `<a href="${SHARED_SOURCE}#sharedMiss">shared source</a>` +
    `<a href="${SHARED_SOURCE}#sharedMiss">shared source again</a>` +
    `<a href="sub/shared-target.html#extraMiss">extra</a>` +
    `<a href="photo.png#x">png</a>`,
  [P1]:
    `<a href="../missing-other.html#notFound">missing</a>` +
    `<a href="shared-target.html#extraMiss">extra</a>` +
    `<a href="../${encodeURIComponent(SHARED_SOURCE)}#p1Only">shared source p1</a>`,
  [P2]: `<a href="../${encodeURIComponent(SHARED_SOURCE)}#sharedMiss">shared source</a>`,
  [SHARED_SOURCE]: '<p id="ok"></p><a href="#selfOk"></a>',
  [EXTRA_TARGET]: '<p>extra</p>',
  [UNLINKED]: '<a href="#neverRead">unlinked</a>',
  'notes.txt': 'note',
  [`Photo ${DB_ID}.csv`]: 'Name\n',
  [`Photo ${DB_ID}.html`]: '<a href="#dbBroken">db</a>',
  'index.html': '<a href="#indexBroken">index</a>',
  'photo.png': 'png-bytes',
  [MAC_HTML]: '<a href="#macBroken">mac</a>',
};

let parent = '';
let folder = '';
let zip = '';
let partZipStored = '';
let partZipDeflated = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-broken-anchors-reads-'));
  folder = join(parent, 'export');
  zip = join(parent, 'export.zip');
  partZipStored = join(parent, 'part-stored.zip');
  partZipDeflated = join(parent, 'part-deflated.zip');

  for (const [name, content] of Object.entries(FILES)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  const partInner = buildZip(entriesOf(FILES));
  writeFileSync(zip, buildZip(entriesOf(FILES)));
  writeFileSync(partZipStored, buildZip([{ name: PART, content: partInner, stored: true }]));
  writeFileSync(partZipDeflated, buildZip([{ name: PART, content: partInner }]));
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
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
  const result = run(...argv);
  expect(result).toMatchObject({ exitCode: 0, stderr: '' });
  const entries = Object.entries(wrapped)
    .flatMap(([name, { mock }]) =>
      mock.calls.map((args, index) => ({
        name,
        args,
        position: mock.invocationCallOrder[index] ?? 0,
      })),
    )
    .sort((a, b) => a.position - b.position)
    .map(({ name, args }) => [name, ...args] as const);
  return { result, entries };
}

function readPaths(entries: readonly (readonly unknown[])[]) {
  return entries.filter(([name]) => name === 'readFileSync').map(([, path]) => String(path));
}

describe('broken-anchors read counts and sequences', () => {
  it('reads each source once, shared targets at most once and nothing else in a folder', () => {
    const text = callsOf('broken-anchors', folder);
    const json = callsOf('broken-anchors', folder, '--json');
    const jsonFirst = callsOf('broken-anchors', '--json', folder);

    expect(json.entries).toEqual(text.entries);
    expect(jsonFirst.entries).toEqual(text.entries);
    expect(JSON.parse(json.result.stdout)).toEqual(
      JSON.parse(run('broken-anchors', folder, '--json').stdout),
    );

    const reads = readPaths(text.entries).map((path) => path.slice(`${folder}/`.length));
    const countOf = (name: string) => reads.filter((read) => read === name).length;

    expect(countOf(H)).toBe(1);
    expect(countOf(P1)).toBe(1);
    expect(countOf(P2)).toBe(1);
    expect(countOf(SHARED_SOURCE)).toBe(1);
    expect(countOf(EXTRA_TARGET)).toBe(1);
    expect(countOf(UNLINKED)).toBe(0);
    expect(countOf('index.html')).toBe(0);
    expect(countOf('photo.png')).toBe(0);
    expect(countOf(`Photo ${DB_ID}.html`)).toBe(0);
    expect(countOf(MAC_HTML)).toBe(0);

    const sourceOrder = reads.filter((name) => [H, P1, P2, SHARED_SOURCE].includes(name));
    expect(sourceOrder).toEqual([H, SHARED_SOURCE, P1, P2]);

    for (const path of readPaths(text.entries)) {
      expect(path.startsWith(`${folder}/`)).toBe(true);
    }
  });

  it('reads plain ZIP archive once on disk for both text and JSON', () => {
    const text = callsOf('broken-anchors', zip);
    const json = callsOf('broken-anchors', zip, '--json');
    expect(readPaths(text.entries)).toEqual([zip]);
    expect(readPaths(json.entries)).toEqual([zip]);
    expect(json.entries).toEqual(text.entries);
    expect(text.result.stdout).toContain('Broken anchor:');
  });

  it('reads part-ZIP outer archive once on disk for both text and JSON', () => {
    for (const outer of [partZipStored, partZipDeflated]) {
      const text = callsOf('broken-anchors', outer);
      const json = callsOf('broken-anchors', outer, '--json');
      expect(readPaths(text.entries)).toEqual([outer]);
      expect(readPaths(json.entries)).toEqual([outer]);
      expect(json.entries).toEqual(text.entries);
      expect(text.result.stdout).toContain(`Broken anchor: ${PART}/`);
      const parsed = JSON.parse(json.result.stdout);
      for (const entry of parsed.broken) {
        expect(entry.page.startsWith(`${PART}/`)).toBe(true);
        expect(entry.target.startsWith(`${PART}/`)).toBe(true);
      }
    }
  });

  it('reads source page first before any non-source target', () => {
    const singleDir = join(parent, 'only-source');
    mkdirSync(singleDir);
    writeFileSync(join(singleDir, H), '<a href="other.html#missing">x</a>');
    writeFileSync(join(singleDir, 'other.html'), '<p>x</p>');

    const text = callsOf('broken-anchors', singleDir);
    const reads = readPaths(text.entries);
    expect(reads).toEqual([join(singleDir, H), join(singleDir, 'other.html')]);
  });

  it('never reads a target linked only with top fragments in folder and ZIP', () => {
    const singleDir = join(parent, 'top-only');
    mkdirSync(singleDir);
    writeFileSync(
      join(singleDir, H),
      '<a href="other.html#top">a</a><a href="other.html#TOP">b</a>',
    );
    writeFileSync(join(singleDir, 'other.html'), '<p>unread</p>');

    for (const args of [
      ['broken-anchors', singleDir],
      ['broken-anchors', singleDir, '--json'],
    ]) {
      const { entries, result } = callsOf(...args);
      expect(readPaths(entries)).toEqual([join(singleDir, H)]);
      expect(JSON.parse(run('broken-anchors', singleDir, '--json').stdout)).toEqual({
        pages: 1,
        links: 2,
        broken: [],
      });
      expect(result.exitCode).toBe(0);
    }

    const topZip = join(parent, 'top-only.zip');
    writeFileSync(
      topZip,
      buildZip([
        { name: H, content: '<a href="other.html#top">a</a><a href="other.html#Top">b</a>' },
        { name: 'other.html', content: '<p>unread</p>', checksum: 123 },
      ]),
    );
    const zipRun = callsOf('broken-anchors', topZip);
    expect(readPaths(zipRun.entries)).toEqual([topZip]);
    expect(zipRun.result.stdout).toBe('Pages:        1\nLinks:        2\nBroken:       0\n');
  });

  it('rejects a ZIP of 2 GiB or more before calling readFileSync on it', () => {
    const hugeZip = join(parent, 'huge.zip');
    closeSync(openSync(hugeZip, 'w'));
    truncateSync(hugeZip, 2 ** 31);

    for (const args of [
      ['broken-anchors', hugeZip],
      ['broken-anchors', hugeZip, '--json'],
    ]) {
      vi.mocked(statSync).mockClear();
      vi.mocked(lstatSync).mockClear();
      vi.mocked(readFileSync).mockClear();
      expect(run(...args)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `Cannot inspect ${hugeZip}: it is 2 GiB or larger, unzip it and its parts into one folder and inspect that\n`,
      });
      expect(vi.mocked(readFileSync).mock.calls).toEqual([]);
    }
  });
});
