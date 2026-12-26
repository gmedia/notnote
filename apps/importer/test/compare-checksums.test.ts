import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = '1123456789abcdef0123456789abcdef';
const HOME = `Home ${HOME_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const PART = 'Export-1-Part-1.zip';
const ENCRYPTED = 1;
const UNKNOWN_METHOD = 99;

const IMAGE_SHA256 = '6105d6cc76af400325e94d588ce511be5bfdbb73b437dc51eca43917d7a43e3d';
const OLD_SHA256 = 'cba06b5736faf67e54b07b561eae94395e774c517a7d910a54369e1263ccfbd4';
const PHOTO_V2_SHA256 = '24d6325b7c8ddb51d74858edb3f5af0affabb34e39865967ba322ad1970bdd87';
const NEW_SHA256 = '11507a0e2f5e69d5dfa40a62a1bd7b6ee57e6bcd85c67c9b8431b36fff21c437';
const SAME_SHA256 = '0967115f2813a3541eaef77de9d9d5773f1c0c04314b0bbfe4ff3b3b1c55b5d5';

const OLD_EXAMPLE: Files = {
  [HOME]: '<title>Home</title>',
  [TASKS]: 'Name\nCall\n',
  'index.html': 'sitemap',
  '.DS_Store': 'system',
  '__MACOSX/photo.png': 'system',
  'Home/photo.png': 'image',
  'Home/notes.pdf': 'pages',
  'Home/launch.mp4': 'made-up video',
  'Home/archive.zip': 'archive',
  'Home/old.png': 'old',
};

const NEW_EXAMPLE: Files = {
  [HOME]: '<title>Home</title>',
  [TASKS]: 'Name\nCall\n',
  'index.html': 'sitemap',
  '.DS_Store': 'system',
  '__MACOSX/photo.png': 'system',
  'Home/photo.png': 'photo-v2',
  'Home/notes.pdf': 'pages',
  'Home/launch.mp4': 'made-up video',
  'Home/archive.zip': 'archive',
  'Home/new.pdf': 'new',
};

const EXAMPLE_TEXT =
  `Added: Home/new.pdf (sha256: ${NEW_SHA256})\n` +
  `Removed: Home/old.png (was: ${OLD_SHA256})\n` +
  `Changed: Home/photo.png (was: ${IMAGE_SHA256}, now: ${PHOTO_V2_SHA256})\n` +
  '\n' +
  'Added:        1\n' +
  'Removed:      1\n' +
  'Changed:      1\n' +
  'Unchanged:    3\n';

const EXAMPLE_ATTACHMENTS = [
  {
    change: 'added',
    path: 'Home/new.pdf',
    previousSha256: null,
    sha256: NEW_SHA256,
  },
  {
    change: 'removed',
    path: 'Home/old.png',
    previousSha256: OLD_SHA256,
    sha256: null,
  },
  {
    change: 'changed',
    path: 'Home/photo.png',
    previousSha256: IMAGE_SHA256,
    sha256: PHOTO_V2_SHA256,
  },
];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-checksums-'));
  cleanups.push(() => rmSync(parent, { recursive: true }));
  return join(parent, name);
}

function writeFolder(files: Files): string {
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

function writeZipFiles(files: Files): string {
  return writeZip(entriesOf(files));
}

function writeZipWithPart(entries: readonly ZipEntry[]): string {
  return writeZip([{ name: PART, content: buildZip(entries), stored: true }]);
}

function writeZipFilesWithPart(files: Files): string {
  return writeZipWithPart(entriesOf(files));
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

function totals(added: number, removed: number, changed: number, unchanged: number): string {
  return [
    `${'Added:'.padEnd(14)}${added}`,
    `${'Removed:'.padEnd(14)}${removed}`,
    `${'Changed:'.padEnd(14)}${changed}`,
    `${'Unchanged:'.padEnd(14)}${unchanged}`,
  ].join('\n');
}

function textResult(lines: readonly string[], counts: readonly [number, number, number, number]) {
  const report =
    lines.length > 0 ? `${lines.join('\n')}\n\n${totals(...counts)}` : totals(...counts);
  return { exitCode: 0, stdout: `${report}\n`, stderr: '' };
}

function jsonResult(attachments: readonly object[], unchanged: number) {
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ attachments, unchanged }, null, 2)}\n`,
    stderr: '',
  };
}

