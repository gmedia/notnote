import { chmodSync, closeSync, openSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { usage } from '../src/cli';
import {
  buildZip,
  END_RECORD_SIZE,
  entriesOf,
  inspectFolder,
  inspectPath,
  inspectZip,
  type Files,
  type ZipEntry,
} from './zip-helpers';

const HOME = 'Home 0123456789abcdef0123456789abcdef.html';
const CHILD = 'Home/Child 99998888777766665555444433332222.html';
const TASKS = 'Home/Tasks aaaabbbbccccddddeeeeffff00001111.csv';
const GONE_ID = 'fedcba9876543210fedcba9876543210';
const PART = 'Export-1-Part-1.zip';
const PAGE = { name: HOME, content: '<img src="1.png">' };
const IMAGE = { name: '1.png' };

const COMPLETE: Files = {
  [HOME]: `<a href="${encodeURI(CHILD)}">Child</a><a href="${encodeURI(TASKS)}">Tasks</a>
    <img src="Home/caf%C3%A9.png">`,
  'index.html': `<a href="${HOME}">Home</a>`,
  '.DS_Store': 'x',
  [CHILD]: `<a href="../${HOME}">Home</a><img src="1.png">`,
  [TASKS]: 'Name\n',
  'Home/caf\u00e9.png': 'image',
  'Home/1.png': 'image',
  '__MACOSX/Home/1.png': 'x',
};
const INCOMPLETE: Files = {
  ...COMPLETE,
  'index.html': '<a href="gone.html">Gone</a>',
  [CHILD]: `<a href="../${HOME}">Home</a><img src="gone.png">
    <img src="https://file.notion.so/a.png?signature=made-up">
    <a href="https://www.notion.so/Gone-${GONE_ID}">Gone</a>`,
};

const SHAPES: [string, (files: Files) => Buffer][] = [
  ['a plain ZIP', (files) => buildZip(entriesOf(files))],
  [
    'a ZIP with an archive comment',
    (files) => buildZip(entriesOf(files), `PK\u0005\u0006${'made up '.repeat(5)}`),
  ],
  [
    'a ZIP with folder entries',
    (files) =>
      buildZip([
        { name: 'Home/', stored: true },
        ...entriesOf(files),
        { name: `Empty ${GONE_ID}/`, stored: true },
      ]),
  ],
  [
    'a ZIP with one compressed part',
    (files) => buildZip([{ name: PART, content: buildZip(entriesOf(files)) }]),
  ],
  [
    'a ZIP with one stored part',
    (files) => buildZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
  [
    'a ZIP with two parts whose pages link to each other',
    (files) => {
      const entries = entriesOf(files);
      return buildZip([
        { name: PART, content: buildZip(entries.slice(0, 3)) },
        { name: 'Export-1-Part-2.zip', content: buildZip(entries.slice(3)), stored: true },
      ]);
    },
  ],
];

function found(pages: number, attachments: number, links: string) {
  return {
    exitCode: 0,
    stdout: [
      `Pages:        ${pages} (including database rows)`,
      'Databases:    0',
      `Attachments:  ${attachments}`,
      `Local links:  ${links}`,
      '',
    ].join('\n'),
    stderr: '',
  };
}

function failure(message: string) {
  return { exitCode: 1, stdout: '', stderr: `${message}\n` };
}

function damaged(entry?: string) {
  const cause = entry === undefined ? '' : ` (${entry})`;
  return failure(
    `Cannot inspect export.zip: the file is incomplete or damaged${cause}, download it again`,
  );
}

function unsupported(reason: string) {
  return failure(
    `Cannot inspect export.zip: ${reason}, unzip it and its parts into one folder and inspect that`,
  );
}

function withEndField(bytes: Buffer, offset: number, value: number, size: 2 | 4): Buffer {
  const copy = Buffer.from(bytes);
  copy.writeUIntLE(value, copy.length - END_RECORD_SIZE + offset, size);
  return copy;
}

function withoutSignature(bytes: Buffer, signature: string): Buffer {
  const copy = Buffer.from(bytes);
  copy.fill(0, copy.indexOf(signature), copy.indexOf(signature) + signature.length);
  return copy;
}

function withZip64Locator(bytes: Buffer): Buffer {
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50);
  const end = bytes.length - END_RECORD_SIZE;
  return Buffer.concat([bytes.subarray(0, end), locator, bytes.subarray(end)]);
}

function inPart(entry: ZipEntry): ZipEntry {
  return { name: PART, content: buildZip([entry]) };
}

describe('a ZIP gives the same result as its folder', () => {
  it.each(SHAPES)('with nothing missing, for %s', (_case, build) => {
    const result = inspectZip(build(COMPLETE));

    expect(result).toEqual(inspectFolder(COMPLETE));
    expect(result).toEqual({
      exitCode: 0,
      stdout:
        'Pages:        2 (including database rows)\n' +
        'Databases:    1\n' +
        'Attachments:  2\n' +
        'Local links:  6, 0 missing\n',
      stderr: '',
    });
  });

  it.each(SHAPES)('with a missing, an expiring and an outside link, for %s', (_case, build) => {
    const result = inspectZip(build(INCOMPLETE));

    expect(result).toEqual(inspectFolder(INCOMPLETE));
    expect(result).toEqual({
      exitCode: 2,
      stdout:
        `Missing: ${CHILD} -> Home/gone.png\n` +
        'Missing: index.html -> gone.html\n' +
        `Expiring: ${CHILD} -> https://file.notion.so/a.png\n` +
        `Outside: ${CHILD} -> https://www.notion.so/Gone-${GONE_ID}\n` +
        '\n' +
        'Pages:        2 (including database rows)\n' +
        'Databases:    1\n' +
        'Attachments:  2\n' +
        'Local links:  6, 2 missing\n' +
        "Expiring:     1 (links to Notion's file servers)\n" +
        'Outside:      1 (links to Notion pages that are not in this folder)\n',
      stderr: '',
    });
  });

  it.each([
    [
      'a Markdown export',
      { [HOME.replace('.html', '.md')]: '# Home' },
      'this is a Markdown export, export it from Notion as HTML',
    ],
    ['no files', {}, 'no file is named "<title> <id>.html"'],
  ])('for %s', (_case, files: Files, reason) => {
    const result = inspectZip(buildZip(entriesOf(files)));

    expect(result).toEqual(failure(`No Notion page found in export.zip: ${reason}`));
    expect(result.stderr.replace('export.zip', 'export')).toBe(inspectFolder(files).stderr);
  });

  it('for a name in upper case', () => {
    expect(inspectZip(buildZip([PAGE, IMAGE]), 'EXPORT.ZIP')).toEqual(found(1, 1, '1, 0 missing'));
  });
});

describe('parts', () => {
  it.each([PART, 'ExportBlock-1-Part-1.zip', 'export-1-part-1.ZIP'])(
    'opens %s and does not count it',
    (name) => {
      const zip = buildZip([{ name, content: buildZip([PAGE, IMAGE]) }]);

      expect(inspectZip(zip)).toEqual(found(1, 1, '1, 0 missing'));
    },
  );

  it.each(['files.zip', 'files-1.zip', 'Part-1.zip', 'Home/a-Part-1.zip'])(
    'counts %s as an attachment',
    (name) => {
      const zip = buildZip([PAGE, IMAGE, { name, content: buildZip([{ name: CHILD }]) }]);

      expect(inspectZip(zip)).toEqual(found(1, 2, '1, 0 missing'));
    },
  );

  it('counts a part inside a part as an attachment', () => {
    const inner = { name: 'ExportBlock-2-Part-1.zip', content: buildZip([{ name: CHILD }]) };
    const zip = buildZip([{ name: PART, content: buildZip([PAGE, IMAGE, inner]) }]);

    expect(inspectZip(zip)).toEqual(found(1, 2, '1, 0 missing'));
  });

  it.each(['Export-2-Part-1.zip', PART])(
    'counts an uploaded %s inside a part as an attachment and does not open it',
    (name) => {
      const upload = { name, content: buildZip([{ name: CHILD }]) };
      const zip = buildZip([{ name: PART, content: buildZip([PAGE, IMAGE, upload]) }]);

      expect(inspectZip(zip)).toEqual(found(1, 2, '1, 0 missing'));
    },
  );

  const old = { name: HOME, content: '<img src="old.png">' };
  const part2 = { name: 'Export-1-Part-2.zip', content: buildZip([old, IMAGE]) };
  const part10 = { name: 'Export-1-Part-10.zip', content: buildZip([PAGE, IMAGE]) };

  it.each([
    ['part 10 over part 2', [part2, part10]],
    ['part 10 over part 2 when it comes first', [part10, part2]],
    ['a part over the given ZIP', [part10, old]],
    ['the later of two entries with one name', [old, PAGE, IMAGE]],
  ])('counts a path once and takes %s', (_case, entries) => {
    expect(inspectZip(buildZip(entries))).toEqual(found(1, 1, '1, 0 missing'));
  });
});

describe('damaged files', () => {
  const plain = buildZip([PAGE, IMAGE]);
  const inner = buildZip([PAGE]);
  const withStoredPart = buildZip([{ name: PART, content: inner, stored: true }]);
  const checksum = 1;

  it.each<[string, Buffer]>([
    ['an empty file', Buffer.alloc(0)],
    ['a short file that is not a ZIP', Buffer.from('made up')],
    ['a file that is not a ZIP', Buffer.from('made up '.repeat(100))],
    ['a ZIP without its first byte', plain.subarray(1)],
    ['a ZIP without its first entry', plain.subarray(plain.indexOf('PK\u0003\u0004', 1))],
    ['a ZIP without its last byte', plain.subarray(0, -1)],
    ['a ZIP cut in its comment', buildZip([PAGE], 'made up').subarray(0, -1)],
    ['a ZIP cut in its first half', plain.subarray(0, plain.length / 2)],
    [
      'a ZIP cut after a stored part',
      withStoredPart.subarray(0, withStoredPart.indexOf(inner) + inner.length),
    ],
    ['a ZIP that counts too few files', withEndField(plain, 10, 1, 2)],
    ['a ZIP that counts too many files', withEndField(plain, 10, 3, 2)],
    ['a ZIP with a wrong size of the list', withEndField(plain, 12, 1, 4)],
    ['a ZIP whose list is overwritten', withoutSignature(plain, 'PK\u0001\u0002')],
    ['one piece of a split ZIP', withEndField(plain, 4, 1, 2)],
  ])('refuses %s', (_case, bytes) => {
    expect(inspectZip(bytes)).toEqual(damaged());
  });

  it.each<[string, ZipEntry, string]>([
    ['a compressed page with a wrong CRC-32', { ...PAGE, checksum }, HOME],
    ['a stored page with a wrong CRC-32', { ...PAGE, checksum, stored: true }, HOME],
    ['a compressed part with a wrong CRC-32', { ...inPart(PAGE), checksum }, PART],
    ['a stored part with a wrong CRC-32', { ...inPart(PAGE), checksum, stored: true }, PART],
    ['a page in a part with a wrong CRC-32', inPart({ ...PAGE, checksum }), `${PART}/${HOME}`],
    ['a compressed page above its declared size', { ...PAGE, size: 16 }, HOME],
    ['a compressed page below its declared size', { ...PAGE, size: 18 }, HOME],
    ['a stored page above its declared size', { ...PAGE, size: 16, stored: true }, HOME],
    ['a stored page below its declared size', { ...PAGE, size: 18, stored: true }, HOME],
    ['a page of one byte that declares none', { name: HOME, content: 'x', size: 0 }, HOME],
    ['a page that is not compressed data', { ...PAGE, packed: Buffer.from('\u0007') }, HOME],
    [
      'a page whose compressed data is cut',
      { ...PAGE, packed: deflateRawSync(PAGE.content).subarray(0, -4) },
      HOME,
    ],
    ['a page whose data goes on after the end', { ...PAGE, packedSize: 10_000 }, HOME],
    ['a page of a few bytes that declares almost 4 GiB', { ...PAGE, size: 2 ** 32 - 2 }, HOME],
    ['a page whose data is somewhere else', { ...PAGE, headerStart: 1 }, HOME],
    ['a page whose data is after the end', { ...PAGE, headerStart: 2 ** 31 }, HOME],
    ['a part that is not a ZIP', { name: PART, content: 'made up' }, PART],
    ['a part that is cut', { name: PART, content: inner.subarray(0, -1) }, PART],
    ['a stored part that declares 2 GiB', { ...inPart(PAGE), stored: true, size: 2 ** 31 }, PART],
  ])('names %s', (_case, entry, name) => {
    expect(inspectZip(buildZip([entry, IMAGE]))).toEqual(damaged(name));
  });

  it('names a page whose own header is overwritten', () => {
    expect(inspectZip(withoutSignature(plain, 'PK\u0003\u0004'))).toEqual(damaged(HOME));
  });
});

describe('unsupported files', () => {
  const MAX_UINT32 = 2 ** 32 - 1;
  const plain = buildZip([PAGE, IMAGE]);

  it.each<[string, ZipEntry, string]>([
    ['an encrypted page', { ...PAGE, flags: 1, checksum: 1 }, `${HOME} is encrypted`],
    ['an encrypted part', { ...inPart(PAGE), flags: 1 }, `${PART} is encrypted`],
    ['an encrypted page in a part', inPart({ ...PAGE, flags: 1 }), `${PART}/${HOME} is encrypted`],
    ['a page with method 14', { ...PAGE, method: 14 }, `${HOME} uses compression method 14`],
    ['a part with method 6', { ...inPart(PAGE), method: 6 }, `${PART} uses compression method 6`],
    ['a ZIP64 size', { ...PAGE, size: MAX_UINT32 }, 'it uses ZIP64'],
    ['a ZIP64 packed size', { ...PAGE, packedSize: MAX_UINT32 }, 'it uses ZIP64'],
    ['a ZIP64 disk', { ...PAGE, disk: 0xffff }, 'it uses ZIP64'],
    ['a ZIP64 position', { ...PAGE, headerStart: MAX_UINT32 }, 'it uses ZIP64'],
    ['a ZIP64 size in a part', inPart({ ...PAGE, size: MAX_UINT32 }), `${PART} uses ZIP64`],
    ['a ZIP64 part', { name: PART, content: withZip64Locator(plain) }, `${PART} uses ZIP64`],
  ])('refuses %s', (_case, entry, reason) => {
    expect(inspectZip(buildZip([entry, IMAGE]))).toEqual(unsupported(reason));
  });

  it.each<[string, Buffer]>([
    ['locator', withZip64Locator(plain)],
    ['number of files', withEndField(plain, 10, 0xffff, 2)],
    ['size of the list', withEndField(plain, 12, MAX_UINT32, 4)],
    ['position of the list', withEndField(plain, 16, MAX_UINT32, 4)],
  ])('refuses a ZIP64 %s', (_case, bytes) => {
    expect(inspectZip(bytes)).toEqual(unsupported('it uses ZIP64'));
  });

  it.each<[string | Buffer, string]>([
    [Buffer.from('caf\u00e9.png', 'latin1'), 'the name caf\ufffd.png is not valid UTF-8'],
    ['Home\\a.png', 'the name Home\\a.png contains a backslash'],
    ['/a.png', 'the name /a.png is an absolute path'],
    ['C:/a.png', 'the name C:/a.png is an absolute path'],
    ['c:/', 'the name c:/ is an absolute path'],
    ['', 'the name  has an empty, "." or ".." segment'],
    ['Home//a.png', 'the name Home//a.png has an empty, "." or ".." segment'],
    ['Home//', 'the name Home// has an empty, "." or ".." segment'],
    ['./a.png', 'the name ./a.png has an empty, "." or ".." segment'],
    ['Home/../a.png', 'the name Home/../a.png has an empty, "." or ".." segment'],
    ['..', 'the name .. has an empty, "." or ".." segment'],
  ])('refuses the name %s', (name, reason) => {
    expect(inspectZip(buildZip([PAGE, { name }]))).toEqual(unsupported(reason));
  });

  it('accepts a page with a colon or dots in its title', () => {
    const zip = buildZip([
      { name: `A: notes ${GONE_ID}.html` },
      { name: `..and more ${GONE_ID}.html` },
    ]);

    expect(inspectZip(zip)).toEqual(found(2, 0, '0, 0 missing'));
  });

  it('refuses a file of 2 GiB', () => {
    const result = inspectPath('export.zip', (path) => {
      closeSync(openSync(path, 'w'));
      truncateSync(path, 2 ** 31);
    });

    expect(result).toEqual(unsupported('it is 2 GiB or larger'));
  });

  it('refuses compressed parts that together declare 2 GiB, and not one byte less', () => {
    const parts = (secondSize: number) =>
      buildZip([
        { ...inPart(PAGE), size: 2 ** 30 },
        { ...inPart(PAGE), name: 'Export-1-Part-2.zip', size: secondSize },
      ]);

    expect(inspectZip(parts(2 ** 30))).toEqual(
      unsupported('its compressed parts expand to 2 GiB or more'),
    );
    expect(inspectZip(parts(2 ** 30 - 1))).toEqual(damaged(PART));
  });
});

describe('attachments', () => {
  it.each<[string, Partial<ZipEntry>]>([
    ['a wrong CRC-32', { checksum: 1 }],
    ['an unknown method', { method: 99 }],
    ['a wrong size', { size: 1_000 }],
    ['encryption', { flags: 1 }],
  ])('uses only the name of a file with %s', (_case, fields) => {
    const zip = buildZip([PAGE, { ...IMAGE, content: 'image', ...fields }]);

    expect(inspectZip(zip)).toEqual(found(1, 1, '1, 0 missing'));
  });
});

describe('choosing between a folder and a ZIP', () => {
  it('does not open a device whose name ends in .zip', () => {
    expect(inspectPath('x.zip', (path) => symlinkSync('/dev/null', path))).toEqual(
      failure('Cannot inspect x.zip: it is not a folder'),
    );
  });

  it('names a ZIP that cannot be read', () => {
    const result = inspectPath('export.zip', (path) => {
      writeFileSync(path, buildZip([PAGE]));
      chmodSync(path, 0);
    });

    expect(result).toEqual(failure('Cannot read export.zip: EACCES'));
  });

  it('guard: does not open a ZIP with another extension', () => {
    expect(inspectZip(buildZip([PAGE]), 'export.zip.bak')).toEqual(
      failure('Cannot inspect export.zip.bak: it is not a folder'),
    );
  });

  it('lists both forms in the usage', () => {
    expect(usage()).toContain(
      '\n  notnote-import inspect <folder>\n  notnote-import inspect <export.zip>\n',
    );
  });
});
