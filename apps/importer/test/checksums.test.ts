import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, type ZipEntry } from './zip-helpers';

type Contents = Readonly<Record<string, string | Buffer>>;

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = '1123456789abcdef0123456789abcdef';
const HOME = `Home ${HOME_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const ENCRYPTED = 1;
const UNKNOWN_METHOD = 99;

const IMAGE_SHA256 = '6105d6cc76af400325e94d588ce511be5bfdbb73b437dc51eca43917d7a43e3d';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const EXAMPLE: Contents = {
  [HOME]: '<title>Home</title>',
  'Home/launch.mp4': 'made-up video',
  'Home/notes.pdf': 'pages',
  'Home/photo.png': 'image',
};

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-checksums-'));
  cleanups.push(() => rmSync(parent, { recursive: true }));
  return join(parent, name);
}

function writeFolder(files: Contents): string {
  const folder = newPath('export');
  mkdirSync(folder);
  for (const [name, content] of Object.entries(files)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return folder;
}

function writeZip(entries: readonly ZipEntry[]): string {
  const file = newPath('export.zip');
  writeFileSync(file, buildZip(entries));
  return file;
}

function writeZipWithPart(entries: readonly ZipEntry[]): string {
  return writeZip([{ name: PART, content: buildZip(entries), stored: true }]);
}

function entriesOf(files: Contents): ZipEntry[] {
  return Object.entries(files).map(([name, content]) => ({ name, content }));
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

function listed(...files: [path: string, sha256: string][]) {
  return {
    exitCode: 0,
    stdout: files.map(([path, sha256]) => `${sha256}  ${path}\n`).join(''),
    stderr: '',
  };
}

function listedAsJson(...files: [path: string, sha256: string][]) {
  const checksums = files.map(([path, sha256]) => ({ path, sha256 }));
  return { exitCode: 0, stdout: `${JSON.stringify({ checksums }, null, 2)}\n`, stderr: '' };
}

function failed(message: string) {
  return { exitCode: 1, stdout: '', stderr: `${message}\n` };
}

function pathsOf(command: string, path: string): string[] {
  const { stdout } = run(command, path, '--json');
  return [...stdout.matchAll(/"path": (".*")/g)].map(([, text = '']) => String(JSON.parse(text)));
}

const SHAPES: [string, (files: Contents) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  ['a ZIP with a part', (files) => writeZipWithPart(entriesOf(files))],
];

describe.each(SHAPES)('the list for %s', (_shape, write) => {
  it('has a line for each attachment, as sha256sum prints it', () => {
    expect(run('checksums', write(EXAMPLE))).toEqual({
      exitCode: 0,
      stdout:
        '401e76a5944c540125cdadb0d0956abe4f890f6281b6c57afaa5a1dcf66fffe6  Home/launch.mp4\n' +
        'bfa062de040f55a15ce910800757061ec3d2fc31d6b7c72d9fa02b75a9ad1133  Home/notes.pdf\n' +
        '6105d6cc76af400325e94d588ce511be5bfdbb73b437dc51eca43917d7a43e3d  Home/photo.png\n',
      stderr: '',
    });
  });

  it('has the same order and values as JSON', () => {
    expect(run('checksums', write(EXAMPLE), '--json')).toEqual({
      exitCode: 0,
      stdout:
        '{\n' +
        '  "checksums": [\n' +
        '    {\n' +
        '      "path": "Home/launch.mp4",\n' +
        '      "sha256": "401e76a5944c540125cdadb0d0956abe4f890f6281b6c57afaa5a1dcf66fffe6"\n' +
        '    },\n' +
        '    {\n' +
        '      "path": "Home/notes.pdf",\n' +
        '      "sha256": "bfa062de040f55a15ce910800757061ec3d2fc31d6b7c72d9fa02b75a9ad1133"\n' +
        '    },\n' +
        '    {\n' +
        '      "path": "Home/photo.png",\n' +
        '      "sha256": "6105d6cc76af400325e94d588ce511be5bfdbb73b437dc51eca43917d7a43e3d"\n' +
        '    }\n' +
        '  ]\n' +
        '}\n',
      stderr: '',
    });
  });

  it('is made from bytes, not from text', () => {
    const files: [path: string, sha256: string][] = [
      ['bytes.bin', '40aff2e9d2d8922e47afd4648e6967497158785fbd1da870e7110266bf944880'],
      ['empty.bin', EMPTY_SHA256],
      ['large.bin', 'fc93d89cd3d9122044e58f9c0b81441932b7ec681dc729c89a23700626a829d2'],
    ];
    const path = write({
      [HOME]: '',
      'bytes.bin': Buffer.from(Array.from({ length: 256 }, (_, value) => value)),
      'empty.bin': '',
      'large.bin': Buffer.alloc(3 * 2 ** 20 + 1, 'notnote'),
    });

    expect(run('checksums', path)).toEqual(listed(...files));
    expect(run('checksums', path, '--json')).toEqual(listedAsJson(...files));
  });

  it('is empty without attachments', () => {
    const path = write({ [HOME]: '<title>Home</title>' });

    expect(run('checksums', path)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(run('checksums', path, '--json')).toEqual({
      exitCode: 0,
      stdout: '{\n  "checksums": []\n}\n',
      stderr: '',
    });
  });

  it('is sorted by path in code unit order', () => {
    const paths = [
      'B.png',
      'a.png',
      'b-c/a.png',
      'b.png',
      'b/a.png',
      '\u{1f600}.png',
      '\uff5e.png',
    ];
    const path = write({
      [HOME]: '',
      ...Object.fromEntries(paths.toReversed().map((name) => [name, 'image'])),
    });

    expect(run('checksums', path)).toEqual(
      listed(...paths.map((name): [string, string] => [name, IMAGE_SHA256])),
    );
  });
});

describe('the files', () => {
  it('are those that attachments lists', () => {
    const folder = writeFolder({
      [HOME]: '<title>Home</title>',
      [`Tasks ${TASKS_ID}.csv`]: 'database',
      'index.html': 'sitemap',
      '.DS_Store': 'system',
      '__MACOSX/photo.png': 'system',
      [PART]: 'part',
      'ExportBlock-1-Part-1.zip': 'leftover part',
      'Home/index.html': 'upload',
      'Home/table.csv': 'a,b',
    });
    const paths = ['ExportBlock-1-Part-1.zip', 'Home/index.html', 'Home/table.csv'];

    expect(pathsOf('checksums', folder)).toEqual(paths);
    expect(pathsOf('attachments', folder).sort()).toEqual(paths);
    expect(
      run('checksums', folder)
        .stdout.split('\n')
        .map((line) => line.slice(66)),
    ).toEqual([...paths, '']);
  });
});

describe('a path that the text list cannot hold', () => {
  const PATHS: [path: string, printed: string][] = [
    ['-', '-'],
    ['Home/a\nb.png', 'Home/a\\u000ab.png'],
    ['Home/a\rb.png', 'Home/a\\u000db.png'],
    ['Home/a\tb.png', 'Home/a\\u0009b.png'],
    ['Home/a\u0005b.png', 'Home/a\\u0005b.png'],
    ['Home/a\u001b[31mb.png', 'Home/a\\u001b[31mb.png'],
    ['Home/a\u007fb.png', 'Home/a\\u007fb.png'],
    ['Home/a\u0085b.png', 'Home/a\\u0085b.png'],
  ];

  describe.each(SHAPES)('in %s', (_shape, write) => {
    it.each(PATHS)('is refused without --json: %j', (name, printed) => {
      const path = write({ [HOME]: '', '!.png': 'image', [name]: 'image', 'z.png': 'image' });

      expect(run('checksums', path)).toEqual(
        failed(`Cannot list ${printed}: a checksums list cannot hold this path, add --json`),
      );
    });

    it.each(PATHS)('is listed with --json: %j', (name) => {
      const path = write({ [HOME]: '', '!.png': 'image', [name]: 'image', 'z.png': 'image' });
      const { exitCode, stdout, stderr } = run('checksums', path, '--json');

      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
      expect(JSON.parse(stdout)).toEqual({
        checksums: ['!.png', name, 'z.png'].map((file) => ({ path: file, sha256: IMAGE_SHA256 })),
      });
      expect(stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    });

    it('does not include a dash in a folder, spaces, an asterisk or the name of a page', () => {
      const path = write({
        [`a\tb ${HOME_ID}.html`]: '',
        ' a.png ': 'image',
        '*a.png': 'image',
        'Home/-': 'image',
      });

      expect(run('checksums', path)).toEqual(
        listed([' a.png ', IMAGE_SHA256], ['*a.png', IMAGE_SHA256], ['Home/-', IMAGE_SHA256]),
      );
    });
  });

  it('is reported before a damaged file, and only the first one', () => {
    const path = writeZip([
      { name: HOME },
      { name: 'a.png', content: 'image', checksum: 1 },
      { name: 'b\t.png', content: 'image' },
      { name: 'c\t.png', content: 'image' },
    ]);

    expect(run('checksums', path)).toEqual(
      failed('Cannot list b\\u0009.png: a checksums list cannot hold this path, add --json'),
    );
  });
});

describe('a path with a backslash', () => {
  it('is escaped as sha256sum does, and plain with --json', () => {
    const folder = writeFolder({ [HOME]: '', 'a\\b\\\\c.png': 'image', 'd.png': 'image' });

    expect(run('checksums', folder)).toEqual({
      exitCode: 0,
      stdout: `\\${IMAGE_SHA256}  a\\\\b\\\\\\\\c.png\n${IMAGE_SHA256}  d.png\n`,
      stderr: '',
    });
    expect(run('checksums', folder, '--json')).toEqual(
      listedAsJson(['a\\b\\\\c.png', IMAGE_SHA256], ['d.png', IMAGE_SHA256]),
    );
  });
});

describe('a file that cannot be read', () => {
  const DAMAGED: [string, Partial<ZipEntry>, (label: string) => string][] = [
    [
      'a wrong CRC-32',
      { checksum: 1 },
      (label) => `the file is incomplete or damaged (${label}), download it again`,
    ],
    [
      'an unknown compression method',
      { method: UNKNOWN_METHOD },
      (label) =>
        `${label} uses compression method 99, unzip it and its parts into one folder and inspect that`,
    ],
    [
      'encryption',
      { flags: ENCRYPTED },
      (label) => `${label} is encrypted, unzip it and its parts into one folder and inspect that`,
    ],
  ];

  it.each(DAMAGED)('is named and nothing is listed, for %s', (_case, problem, reason) => {
    const entries: ZipEntry[] = [
      { name: HOME },
      { name: 'a.png', content: 'image' },
      { name: 'b.png', content: 'image', ...problem },
      { name: 'c.png', content: 'image' },
    ];

    for (const [path, label] of [
      [writeZip(entries), 'b.png'],
      [writeZipWithPart(entries), `${PART}/b.png`],
    ] as const) {
      const expected = failed(`Cannot inspect ${path}: ${reason(label)}`);

      expect(run('checksums', path)).toEqual(expected);
      expect(run('checksums', path, '--json')).toEqual(expected);
    }
  });

  it('is named and nothing is listed, for a folder', () => {
    const folder = writeFolder({ [HOME]: '', 'a.png': 'image', 'b.png': 'image', 'c.png': '' });
    chmodSync(join(folder, 'b.png'), 0);

    expect(run('checksums', folder)).toEqual(failed('Cannot read b.png: EACCES'));
    expect(run('checksums', folder, '--json')).toEqual(failed('Cannot read b.png: EACCES'));
  });

  it('changes nothing if it is a page', () => {
    const entries: ZipEntry[] = [
      { name: HOME, content: '<title>Home</title>', checksum: 1 },
      { name: 'a.png', content: 'image' },
    ];

    for (const path of [writeZip(entries), writeZipWithPart(entries)]) {
      expect(run('checksums', path)).toEqual(listed(['a.png', IMAGE_SHA256]));
      expect(run('checksums', path, '--json')).toEqual(listedAsJson(['a.png', IMAGE_SHA256]));
    }
  });
});

describe('errors', () => {
  it.each<[string, () => string[], RegExp]>([
    ['no path', () => [], /^NotNote importer\n/],
    ['two paths', () => [writeFolder(EXAMPLE), writeFolder(EXAMPLE)], /^NotNote importer\n/],
    [
      'a path that does not exist',
      () => [join(writeFolder({}), 'no\npe')],
      /^Cannot inspect .+\\u000ape: it does not exist\n$/,
    ],
    ['an empty folder', () => [writeFolder({})], /^No Notion page found in /],
    [
      'a Markdown export',
      () => [writeFolder({ [`Home ${HOME_ID}.md`]: '', 'a.png': 'image' })],
      /Markdown export/,
    ],
    [
      'a cut-off ZIP',
      () => {
        const path = newPath('export.zip');
        writeFileSync(path, buildZip(entriesOf(EXAMPLE)).subarray(0, -1));
        return [path];
      },
      /incomplete or damaged, download it again\n$/,
    ],
  ])('are the same as those of pages for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('checksums', ...args);

    expect(result).toEqual(run('pages', ...args));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(run('checksums', ...args, '--json')).toEqual(result);
  });
});

describe('usage', () => {
  it('lists both forms after attachments and explains the list', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import attachments <export.zip>\n  notnote-import checksums <folder>\n  notnote-import checksums <export.zip>\n  notnote-import verify-checksums <folder> <list>\n  notnote-import verify-checksums <export.zip> <list>\n  notnote-import embeds <folder>\n',
    );
    expect(stdout).toContain(
      ' and the older one comes first.\n\nverify-checksums checks an export against a saved checksums list (text from checksums or .json from checksums --json) and exits 0 when every attachment matches and none is unlisted, 2 on a mismatch, and 1 on an error.\n\nchecksums needs --json if the path of a file is - or holds a control character.\n\nAdd --json to ',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
  });
});