function failed(message: string) {
  return { exitCode: 1, stdout: '', stderr: `${message}\n` };
}

function compareFolders(oldFiles: Files, newFiles: Files, ...flags: string[]) {
  return run('compare-checksums', writeFolder(oldFiles), writeFolder(newFiles), ...flags);
}

describe('the example', () => {
  it.each<[string, (files: Files) => string, (files: Files) => string]>([
    ['two folders', writeFolder, writeFolder],
    ['two ZIP files', writeZipFiles, writeZipFiles],
    ['a folder and a ZIP with a part', writeFolder, writeZipFilesWithPart],
    ['a ZIP with a part and a folder', writeZipFilesWithPart, writeFolder],
  ])('is printed as text and as JSON, for %s', (_case, writeOld, writeNew) => {
    const oldPath = writeOld(OLD_EXAMPLE);
    const newPath = writeNew(NEW_EXAMPLE);
    const json = jsonResult(EXAMPLE_ATTACHMENTS, 3);

    expect(run('compare-checksums', oldPath, newPath)).toEqual({
      exitCode: 0,
      stdout: EXAMPLE_TEXT,
      stderr: '',
    });
    expect(run('compare-checksums', oldPath, newPath).exitCode).not.toBe(2);
    expect(run('compare-checksums', oldPath, newPath, '--json')).toEqual(json);
    expect(run('compare-checksums', '--json', oldPath, newPath, '--json')).toEqual(json);
    expect(run('compare-checksums', oldPath, '--json', newPath)).toEqual(json);
    expect(run('compare-checksums', oldPath, newPath, '--json', '--json')).toEqual(json);
  });
});

describe('matching and changes', () => {
  it('reports the same content at another path as removed and added, with no moved category', () => {
    const oldFiles = { [HOME]: '', 'Home/old-name.png': 'same' };
    const newFiles = { [HOME]: '', 'Home/new-name.png': 'same' };
    const attachments = [
      {
        change: 'added',
        path: 'Home/new-name.png',
        previousSha256: null,
        sha256: SAME_SHA256,
      },
      {
        change: 'removed',
        path: 'Home/old-name.png',
        previousSha256: SAME_SHA256,
        sha256: null,
      },
    ];

    expect(compareFolders(oldFiles, newFiles)).toEqual(
      textResult(
        [
          `Added: Home/new-name.png (sha256: ${SAME_SHA256})`,
          `Removed: Home/old-name.png (was: ${SAME_SHA256})`,
        ],
        [1, 1, 0, 0],
      ),
    );
    const json = compareFolders(oldFiles, newFiles, '--json');
    expect(json).toEqual(jsonResult(attachments, 0));
    expect(
      JSON.parse(json.stdout).attachments.map(({ change }: { change: string }) => change),
    ).toEqual(['added', 'removed']);
  });

  it('includes genuine attachments and ignores pages, CSVs, sitemaps, system files and part ZIPs', () => {
    const files: Files = {
      [HOME]: '<title>Home</title>',
      [TASKS]: 'Name\nSECRET\n',
      'index.html': 'SECRET',
      '.DS_Store': 'SECRET',
      '__MACOSX/photo.png': 'SECRET',
      [PART]: 'SECRET',
      'Home/photo.png': 'image',
      'Home/notes.pdf': 'pages',
      'Home/launch.mp4': 'made-up video',
      'Home/archive.zip': 'archive',
      'Home/index.html': 'SECRET',
      'Home/table.csv': 'a,b\n',
      'Home/Export-2-Part-1.zip': 'SECRET',
    };
    const folder = writeFolder(files);

    expect(run('compare-checksums', folder, folder)).toEqual(textResult([], [0, 0, 0, 7]));
    expect(run('compare-checksums', folder, folder, '--json')).toEqual(jsonResult([], 7));
  });

  it('ignores damaged entries that it never reads', () => {
    const entries: ZipEntry[] = [
      { name: HOME, content: '<title>Home</title>', checksum: 1 },
      { name: TASKS, content: 'Name\nSECRET\n', checksum: 1 },
      { name: 'index.html', content: 'SECRET', checksum: 1 },
      { name: '.DS_Store', content: 'SECRET', checksum: 1 },
      { name: '__MACOSX/photo.png', content: 'SECRET', checksum: 1 },
      { name: 'Home/photo.png', content: 'image' },
    ];
    const path = writeZip(entries);

    expect(run('compare-checksums', path, path)).toEqual(textResult([], [0, 0, 0, 1]));
    expect(run('compare-checksums', path, path, '--json')).toEqual(jsonResult([], 1));
  });

  it('prints no changes and the attachment count for an export compared with itself', () => {
    for (const write of [writeFolder, writeZipFiles]) {
      const path = write(OLD_EXAMPLE);

      expect(run('compare-checksums', path, path)).toEqual(textResult([], [0, 0, 0, 5]));
      expect(run('compare-checksums', path, path, '--json')).toEqual(jsonResult([], 5));
    }
  });

  it('prints four zero totals and an empty JSON list without attachments', () => {
    const files: Files = { [HOME]: '<title>Home</title>' };
    for (const write of [writeFolder, writeZipFiles]) {
      const path = write(files);

      expect(run('compare-checksums', path, path)).toEqual(textResult([], [0, 0, 0, 0]));
      expect(run('compare-checksums', path, path, '--json')).toEqual(jsonResult([], 0));
    }
  });
});

