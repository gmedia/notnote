import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import { listChecksums } from '../src/checksums';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: vi.fn(fs.openSync),
    readSync: vi.fn(fs.readSync),
    closeSync: vi.fn(fs.closeSync),
    readFileSync: vi.fn(fs.readFileSync),
  };
});

const MAX_PIECE_SIZE = 2 ** 20;
const LARGE_SIZE = 2 * MAX_PIECE_SIZE + 17;
const LARGE = 'Home/large.bin';
const HOME = 'Home 0123456789abcdef0123456789abcdef.html';
const TASKS_ID = '1123456789abcdef0123456789abcdef';

const ATTACHMENTS = ['Home/a.txt', LARGE, 'Home/sub/photo.png'];
const CONTENT_OF: Readonly<Record<string, Buffer>> = {
  'Home/a.txt': Buffer.from('alpha body', 'utf8'),
  [LARGE]: Buffer.alloc(LARGE_SIZE, 'x'),
  'Home/sub/photo.png': Buffer.from('png bytes', 'utf8'),
};

let parent = '';
let folder = '';
let listPath = '';
let jsonListPath = '';
let listedCount = 0;

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-verify-reads-'));
  folder = join(parent, 'export');
  mkdirSync(folder);
  const files: Record<string, string | Buffer> = {
    ...CONTENT_OF,
    [HOME]: '<title>Home</title>',
    'index.html': '<html>top</html>',
    [`Tasks ${TASKS_ID}.csv`]: 'Name\nA\n',
    '.DS_Store': 'metadata',
    '__MACOSX/photo.png': 'resource fork',
    'Export-1-Part-1.zip': 'leftover part bytes',
  };
  for (const [name, content] of Object.entries(files)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  const entries = listChecksums(folder, { asTextList: false });
  listedCount = entries.length;
  listPath = join(parent, 'saved.txt');
  jsonListPath = join(parent, 'saved.json');
  writeFileSync(
    listPath,
    entries.map(({ path, sha256 }) => `${sha256}  ${path}`).join('\n') + '\n',
  );
  writeFileSync(jsonListPath, JSON.stringify({ checksums: entries }, null, 2) + '\n');

  clearMocks();
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

function clearMocks(): void {
  for (const mock of [openSync, readSync, closeSync, readFileSync]) {
    vi.mocked(mock).mockClear();
  }
}

function run(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

function openedFiles(): string[] {
  return vi.mocked(openSync).mock.calls.map(([path]) => relative(folder, String(path)));
}

function openedDescriptors(): unknown[] {
  return vi.mocked(openSync).mock.results.map(({ value }) => value);
}

function closedDescriptors(): unknown[] {
  return vi.mocked(closeSync).mock.calls.map(([descriptor]) => descriptor);
}

function summaryText(matched: number, unlisted = 0): string {
  return (
    `Matched:      ${matched}\n` +
    'Changed:      0\n' +
    'Missing:      0\n' +
    `Unlisted:     ${unlisted}\n`
  );
}

it('opens and closes each attachment once in the same order for text and --json and reads list once', () => {
  expect(run('verify-checksums', folder, listPath)).toEqual({
    exitCode: 0,
    stdout: summaryText(listedCount),
    stderr: '',
  });
  const textOrder = openedFiles();

  clearMocks();
  expect(run('verify-checksums', folder, listPath, '--json')).toEqual({
    exitCode: 0,
    stdout:
      JSON.stringify({ matched: listedCount, listed: listedCount, mismatches: [] }, null, 2) + '\n',
    stderr: '',
  });
  const jsonOrder = openedFiles();

  expect(textOrder).toEqual(ATTACHMENTS);
  expect(jsonOrder).toEqual(textOrder);
  expect(closedDescriptors()).toEqual(openedDescriptors());
  expect(openedDescriptors()).toHaveLength(ATTACHMENTS.length);

  const pieces = vi.mocked(readSync).mock.calls.map(([, buffer]) => buffer.byteLength);
  const bytesRead = vi
    .mocked(readSync)
    .mock.results.reduce((total, { value }) => total + Number(value), 0);
  const expectedBytes = Object.values(CONTENT_OF).reduce(
    (total, buffer) => total + buffer.length,
    0,
  );
  expect(Math.max(...pieces)).toBeLessThanOrEqual(MAX_PIECE_SIZE);
  expect(bytesRead).toBe(expectedBytes);

  const readFilePaths = vi.mocked(readFileSync).mock.calls.map(([path]) => String(path));
  expect(readFilePaths).toEqual([listPath]);
});

it('reads a .json list once via readFileSync and never opens it via openSync', () => {
  expect(run('verify-checksums', '--json', folder, jsonListPath)).toEqual({
    exitCode: 0,
    stdout:
      JSON.stringify({ matched: listedCount, listed: listedCount, mismatches: [] }, null, 2) + '\n',
    stderr: '',
  });

  expect(openedFiles()).toEqual(ATTACHMENTS);
  expect(closedDescriptors()).toEqual(openedDescriptors());
  const readFilePaths = vi.mocked(readFileSync).mock.calls.map(([path]) => String(path));
  expect(readFilePaths).toEqual([jsonListPath]);
});

it('reads an invalid list once after hashing attachments and prints no content from it', () => {
  writeFileSync(listPath, 'not a checksum list at all\n');
  const expected = {
    exitCode: 1,
    stdout: '',
    stderr: `Cannot read ${listPath}: it is not a checksums list, save one with checksums or checksums --json\n`,
  };

  expect(run('verify-checksums', folder, listPath)).toEqual(expected);
  expect(openedFiles()).toEqual(ATTACHMENTS);
  expect(closedDescriptors()).toEqual(openedDescriptors());
  expect(vi.mocked(readFileSync).mock.calls.map(([path]) => String(path))).toEqual([listPath]);
});

it.each([[[]], [['--json']]])(
  'closes fd on EIO, stops before later attachments and never reads the list with %j',
  (options) => {
    vi.mocked(readSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('made up'), { code: 'EIO' });
    });

    expect(run('verify-checksums', folder, listPath, ...options)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Cannot read ${ATTACHMENTS[0]}: EIO\n`,
    });
    expect(openedFiles()).toEqual(ATTACHMENTS.slice(0, 1));
    expect(closedDescriptors()).toEqual(openedDescriptors());
    expect(openedDescriptors()).toHaveLength(1);
    expect(readFileSync).not.toHaveBeenCalled();
  },
);

it('never opens ../outside or absolute sentinel list paths and reports them missing without leaking content', () => {
  const sentinelPath = join(parent, 'sentinel-secret.txt');
  const sentinelContent = Buffer.from('SECRET sentinel file body');
  writeFileSync(sentinelPath, sentinelContent);
  const sentinelSha = createHash('sha256').update(sentinelContent).digest('hex');
  const outsideRelative = `../${'sentinel-secret.txt'}`;

  const realEntries = listChecksums(folder, { asTextList: false });
  writeFileSync(
    jsonListPath,
    JSON.stringify({
      checksums: [
        ...realEntries,
        { path: outsideRelative, sha256: sentinelSha },
        { path: sentinelPath, sha256: sentinelSha },
      ],
    }),
  );
  clearMocks();

  const result = run('verify-checksums', folder, jsonListPath);
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toBe('');
  expect(result.stdout).toContain(`Missing: ${outsideRelative} (expected: ${sentinelSha})\n`);
  expect(result.stdout).toContain(`Missing: ${sentinelPath} (expected: ${sentinelSha})\n`);
  expect(
    result.stdout.endsWith(summaryText(listedCount).replace('Missing:      0', 'Missing:      2')),
  ).toBe(true);
  expect(result.stdout).not.toContain('SECRET');
  expect(openedFiles().toSorted()).toEqual(ATTACHMENTS.toSorted());
  expect(openedFiles().join(' ')).not.toContain('sentinel');
  expect(vi.mocked(readFileSync).mock.calls.map(([path]) => String(path))).toEqual([jsonListPath]);
  expect(closedDescriptors()).toEqual(openedDescriptors());

  clearMocks();
  const jsonResult = run('verify-checksums', folder, jsonListPath, '--json');
  expect(jsonResult.exitCode).toBe(2);
  expect(jsonResult.stderr).toBe('');
  expect(jsonResult.stdout).not.toContain('SECRET');
  expect(openedFiles()).toEqual(ATTACHMENTS);
  expect(vi.mocked(readFileSync).mock.calls.map(([path]) => String(path))).toEqual([jsonListPath]);
});
