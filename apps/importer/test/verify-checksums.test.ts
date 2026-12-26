import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { listChecksums } from '../src/checksums';
import { buildZip, type ZipEntry } from './zip-helpers';

type Contents = Readonly<Record<string, string | Buffer>>;

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = '1123456789abcdef0123456789abcdef';
const HOME = `Home ${HOME_ID}.html`;
const PART = 'Export-1-Part-1.zip';

const ALPHA = '8ed3f6ad685b959ead7022518e1af76cd816f8e8ec7ccdda1ed4018e8f2223f8';
const IMAGE = '6105d6cc76af400325e94d588ce511be5bfdbb73b437dc51eca43917d7a43e3d';
const CSV = '5be08c9684a1d25efcee09318204824278b08bbfb4aef973ffefd0b9d7478313';
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const OTHER = '0'.repeat(64);

const EXAMPLE: Contents = {
  [HOME]: '<title>Home</title>',
  'Home/notes.txt': 'alpha',
  'Home/photo.png': 'image',
  'Home/extra.csv': 'a,b\n',
};

const SAVED_LINES = [
  `${EMPTY}  Home/missing.pdf`,
  `${'d75851c40d64e9d1cc30d9fe5f74fc5ce3570e8b5a7dffd5f3edaa1dec032cc5'}  Home/photo.png`,
  `${ALPHA}  Home/notes.txt`,
];

const PHOTO_EXPECTED = SAVED_LINES[1]?.slice(0, 64) ?? '';

const EXAMPLE_STDOUT =
  `Changed: Home/photo.png (expected: ${PHOTO_EXPECTED}, actual: ${IMAGE})\n` +
  `Missing: Home/missing.pdf (expected: ${EMPTY})\n` +
  `Unlisted: Home/extra.csv (actual: ${CSV})\n` +
  '\n' +
  'Matched:      1\n' +
  'Changed:      1\n' +
  'Missing:      1\n' +
  'Unlisted:     1\n';

const EXAMPLE_JSON = {
  matched: 1,
  listed: 3,
  mismatches: [
    {
      problem: 'changed',
      path: 'Home/photo.png',
      expected: PHOTO_EXPECTED,
      actual: IMAGE,
    },
    {
      problem: 'missing',
      path: 'Home/missing.pdf',
      expected: EMPTY,
      actual: null,
    },
    {
      problem: 'unlisted',
      path: 'Home/extra.csv',
      expected: null,
      actual: CSV,
    },
  ],
};

const ALL_TRUE_STDOUT =
  'Matched:      3\n' + 'Changed:      0\n' + 'Missing:      0\n' + 'Unlisted:     0\n';
const ALL_TRUE_JSON = JSON.stringify({ matched: 3, listed: 3, mismatches: [] }, null, 2) + '\n';

const NEW_USAGE_SENTENCE =
  'verify-checksums checks an export against a saved checksums list (text from checksums or .json from checksums --json) and exits 0 when every attachment matches and none is unlisted, 2 on a mismatch, and 1 on an error.';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-verify-'));
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
  return join(parent, name);
}