describe('paths and content', () => {
  const SPECIAL: [name: string, printed: string][] = [
    ['-', '-'],
    ['Home/-', 'Home/-'],
    ['Home/a\nb.png', 'Home/a\\u000ab.png'],
    ['Home/a\u001b[31mb.png', 'Home/a\\u001b[31mb.png'],
    ['Home/a\u007fb.png', 'Home/a\\u007fb.png'],
    ['Home/a\u0085b.png', 'Home/a\\u0085b.png'],
  ];

  it('accepts - and control characters, escapes them in text, and round-trips them in JSON', () => {
    const oldFiles: Record<string, string> = { [HOME]: '', 'Home/removed\u0001.png': 'old' };
    const newFiles: Record<string, string> = { [HOME]: '', 'Home/added\u0002.png': 'new' };
    for (const [name] of SPECIAL) {
      oldFiles[name] = 'old';
      newFiles[name] = 'new';
    }
    const oldPath = writeFolder(oldFiles);
    const newPath = writeFolder(newFiles);
    const changed = SPECIAL.map(
      ([, printed]) => `Changed: ${printed} (was: ${OLD_SHA256}, now: ${NEW_SHA256})`,
    );
    const result = run('compare-checksums', oldPath, newPath);

    expect(result).toEqual(
      textResult(
        [
          `Added: Home/added\\u0002.png (sha256: ${NEW_SHA256})`,
          `Removed: Home/removed\\u0001.png (was: ${OLD_SHA256})`,
          ...changed,
        ],
        [1, 1, SPECIAL.length, 0],
      ),
    );

    const json = run('compare-checksums', oldPath, newPath, '--json');
    expect(json).toMatchObject({ exitCode: 0, stderr: '' });
    expect(JSON.parse(json.stdout)).toEqual({
      attachments: [
        {
          change: 'added',
          path: 'Home/added\u0002.png',
          previousSha256: null,
          sha256: NEW_SHA256,
        },
        {
          change: 'removed',
          path: 'Home/removed\u0001.png',
          previousSha256: OLD_SHA256,
          sha256: null,
        },
        ...SPECIAL.map(([name]) => ({
          change: 'changed',
          path: name,
          previousSha256: OLD_SHA256,
          sha256: NEW_SHA256,
        })),
      ],
      unchanged: 0,
    });
    expect(json.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
  });

  it('prints a backslash in a folder literally in text and JSON', () => {
    const name = 'a\\b\\\\c.png';
    const oldFiles = { [HOME]: '', [name]: 'old' };
    const newFiles = { [HOME]: '', [name]: 'image' };

    expect(compareFolders(oldFiles, newFiles)).toEqual(
      textResult([`Changed: ${name} (was: ${OLD_SHA256}, now: ${IMAGE_SHA256})`], [0, 0, 1, 0]),
    );
    expect(compareFolders(oldFiles, newFiles, '--json')).toEqual(
      jsonResult(
        [
          {
            change: 'changed',
            path: name,
            previousSha256: OLD_SHA256,
            sha256: IMAGE_SHA256,
          },
        ],
        0,
      ),
    );
  });

  it('never prints SECRET from pages, CSVs, sitemaps, system files or attachment bytes', () => {
    const oldFiles: Files = {
      [HOME]: '<title>SECRET</title><p>SECRET</p>',
      [TASKS]: 'Name\nSECRET\n',
      'index.html': 'SECRET',
      '.DS_Store': 'SECRET',
      '__MACOSX/photo.png': 'SECRET',
      'Home/photo.png': 'SECRET old',
    };
    const newFiles: Files = { ...oldFiles, 'Home/photo.png': 'SECRET new' };

    for (const flags of [[], ['--json']]) {
      const result = compareFolders(oldFiles, newFiles, ...flags);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).not.toContain('SECRET');
    }
  });

  it('sorts each group by path in code unit order, and text and JSON share the order', () => {
    const paths = [
      'B.png',
      'a.png',
      'b-c/a.png',
      'b.png',
      'b/a.png',
      '\u{1f600}.png',
      '\uff5e.png',
    ];
    const oldFiles: Record<string, string> = { [HOME]: '' };
    const newFiles: Record<string, string> = { [HOME]: '' };
    for (const path of [...paths].reverse()) {
      oldFiles[`removed/${path}`] = 'old';
      newFiles[`added/${path}`] = 'new';
      oldFiles[`changed/${path}`] = 'old';
      newFiles[`changed/${path}`] = 'new';
    }
    const added = paths.map((path) => ({
      change: 'added',
      path: `added/${path}`,
      previousSha256: null,
      sha256: NEW_SHA256,
    }));
    const removed = paths.map((path) => ({
      change: 'removed',
      path: `removed/${path}`,
      previousSha256: OLD_SHA256,
      sha256: null,
    }));
    const changed = paths.map((path) => ({
      change: 'changed',
      path: `changed/${path}`,
      previousSha256: OLD_SHA256,
      sha256: NEW_SHA256,
    }));
    const lines = [
      ...paths.map((path) => `Added: added/${path} (sha256: ${NEW_SHA256})`),
      ...paths.map((path) => `Removed: removed/${path} (was: ${OLD_SHA256})`),
      ...paths.map((path) => `Changed: changed/${path} (was: ${OLD_SHA256}, now: ${NEW_SHA256})`),
    ];

    expect(compareFolders(oldFiles, newFiles)).toEqual(
      textResult(lines, [paths.length, paths.length, paths.length, 0]),
    );
    expect(compareFolders(oldFiles, newFiles, '--json')).toEqual(
      jsonResult([...added, ...removed, ...changed], 0),
    );
  });
});

describe('errors', () => {
  it.each<[string, (path: string) => string[]]>([
    ['no path', () => []],
    ['one path', (path) => [path]],
    ['an empty old path', (path) => ['', path]],
    ['an empty new path', (path) => [path, '']],
    ['three paths', (path) => [path, path, path]],
    ['two paths and an empty one', (path) => [path, path, '']],
    ['two paths and an unknown option', (path) => [path, path, '--jsn']],
    ['one path and an unknown option', (path) => [path, '--jsn']],
    ['an unknown option and one path', (path) => ['--jsn', path]],
  ])('print the help text for %s', (_case, prepare) => {
    const args = prepare(writeFolder(OLD_EXAMPLE));
    const result = { exitCode: 1, stdout: '', stderr: `${usage()}\n` };

    expect(run('compare-checksums', ...args)).toEqual(result);
    expect(run('compare-checksums', ...args, '--json')).toEqual(result);
  });

  const PROBLEMS: [string, () => string, RegExp][] = [
    [
      'a path that does not exist',
      () => join(writeFolder({}), 'no\npe'),
      /^Cannot inspect .+\\u000ape: it does not exist\n$/,
    ],
    ['an empty folder', () => writeFolder({}), /^No Notion page found in /],
    ['a Markdown export', () => writeFolder({ [`Home ${HOME_ID}.md`]: '' }), /Markdown export/],
    [
      'a damaged ZIP',
      () => {
        const path = newPath('export.zip');
        writeFileSync(path, buildZip(entriesOf(OLD_EXAMPLE)).subarray(0, -1));
        return path;
      },
      /incomplete or damaged, download it again\n$/,
    ],
  ];

  it.each(PROBLEMS)('match pages for %s, with and without --json', (_case, prepare, message) => {
    const bad = prepare();
    const good = writeFolder(OLD_EXAMPLE);
    const expected = run('pages', bad);

    expect(expected).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringMatching(message),
    });
    for (const paths of [
      [bad, good],
      [good, bad],
    ]) {
      expect(run('compare-checksums', ...paths)).toEqual(expected);
      expect(run('compare-checksums', ...paths, '--json')).toEqual(expected);
    }
  });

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

  it.each(DAMAGED)('match checksums for %s, with and without --json', (_case, problem, reason) => {
    const entries: ZipEntry[] = [
      { name: HOME },
      { name: 'a.png', content: 'image' },
      { name: 'b.png', content: 'image', ...problem },
      { name: 'c.png', content: 'image' },
    ];
    const good = writeFolder({ [HOME]: '' });

    for (const [path, label] of [
      [writeZip(entries), 'b.png'],
      [writeZipWithPart(entries), `${PART}/b.png`],
    ] as const) {
      const expected = failed(`Cannot inspect ${path}: ${reason(label)}`);

      expect(run('checksums', path, '--json')).toEqual(expected);
      for (const paths of [
        [path, good],
        [good, path],
      ]) {
        expect(run('compare-checksums', ...paths)).toEqual(expected);
        expect(run('compare-checksums', ...paths, '--json')).toEqual(expected);
      }
    }
  });

  it('match checksums for an unreadable attachment in a folder, with and without --json', () => {
    const bad = writeFolder({ [HOME]: '', 'a.png': 'image', 'b.png': 'image', 'c.png': '' });
    chmodSync(join(bad, 'b.png'), 0);
    const good = writeFolder({ [HOME]: '' });
    const expected = failed('Cannot read b.png: EACCES');

    expect(run('checksums', bad, '--json')).toEqual(expected);
    for (const paths of [
      [bad, good],
      [good, bad],
    ]) {
      expect(run('compare-checksums', ...paths)).toEqual(expected);
      expect(run('compare-checksums', ...paths, '--json')).toEqual(expected);
    }
  });

  it('reports the old export error first when both exports are bad', () => {
    const missing = join(writeFolder({}), 'missing');
    const empty = writeFolder({});

    expect(run('compare-checksums', missing, empty)).toEqual(run('pages', missing));
    expect(run('compare-checksums', empty, missing)).toEqual(run('pages', empty));
  });

  it('reports an old attachment error before a missing new export', () => {
    const old = writeZip([{ name: HOME }, { name: 'b.png', content: 'image', checksum: 1 }]);
    const missing = join(writeFolder({}), 'missing');
    const expected = run('checksums', old, '--json');

    expect(expected.exitCode).toBe(1);
    expect(run('compare-checksums', old, missing)).toEqual(expected);
    expect(run('compare-checksums', old, missing, '--json')).toEqual(expected);
  });
});

describe('usage', () => {
  it('lists compare-checksums after compare-layout and names it in the sentences', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import compare <old> <new>\n  notnote-import compare-parents <old> <new>\n' +
        '  notnote-import compare-layout <old> <new>\n' +
        '  notnote-import compare-checksums <old> <new>\n' +
        '  notnote-import compare-manifest <old> <new>\n' +
        '  notnote-import compare-content <old> <new>\n  notnote-import compare-formatting <old> <new>\n' +
        '  notnote-import fidelity <folder>\n',
    );
    expect(stdout).toContain(
      '\nFor compare, compare-parents, compare-layout, compare-checksums, compare-content, compare-formatting, compare-block-types, compare-equations and compare-code-blocks, <old> and <new> are each a folder or a ZIP file, and the older export comes first.\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
  });
});