function writeFolder(files: Contents): string {
  const folder = newPath('export');
  mkdirSync(folder, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return folder;
}

function entriesOf(files: Contents): ZipEntry[] {
  return Object.entries(files).map(([name, content]) => ({ name, content }));
}

function writeZip(entries: readonly ZipEntry[]): string {
  const file = newPath('export.zip');
  writeFileSync(file, buildZip(entries));
  return file;
}

function writeZipWithPart(entries: readonly ZipEntry[]): string {
  return writeZip([{ name: PART, content: buildZip(entries), stored: true }]);
}

function writeList(content: string, name = 'saved.txt'): string {
  const file = newPath(name);
  writeFileSync(file, content);
  return file;
}

function run(...argv: string[]): { exitCode: number; stdout: string; stderr: string } {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

function invalidList(listPath: string) {
  return {
    exitCode: 1,
    stdout: '',
    stderr: `Cannot read ${listPath}: it is not a checksums list, save one with checksums or checksums --json\n`,
  };
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) {
    return [[...items]];
  }
  const result: T[][] = [];
  items.forEach((item, index) => {
    const rest = [...items.slice(0, index), ...items.slice(index + 1)];
    for (const tail of permutations(rest)) {
      result.push([item, ...tail]);
    }
  });
  return result;
}

const SHAPES: [string, (files: Contents) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  ['a ZIP with a part', (files) => writeZipWithPart(entriesOf(files))],
];

describe.each(SHAPES)('EXAMPLE verification for %s', (_shape, write) => {
  it('exits 2 with exact text output for every permutation of the saved list', () => {
    const exportPath = write(EXAMPLE);
    for (const order of permutations(SAVED_LINES)) {
      const listPath = writeList(order.join('\n') + '\n');
      expect(run('verify-checksums', exportPath, listPath)).toEqual({
        exitCode: 2,
        stdout: EXAMPLE_STDOUT,
        stderr: '',
      });
    }
  });

  it('exits 2 with exact 2-space JSON for every --json placement and repetition', () => {
    const exportPath = write(EXAMPLE);
    const listPath = writeList(SAVED_LINES.toReversed().join('\n') + '\n');
    const argvVariants = [
      ['verify-checksums', '--json', exportPath, listPath],
      ['verify-checksums', exportPath, '--json', listPath],
      ['verify-checksums', exportPath, listPath, '--json'],
      ['verify-checksums', '--json', exportPath, '--json', listPath, '--json'],
    ];
    const expected = {
      exitCode: 2,
      stdout: JSON.stringify(EXAMPLE_JSON, null, 2) + '\n',
      stderr: '',
    };
    for (const argv of argvVariants) {
      expect(run(...argv)).toEqual(expected);
    }
  });

  it('exits 0 with exact summary for all true hashes, shuffled, and leaves inputs unmodified', () => {
    const exportPath = write(EXAMPLE);
    const trueLines = [
      `${ALPHA}  Home/notes.txt`,
      `${IMAGE}  Home/photo.png`,
      `${CSV}  Home/extra.csv`,
    ];
    const content = trueLines.toReversed().join('\n') + '\n';
    const listPath = writeList(content);
    const beforeList = readFileSync(listPath, 'utf8');

    expect(run('verify-checksums', exportPath, listPath)).toEqual({
      exitCode: 0,
      stdout: ALL_TRUE_STDOUT,
      stderr: '',
    });
    expect(run('verify-checksums', '--json', exportPath, listPath)).toEqual({
      exitCode: 0,
      stdout: ALL_TRUE_JSON,
      stderr: '',
    });
    expect(run('verify-checksums', exportPath, listPath, '--json')).toEqual({
      exitCode: 0,
      stdout: ALL_TRUE_JSON,
      stderr: '',
    });

    expect(readFileSync(listPath, 'utf8')).toBe(beforeList);
    expect(listChecksums(exportPath, { asTextList: false })).toEqual([
      { path: 'Home/extra.csv', sha256: CSV },
      { path: 'Home/notes.txt', sha256: ALPHA },
      { path: 'Home/photo.png', sha256: IMAGE },
    ]);
  });
});

describe('attachment selection and inner paths (AC 4)', () => {
  it.each(SHAPES)(
    'uses listChecksums actuals for %s and ignores non-attachments',
    (_shape, write) => {
      const exportPath = write({
        [HOME]: '<title>Home</title>',
        'Home/notes.txt': 'alpha',
        'Home/photo.png': 'image',
        'index.html': '<html>top</html>',
        [`Tasks ${TASKS_ID}.csv`]: 'Name\nA\n',
        '__MACOSX/Home/photo.png': 'junk',
        '.DS_Store': 'junk',
      });
      const listPath = writeList(
        JSON.stringify({
          checksums: [
            { path: 'Home/photo.png', sha256: IMAGE },
            { path: 'Home/notes.txt', sha256: ALPHA },
          ],
        }),
        'saved.json',
      );

      expect(run('verify-checksums', exportPath, listPath)).toEqual({
        exitCode: 0,
        stdout: 'Matched:      2\nChanged:      0\nMissing:      0\nUnlisted:     0\n',
        stderr: '',
      });

      expect(listChecksums(exportPath, { asTextList: false }).map(({ path }) => path)).toEqual([
        'Home/notes.txt',
        'Home/photo.png',
      ]);
    },
  );

  it('excludes leftover folder part ZIPs and reports listed page HTML as missing', () => {
    const folder = writeFolder({
      [HOME]: '<title>Home</title>',
      'Home/notes.txt': 'alpha',
      [PART]: 'not a real part archive',
      'Export-1-Part-2.zip': 'another leftover',
    });
    const actuals = listChecksums(folder, { asTextList: false });
    const listPath = writeList(`${ALPHA}  ${HOME}\n`);

    expect(run('verify-checksums', folder, listPath)).toEqual({
      exitCode: 2,
      stdout:
        `Missing: ${HOME} (expected: ${ALPHA})\n` +
        `Unlisted: Home/notes.txt (actual: ${ALPHA})\n\n` +
        'Matched:      0\nChanged:      0\nMissing:      1\nUnlisted:     1\n',
      stderr: '',
    });
    expect(actuals).toEqual([{ path: 'Home/notes.txt', sha256: ALPHA }]);
  });

  it('round-trips a backslash path from checksums text output on a folder', () => {
    const folder = writeFolder({ [HOME]: '', 'a\\b\\\\c.png': 'image', 'plain.txt': 'alpha' });
    const saved = run('checksums', folder);
    const listPath = writeList(saved.stdout);

    expect(run('verify-checksums', folder, listPath)).toEqual({
      exitCode: 0,
      stdout: 'Matched:      2\nChanged:      0\nMissing:      0\nUnlisted:     0\n',
      stderr: '',
    });
    expect(saved).toEqual({
      exitCode: 0,
      stdout: `\\${IMAGE}  a\\\\b\\\\\\\\c.png\n` + `${ALPHA}  plain.txt\n`,
      stderr: '',
    });
  });

  it('decodes escaped backslashes and keeps literal backslashes when unescaped', () => {
    const folder = writeFolder({ [HOME]: '', 'a\\b': 'image', 'p.txt': 'alpha' });
    const escaped = writeList(`\\${IMAGE}  a\\\\b\n`);
    const unescaped = writeList(`${IMAGE}  a\\b\n`);
    const literalBackslashN = writeList(`${IMAGE}  a\\nb\n`);
    const starPathFolder = writeFolder({ [HOME]: '', '*star.txt': 'image' });
    const starList = writeList(`${IMAGE}  *star.txt\n`);
    const binaryMarker = writeList(`${ALPHA} *p.txt\n`, 'binary.txt');

    expect(run('verify-checksums', folder, escaped)).toEqual({
      exitCode: 2,
      stdout:
        `Unlisted: p.txt (actual: ${ALPHA})\n` +
        '\n' +
        'Matched:      1\nChanged:      0\nMissing:      0\nUnlisted:     1\n',
      stderr: '',
    });
    expect(run('verify-checksums', folder, unescaped)).toEqual(
      run('verify-checksums', folder, escaped),
    );
    expect(run('verify-checksums', starPathFolder, starList)).toEqual({
      exitCode: 0,
      stdout: 'Matched:      1\nChanged:      0\nMissing:      0\nUnlisted:     0\n',
      stderr: '',
    });
    expect(
      run('verify-checksums', writeFolder({ [HOME]: '', 'p.txt': 'alpha' }), binaryMarker),
    ).toEqual({
      exitCode: 0,
      stdout: 'Matched:      1\nChanged:      0\nMissing:      0\nUnlisted:     0\n',
      stderr: '',
    });
    expect(run('verify-checksums', folder, literalBackslashN)).toEqual({
      exitCode: 2,
      stdout:
        `Missing: a\\nb (expected: ${IMAGE})\n` +
        `Unlisted: a\\b (actual: ${IMAGE})\n` +
        `Unlisted: p.txt (actual: ${ALPHA})\n` +
        '\n' +
        'Matched:      0\nChanged:      0\nMissing:      1\nUnlisted:     2\n',
      stderr: '',
    });
  });
});

describe('text list parsing (AC 5)', () => {
  it('passes with BOM, CRLF, comments, blank lines, uppercase hex, binary marker and no final LF', () => {
    const folder = writeFolder({ [HOME]: '', 'p.txt': 'alpha' });
    const cases = [
      `${ALPHA}  p.txt`,
      `\ufeff${ALPHA}  p.txt`,
      `\ufeff# header comment\r\n\r\n${ALPHA.toUpperCase()}  p.txt\r\n`,
      `${ALPHA}  p.txt\r\n# trailing comment`,
      `${ALPHA} *p.txt\n`,
      `\n\n# c1\n${ALPHA} *p.txt\n\n# c2`,
      `\ufeff\r\n# c\r\n${ALPHA}  p.txt`,
    ];
    const expected = {
      exitCode: 0,
      stdout: 'Matched:      1\nChanged:      0\nMissing:      0\nUnlisted:     0\n',
      stderr: '',
    };
    for (const content of cases) {
      const listPath = writeList(content);
      expect(run('verify-checksums', folder, listPath)).toEqual(expected);
    }
  });

  it('accepts \\<H>  a\\\\b escaping to path a\\b', () => {
    const folder = writeFolder({ [HOME]: '', 'a\\b': 'image' });
    const listPath = writeList(`\\${IMAGE.toUpperCase()}  a\\\\b`);
    expect(run('verify-checksums', folder, listPath)).toEqual({
      exitCode: 0,
      stdout: 'Matched:      1\nChanged:      0\nMissing:      0\nUnlisted:     0\n',
      stderr: '',
    });
    expect(run('verify-checksums', folder, listPath, '--json')).toEqual({
      exitCode: 0,
      stdout: JSON.stringify({ matched: 1, listed: 1, mismatches: [] }, null, 2) + '\n',
      stderr: '',
    });
  });

  const H = ALPHA;
  const badLines: [string, string][] = [
    ['one space separator', `${H} p.txt`],
    ['tab separator', `${H}\tp.txt`],
    ['three space separator', `${H}   p.txt`],
    ['star-space separator', `${H}* p.txt`],
    ['leading space before hash', ` ${H}  p.txt`],
    ['whitespace-only line', '   '],
    ['tab-only line', '\t'],
    ['short hash', `${H.slice(1)}  p.txt`],
    ['long hash', `${H}0  p.txt`],
    ['non-hex hash', `${'g'.repeat(64)}  p.txt`],
    ['dash path', `${H}  -`],
    ['Cc in plain path', `${H}  b\u0001c`],
    ['tab in plain path', `${H}  b\tc`],
    ['unpaired escape before q', `\\${H}  a\\qb`],
    ['literal backslash-u escape', `\\${H}  a\\u0001b`],
    ['escaped Cc path', `\\${H}  a\u0001b`],
    ['escaped newline escape', `\\${H}  a\\nb`],
    ['trailing unpaired backslash', `\\${H}  a\\`],
    ['double BOM', `\ufeff\ufeff${H}  p.txt`],
    ['indented comment not skipped', `  # not comment\n${H}  p.txt`],
    ['space before hash line comment', ` # comment\n${H}  p.txt`],
    ['valid line followed by invalid line', `${H}  p.txt\nnot a checksum line`],
    ['JSON text in .txt list', JSON.stringify({ checksums: [{ path: 'p.txt', sha256: H }] })],
  ];

  it.each(badLines)('rejects text list with %s as an item-7 error', (_label, content) => {
    const folder = writeFolder({ [HOME]: '', 'p.txt': 'alpha' });
    const listPath = writeList(content);
    expect(run('verify-checksums', folder, listPath)).toEqual(invalidList(listPath));
    expect(run('verify-checksums', folder, listPath, '--json')).toEqual(invalidList(listPath));
  });
});

describe('JSON list parsing (AC 6)', () => {
  it('parses .json and .JSON regular files with BOM, extra keys and uppercase sha256', () => {
    const folder = writeFolder({ [HOME]: '', 'p.txt': 'alpha' });
    const content =
      '\ufeff' +
      JSON.stringify({
        version: 1,
        checksums: [{ path: 'p.txt', sha256: ALPHA.toUpperCase(), extra: { nested: true } }],
      });
    for (const name of ['saved.json', 'saved.JSON']) {
      const listPath = writeList(content, name);
      expect(run('verify-checksums', folder, listPath)).toEqual({
        exitCode: 0,
        stdout: 'Matched:      1\nChanged:      0\nMissing:      0\nUnlisted:     0\n',
        stderr: '',
      });
    }
  });

  const badJsonValues: [string, unknown][] = [
    ['null root', null],
    ['array root', [{ path: 'p.txt', sha256: ALPHA }]],
    ['string root', 'checksums'],
    ['number root', 42],
    ['boolean root', true],
    ['missing checksums key', { version: 1 }],
    ['null checksums', { checksums: null }],
    ['object checksums', { checksums: {} }],
    ['string checksums', { checksums: 'abc' }],
    ['null item', { checksums: [null] }],
    ['array item', { checksums: [['p.txt', ALPHA]] }],
    ['string item', { checksums: ['p.txt'] }],
    ['missing path item', { checksums: [{ sha256: ALPHA }] }],
    ['empty path item', { checksums: [{ path: '', sha256: ALPHA }] }],
    ['numeric path item', { checksums: [{ path: 1, sha256: ALPHA }] }],
    ['missing sha256 item', { checksums: [{ path: 'p.txt' }] }],
    ['numeric sha256 item', { checksums: [{ path: 'p.txt', sha256: 123 }] }],
    ['63-char sha256', { checksums: [{ path: 'p.txt', sha256: ALPHA.slice(1) }] }],
    ['65-char sha256', { checksums: [{ path: 'p.txt', sha256: `${ALPHA}0` }] }],
    ['non-hex sha256', { checksums: [{ path: 'p.txt', sha256: 'z'.repeat(64) }] }],
    [
      'one invalid item among valid',
      {
        checksums: [
          { path: 'p.txt', sha256: ALPHA },
          { path: 'p.txt', sha256: 'bad' },
        ],
      },
    ],
    ['empty checksums array', { checksums: [] }],
  ];

  it.each(badJsonValues)('rejects invalid JSON schema case %s', (_label, value) => {
    const folder = writeFolder({ [HOME]: '', 'p.txt': 'alpha' });
    const listPath = writeList(JSON.stringify(value), 'saved.json');
    expect(run('verify-checksums', folder, listPath)).toEqual(invalidList(listPath));
  });

  it('rejects malformed JSON text, BOM-only JSON and text lines inside .json files', () => {
    const folder = writeFolder({ [HOME]: '', 'p.txt': 'alpha' });
    const contents = [
      '',
      '\ufeff',
      '{not json',
      '\ufeff{"checksums":',
      `${ALPHA}  p.txt\n`,
      '{"checksums":[{"path":"p.txt","sha256":"' + ALPHA + '"}]} trailing',
    ];
    for (const content of contents) {
      const listPath = writeList(content, 'saved.json');
      expect(run('verify-checksums', folder, listPath)).toEqual(invalidList(listPath));
    }
  });

  it('rejects duplicate JSON paths even when one entry has extra keys', () => {
    const folder = writeFolder({ [HOME]: '', 'p.txt': 'alpha' });
    const listPath = writeList(
      JSON.stringify({
        checksums: [
          { path: 'p.txt', sha256: ALPHA },
          { path: 'p.txt', sha256: ALPHA, note: 'duplicate' },
        ],
      }),
      'saved.json',
    );
    expect(run('verify-checksums', folder, listPath)).toEqual(invalidList(listPath));
  });

  it('gives EISDIR for a .json directory list', () => {
    const folder = writeFolder({ [HOME]: '', 'p.txt': 'alpha' });
    const dirPath = newPath('dir.json');
    mkdirSync(dirPath);
    expect(run('verify-checksums', folder, dirPath)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Cannot read ${dirPath}: EISDIR\n`,
    });
  });

  it.each(SHAPES)(
    'handles - and control-character attachments per list mode for %s',
    (_shape, write) => {
      const files: Contents = {
        [HOME]: '',
        'p.txt': 'alpha',
        '-': 'dash file',
        'b\u0001c': 'cc file',
      };
      const exportPath = write(files);
      const actuals = listChecksums(exportPath, { asTextList: false });
      const shaOf = (path: string) => actuals.find((entry) => entry.path === path)?.sha256 ?? '';
      const pEntry = `${shaOf('p.txt')}  p.txt\n`;
      const textList = writeList(pEntry);

      expect(run('verify-checksums', exportPath, textList)).toEqual({
        exitCode: 2,
        stdout:
          `Unlisted: - (actual: ${shaOf('-')})\n` +
          `Unlisted: b\\u0001c (actual: ${shaOf('b\u0001c')})\n` +
          '\n' +
          'Matched:      1\nChanged:      0\nMissing:      0\nUnlisted:     2\n',
        stderr: '',
      });
      expect(run('verify-checksums', exportPath, textList, '--json')).toEqual({
        exitCode: 2,
        stdout:
          JSON.stringify(
            {
              matched: 1,
              listed: 1,
              mismatches: [
                { problem: 'unlisted', path: '-', expected: null, actual: shaOf('-') },
                {
                  problem: 'unlisted',
                  path: 'b\u0001c',
                  expected: null,
                  actual: shaOf('b\u0001c'),
                },
              ],
            },
            null,
            2,
          ) + '\n',
        stderr: '',
      });

      const jsonListResult = run('checksums', exportPath, '--json');
      const jsonListPath = writeList(jsonListResult.stdout, 'checksums.json');
      expect(run('verify-checksums', exportPath, jsonListPath)).toEqual({
        exitCode: 0,
        stdout: 'Matched:      3\nChanged:      0\nMissing:      0\nUnlisted:     0\n',
        stderr: '',
      });
      expect(run('verify-checksums', exportPath, jsonListPath, '--json')).toEqual({
        exitCode: 0,
        stdout: JSON.stringify({ matched: 3, listed: 3, mismatches: [] }, null, 2) + '\n',
        stderr: '',
      });
      expect(jsonListResult.exitCode).toBe(0);
    },
  );

  it('allows JSON list entries with - and control-character paths directly', () => {
    const folder = writeFolder({ [HOME]: '', '-': 'dash file', 'b\u0001c': 'cc file' });
    const actuals = listChecksums(folder, { asTextList: false });
    const listPath = writeList(JSON.stringify({ checksums: actuals }), 'manual.json');
    expect(run('verify-checksums', folder, listPath)).toEqual({
      exitCode: 0,
      stdout: 'Matched:      2\nChanged:      0\nMissing:      0\nUnlisted:     0\n',
      stderr: '',
    });
  });
});

describe('invalid, duplicate and zero-entry lists (AC 7)', () => {
  it('rejects duplicate decoded paths including escaped/unescaped collision', () => {
    const folder = writeFolder({ [HOME]: '', 'a\\b': 'image' });
    const cases = [
      `${IMAGE}  p.txt\n${IMAGE}  p.txt\n`,
      `${IMAGE}  a\\b\n\\${IMAGE}  a\\\\b\n`,
      `\\${IMAGE}  a\\\\b\n\\${IMAGE}  a\\\\b\n`,
    ];
    for (const content of cases) {
      const listPath = writeList(content);
      expect(run('verify-checksums', folder, listPath)).toEqual(invalidList(listPath));
    }
  });

  it('rejects every zero-entry list variant and zero-attachment checksums output', () => {
    const emptyExport = writeFolder({ [HOME]: '<title>Only page</title>' });
    const zeroChecksums = run('checksums', emptyExport);
    const folder = writeFolder({ [HOME]: '', 'p.txt': 'alpha' });
    const cases: [string, string][] = [
      ['', 'saved.txt'],
      ['\ufeff', 'saved.txt'],
      ['\n\n', 'saved.txt'],
      ['# only comment\n\n# another\n', 'saved.txt'],
      ['\ufeff\r\n# comment\r\n\r\n', 'saved.txt'],
      ['{"checksums":[]}', 'saved.txt'],
      ['{"checksums":[]}', 'saved.json'],
      ['{"checksums":[]}', 'saved.JSON'],
      [zeroChecksums.stdout, 'saved.txt'],
    ];
    for (const [content, name] of cases) {
      const listPath = writeList(content, name);
      expect(run('verify-checksums', folder, listPath)).toEqual(invalidList(listPath));
      expect(run('verify-checksums', folder, listPath, '--json')).toEqual(invalidList(listPath));
    }
    expect(zeroChecksums).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });
});

describe('CLI arguments and error precedence (AC 8)', () => {
  it('rejects 0, 1, or 3 positionals and unknown -- options with usage on stderr', () => {
    const folder = writeFolder(EXAMPLE);
    const listPath = writeList(`${ALPHA}  Home/notes.txt\n`);
    const badArgv: string[][] = [
      ['verify-checksums'],
      ['verify-checksums', '--json'],
      ['verify-checksums', folder],
      ['verify-checksums', folder, '--json'],
      ['verify-checksums', folder, listPath, 'extra'],
      ['verify-checksums', folder, listPath, 'extra', '--json'],
      ['verify-checksums', '--unknown', folder, listPath],
      ['verify-checksums', folder, '--unknown', listPath],
      ['verify-checksums', folder, listPath, '--check'],
      ['verify-checksums', '--', folder, listPath],
      ['verify-checksums', folder, '--'],
    ];
    const expected = { exitCode: 1, stdout: '', stderr: `${usage()}\n` };
    for (const argv of badArgv) {
      expect(run(...argv)).toEqual(expected);
    }
  });

  it('reports export errors identical to checksums --json with and without --json', () => {
    const base = writeFolder({ [HOME]: '', 'a.png': 'image' });
    chmodSync(join(base, 'a.png'), 0o600);
    const unreadableFolder = writeFolder({ [HOME]: '', 'a.png': 'image' });
    chmodSync(join(unreadableFolder, 'a.png'), 0);
    const markdownFolder = writeFolder({ [`Home ${HOME_ID}.md`]: '# hi', 'a.png': 'image' });
    const noPageFolder = writeFolder({ 'a.png': 'image' });
    const nonZip = newPath('file.txt');
    writeFileSync(nonZip, 'not a zip');
    const cutZip = newPath('cut.zip');
    writeFileSync(
      cutZip,
      buildZip([{ name: HOME }, { name: 'a.png', content: 'image' }]).subarray(0, -3),
    );
    const encryptedZip = writeZip([{ name: HOME }, { name: 'a.png', content: 'image', flags: 1 }]);
    const badCrcZip = writeZip([{ name: HOME }, { name: 'a.png', content: 'image', checksum: 1 }]);
    const badExports = [
      join(base, 'does-not-exist'),
      nonZip,
      markdownFolder,
      noPageFolder,
      cutZip,
      encryptedZip,
      badCrcZip,
      unreadableFolder,
    ];
    const listPath = writeList('garbage list\n');

    for (const exportPath of badExports) {
      const reference = run('checksums', exportPath, '--json');
      expect(run('verify-checksums', exportPath, listPath)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: reference.stderr,
      });
      expect(run('verify-checksums', exportPath, listPath, '--json')).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: reference.stderr,
      });
      expect(run('verify-checksums', exportPath, join(base, 'missing-list.txt'))).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: reference.stderr,
      });
      expect(reference.exitCode).toBe(1);
      expect(reference.stderr.length).toBeGreaterThan(0);
    }
    chmodSync(join(unreadableFolder, 'a.png'), 0o600);
  });

  it('reports missing and directory lists as ENOENT and EISDIR for txt and json names', () => {
    const folder = writeFolder({ [HOME]: '', 'p.txt': 'alpha' });
    const missingTxt = newPath('missing.txt');
    const missingJson = newPath('missing.json');
    const dirTxt = newPath('dir.txt');
    const dirJson = newPath('dir.json');
    mkdirSync(dirTxt);
    mkdirSync(dirJson);

    for (const [listPath, code] of [
      [missingTxt, 'ENOENT'],
      [missingJson, 'ENOENT'],
      [dirTxt, 'EISDIR'],
      [dirJson, 'EISDIR'],
    ] as const) {
      expect(run('verify-checksums', folder, listPath)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `Cannot read ${listPath}: ${code}\n`,
      });
      expect(run('verify-checksums', folder, listPath, '--json')).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `Cannot read ${listPath}: ${code}\n`,
      });
    }
  });
});

describe('safety and non-disclosure (AC 9)', () => {
  it('never prints SECRET from list bytes, page HTML or attachment contents', () => {
    const folder = writeFolder({
      [HOME]: '<title>SECRET title</title>',
      'p.txt': 'SECRET body',
    });
    const badList = writeList(`SECRET${OTHER.slice(6)}  bad line with SECRET\n`);
    expect(run('verify-checksums', folder, badList)).toEqual(invalidList(badList));

    const badJson = writeList(
      JSON.stringify({ checksums: [{ path: 5, sha256: 'SECRET' }], SECRET: true }),
      'secret.json',
    );
    const invalidJsonResult = run('verify-checksums', folder, badJson);
    expect(invalidJsonResult.exitCode).toBe(1);

    const missingList = writeList(
      JSON.stringify({
        checksums: [{ path: 'Home/absent.txt', sha256: ALPHA, note: 'SECRET extra field' }],
      }),
      'missing-entry.json',
    );
    const mismatchResult = run('verify-checksums', folder, missingList);
    expect(mismatchResult.exitCode).toBe(2);

    const pHash =
      listChecksums(folder, { asTextList: false }).find((entry) => entry.path === 'p.txt')
        ?.sha256 ?? '';
    const matchList = writeList(`${pHash}  p.txt\n`);
    const matchResult = run('verify-checksums', folder, matchList);
    expect(matchResult).toEqual({
      exitCode: 0,
      stdout: 'Matched:      1\nChanged:      0\nMissing:      0\nUnlisted:     0\n',
      stderr: '',
    });

    for (const result of [invalidJsonResult, mismatchResult, matchResult]) {
      expect(result.stdout).not.toContain('SECRET');
      expect(result.stderr).not.toContain('SECRET');
    }
  });

  it('prints Cc paths as \\uXXXX in text output and stderr without raw control characters', () => {
    const folder = writeFolder({ [HOME]: '', 'a\u0001b\u007fc': 'image' });
    const emptyList = writeList(`${ALPHA}  other.txt\n`);
    const result = run('verify-checksums', folder, emptyList);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Unlisted: a\\u0001b\\u007fc (actual: ');
    expect(/[\p{Cc}]/u.test(result.stdout.replaceAll('\n', ''))).toBe(false);

    const badListWithCcArg = writeList('garbage\n', 'bad\u0001name.txt');
    const errorResult = run('verify-checksums', folder, badListWithCcArg);
    expect(errorResult).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Cannot read ${dirname(badListWithCcArg)}/bad\\u0001name.txt: it is not a checksums list, save one with checksums or checksums --json\n`,
    });
  });

  it('never opens ../outside or absolute sentinel paths and reports them missing', () => {
    const folder = writeFolder({ [HOME]: '', 'p.txt': 'alpha' });
    const parent = dirname(folder);
    const sentinelPath = join(parent, 'sentinel-secret.txt');
    writeFileSync(sentinelPath, 'SECRET sentinel contents');
    const relativeOutside = `../${join(sentinelPath).split('/').at(-1) ?? ''}`;
    const listPath = writeList(
      JSON.stringify({
        checksums: [
          { path: ALPHA, sha256: ALPHA },
          { path: '../outside', sha256: ALPHA },
          { path: relativeOutside, sha256: IMAGE },
          { path: sentinelPath, sha256: IMAGE },
          { path: join(folder, 'p.txt'), sha256: ALPHA },
          { path: 'p.txt', sha256: ALPHA },
        ],
      }),
      'traversal.json',
    );
    const result = run('verify-checksums', folder, listPath);
    const jsonResult = run('verify-checksums', folder, listPath, '--json');
    const parsed = JSON.parse(jsonResult.stdout) as {
      matched: number;
      listed: number;
      mismatches: { problem: string; path: string }[];
    };

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe('');
    expect(jsonResult.exitCode).toBe(2);
    expect(parsed.matched).toBe(1);
    expect(parsed.listed).toBe(6);
    expect(parsed.mismatches.every((item) => item.problem === 'missing')).toBe(true);
    expect(parsed.mismatches.map((item) => item.path)).toEqual([
      '../outside',
      relativeOutside,
      join(folder, 'p.txt'),
      sentinelPath,
      ALPHA,
    ]);
    expect(result.stdout).not.toContain('SECRET');
    expect(jsonResult.stdout).not.toContain('SECRET');
  });
});

describe('pure compare (AC 9)', () => {
  it('compares 100,000 frozen entries in under 2,000 ms without mutating them', async () => {
    const { compareChecksumList } = await import('../src/verify-checksums');
    const size = 100_000;
    const entries: { path: string; sha256: string }[] = [];
    const actuals: { path: string; sha256: string }[] = [];
    for (let index = 0; index < size; index += 1) {
      const listedPath = `dir/item-${String(index).padStart(6, '0')}.bin`;
      if (index % 10 < 5) {
        entries.push(Object.freeze({ path: listedPath, sha256: ALPHA }));
        actuals.push(Object.freeze({ path: listedPath, sha256: ALPHA }));
      } else if (index % 10 < 7) {
        entries.push(Object.freeze({ path: listedPath, sha256: IMAGE }));
        actuals.push(Object.freeze({ path: listedPath, sha256: ALPHA }));
      } else if (index % 10 < 8) {
        entries.push(Object.freeze({ path: listedPath, sha256: ALPHA }));
      } else {
        entries.push(Object.freeze({ path: listedPath, sha256: ALPHA }));
        actuals.push(Object.freeze({ path: listedPath, sha256: ALPHA }));
      }
    }
    for (let index = size; index < size + 10_000; index += 1) {
      actuals.push(
        Object.freeze({ path: `extra/item-${String(index).padStart(6, '0')}.bin`, sha256: CSV }),
      );
    }
    const shuffledEntries = Object.freeze(entries.toReversed());
    const frozenEntries = Object.freeze(entries);
    const frozenActuals = Object.freeze(actuals);
    const snapshot = JSON.stringify({ entries: frozenEntries, actuals: frozenActuals });

    const started = performance.now();
    const result = compareChecksumList(shuffledEntries, frozenActuals);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(2_000);
    expect(result.listed).toBe(size);
    expect(result.matched).toBe(70_000);
    expect(result.mismatches).toHaveLength(40_000);
    expect(result.mismatches.filter((item) => item.problem === 'changed')).toHaveLength(20_000);
    expect(result.mismatches.filter((item) => item.problem === 'missing')).toHaveLength(10_000);
    expect(result.mismatches.filter((item) => item.problem === 'unlisted')).toHaveLength(10_000);
    expect(JSON.stringify({ entries: frozenEntries, actuals: frozenActuals })).toBe(snapshot);

    const unsorted = compareChecksumList(frozenEntries, frozenActuals);
    expect(unsorted.matched).toBe(result.matched);
  });
});

describe('usage and unchanged other commands (AC 10)', () => {
  it('lists verify-checksums in all four usage spots with the new sentence and no sha256sum', () => {
    expect(usage()).toContain(
      '  notnote-import checksums <export.zip>\n' +
        '  notnote-import verify-checksums <folder> <list>\n' +
        '  notnote-import verify-checksums <export.zip> <list>\n' +
        '  notnote-import embeds <folder>',
    );
    expect(usage()).toContain(NEW_USAGE_SENTENCE);
    expect(usage()).not.toContain('sha256sum');
    expect(usage()).toContain('attachments, checksums, verify-checksums, embeds,');
    expect(usage()).toContain('Only inspect,');
    expect(run('--help')).toEqual({ exitCode: 0, stdout: `${usage()}\n`, stderr: '' });

    const lines = usage().split('\n');
    const addJson = lines.find((line) => line.startsWith('Add --json to ')) ?? '';
    const only = lines.find((line) => line.startsWith('Only ')) ?? '';
    expect(addJson).toContain('checksums, verify-checksums, embeds');
    expect(only).toContain('checksums, verify-checksums, embeds');
    expect(
      addJson.endsWith(
        'compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.',
      ),
    ).toBe(true);
    expect(
      only.endsWith(
        'compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. The other commands follow in Phase 0/1.',
      ),
    ).toBe(true);
  });

  it('keeps representative other command outputs unchanged', () => {
    const folder = writeFolder({ [HOME]: '<title>Home</title>', 'p.txt': 'alpha' });
    const listPath = writeList(`${ALPHA}  p.txt\n`);
    expect(run('verify-checksums', folder, listPath)).toEqual({
      exitCode: 0,
      stdout: 'Matched:      1\nChanged:      0\nMissing:      0\nUnlisted:     0\n',
      stderr: '',
    });

    expect(run('checksums', folder)).toEqual({
      exitCode: 0,
      stdout: `${ALPHA}  p.txt\n`,
      stderr: '',
    });
    expect(run('checksums', folder, '--json')).toEqual({
      exitCode: 0,
      stdout: JSON.stringify({ checksums: [{ path: 'p.txt', sha256: ALPHA }] }, null, 2) + '\n',
      stderr: '',
    });
    expect(run('pages', folder).exitCode).toBe(0);
    expect(run('inspect', folder).exitCode).toBe(0);
    expect(run('verify-checksums', folder, listPath).stdout).toBe(
      'Matched:      1\nChanged:      0\nMissing:      0\nUnlisted:     0\n',
    );
  });
});
