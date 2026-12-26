import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { readProperties } from '../src/databases';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const CALL_ID = '11112222333344445555666677778888';
const WRITE_ID = '22223333444455556666777788889999';
const WORK_DB_ID = '3333444455556666777788889999aaaa';
const OTHER_DB_ID = '444455556666777788889999aaaabbbb';
const DATA_SOURCE_ID = '55556666777788889999aaaabbbbcccc';
const MAIL_ID = '6666777788889999aaaabbbbccccdddd';
const SITE_ID = '777788889999aaaabbbbccccddddeeee';
const HOME = `Home ${HOME_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const CALL = `Call ${CALL_ID}.html`;
const MAIL = `Mail ${MAIL_ID}.html`;
const SITE = `Site ${SITE_ID}.html`;
const WRITE = `Write ${WRITE_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const CSV = 'Name,Status\n';

const EXAMPLE: Files = {
  [HOME]: '',
  [TASKS]: CSV,
  [`Tasks/${CALL}`]: '<title>Call</title>',
  [`Tasks/${WRITE}`]: '<title>Write</title>',
};

const EXAMPLE_VALUE = {
  rowPages: [
    { title: 'Call', id: CALL_ID, databases: [{ title: 'Tasks', id: TASKS_ID }] },
    { title: 'Write', id: WRITE_ID, databases: [{ title: 'Tasks', id: TASKS_ID }] },
  ],
};

const SHARED: Files = {
  [`Tasks ${TASKS_ID}_Work ${DATA_SOURCE_ID}.csv`]: CSV,
  [`Tasks/Work ${WORK_DB_ID}.csv`]: CSV,
  [`Tasks/Work/${CALL}`]: '<title>Call</title>',
};

const SHARED_VALUE = {
  rowPages: [
    {
      title: 'Call',
      id: CALL_ID,
      databases: [
        { title: 'Tasks', id: TASKS_ID },
        { title: 'Work', id: WORK_DB_ID },
      ],
    },
  ],
};

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-row-pages-'));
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

function run(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

function rowPages(files: Files) {
  return run('row-pages', writeFolder({ [HOME]: '', ...files }));
}

function listed(databases: number, rowPageCount: number, ...lines: string[]) {
  return {
    exitCode: 0,
    stdout:
      (lines.length === 0 ? '' : `${lines.join('\n')}\n\n`) +
      `Databases:    ${databases}\n` +
      `Row pages:    ${rowPageCount}\n`,
    stderr: '',
  };
}

function printed(value: object) {
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function line(title: string, id: string, database = 'Tasks', databaseId = TASKS_ID): string {
  return `Row: ${title} -> https://app.notion.com/p/${id} (database: ${database} ${databaseId})`;
}

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  [
    'a ZIP with a part',
    (files) => writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
];

describe('the example', () => {
  it.each(SHAPES)('names each row page and its database, for %s', (_case, write) => {
    expect(run('row-pages', write(EXAMPLE))).toEqual(
      listed(1, 2, line('Call', CALL_ID), line('Write', WRITE_ID)),
    );
  });

  it.each(SHAPES)('is printed as JSON, for %s', (_case, write) => {
    expect(run('row-pages', write(EXAMPLE), '--json')).toEqual(printed(EXAMPLE_VALUE));
  });

  it('prints the same JSON with --json before the path or twice', () => {
    const folder = writeFolder(EXAMPLE);

    expect(run('row-pages', '--json', folder)).toEqual(printed(EXAMPLE_VALUE));
    expect(run('row-pages', '--json', folder, '--json')).toEqual(printed(EXAMPLE_VALUE));
  });
});

describe('a row page', () => {
  it('is the row page that readProperties returns, and nothing else', () => {
    const folder = writeFolder({
      [HOME]: '',
      [TASKS]: CSV,
      [`Tasks/${CALL}`]: '<title>Call</title>',
      [`Tasks/${MAIL}`]: '<title>Mail</title>',
      [`Tasks ${TASKS_ID}/${SITE}`]: '<title>Site</title>',
      [`Other/${CALL}`]: '',
      [`__MACOSX/Tasks/${CALL}`]: '',
      [`Tasks/Call/${MAIL}`]: '',
    });
    const fromRead = readProperties(folder, () => undefined);
    const result = run('row-pages', folder, '--json');

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    const listedPages = JSON.parse(result.stdout).rowPages as {
      readonly title: string;
      readonly id: string;
      readonly databases: readonly { readonly title: string; readonly id: string }[];
    }[];
    expect(listedPages).toHaveLength(fromRead.rowPages.length);
    expect(listedPages.map(({ id }) => id).sort()).toEqual(
      fromRead.rowPages.map(({ id }) => id).sort(),
    );
    expect(listedPages.flatMap(({ databases }) => databases.map(({ id }) => id)).sort()).toEqual(
      fromRead.rowPages.flatMap(({ databaseIds }) => [...databaseIds]).sort(),
    );
  });

  it.each<[string, Files]>([
    ['with the id', { [TASKS]: CSV, [`Tasks ${TASKS_ID}/${CALL}`]: '' }],
    [
      'with the id in upper case',
      { [TASKS]: CSV, [`Tasks ${TASKS_ID.toUpperCase()}/${CALL}`]: '' },
    ],
    ['with both ends of the id', { [TASKS]: CSV, [`Tasks aaaa-1111/${CALL}`]: '' }],
    ['with both ends of the id in upper case', { [TASKS]: CSV, [`Tasks AAAA-1111/${CALL}`]: '' }],
    ['with the title', { [TASKS]: CSV, [`Tasks/${CALL}`]: '' }],
    [
      'with the title, next to a CSV that is not at the top',
      { [`Home/a/${TASKS}`]: CSV, [`Home/a/Tasks/${CALL}`]: '' },
    ],
    [
      'next to the CSV that is not counted',
      {
        [`a/${TASKS}`]: CSV,
        [`b/Tasks ${TASKS_ID}_all.csv`]: CSV,
        [`a/Tasks/${CALL}`]: '',
      },
    ],
    [
      'of the only data source',
      { [`Tasks ${TASKS_ID}_Work ${DATA_SOURCE_ID}.csv`]: CSV, [`Tasks/Work/${CALL}`]: '' },
    ],
    [
      'of the only data source, in a folder with the id',
      {
        [`Tasks ${TASKS_ID}_Work ${DATA_SOURCE_ID}.csv`]: CSV,
        [`Tasks ${TASKS_ID}/Work/${CALL}`]: '',
      },
    ],
    [
      'of the only data source, in a folder with both ends of the id',
      {
        [`Tasks ${TASKS_ID}_Work ${DATA_SOURCE_ID}.csv`]: CSV,
        [`Tasks aaaa-1111/Work/${CALL}`]: '',
      },
    ],
    [
      'with the title, for a database with a data source',
      { [`Tasks ${TASKS_ID}_Work ${DATA_SOURCE_ID}.csv`]: CSV, [`Tasks/${CALL}`]: '' },
    ],
  ])('gives a row page in the folder %s', (_case, files) => {
    expect(rowPages(files)).toEqual(listed(1, 1, line('Call', CALL_ID)));
  });

  it.each<[string, string]>([
    ['next to the CSV', MAIL],
    ['in the folder of a row', `Tasks/Call/${MAIL}`],
    ['in the folder of a row with an id', `Tasks/Call ${CALL_ID}/${MAIL}`],
    ['in a folder with another name', `Projects/${MAIL}`],
    ['in a folder with the title in other case', `tasks/${MAIL}`],
    ['in a folder with a longer title', `Tasks 2/${MAIL}`],
    ['in a folder with another id', `Tasks ${OTHER_DB_ID}/${MAIL}`],
    ['in a folder with both ends of another id', `Tasks 9999-2222/${MAIL}`],
    ['in a folder with one end of the id', `Tasks aaaa-2222/${MAIL}`],
    ['in a folder with the id and another title', `Projects ${TASKS_ID}/${MAIL}`],
    ['in a folder with the title that is not next to the CSV', `Home/Tasks/${MAIL}`],
    ['in a subfolder that is no data source', `Tasks/Work/${MAIL}`],
    ['in a folder of the system', `__MACOSX/Tasks/${MAIL}`],
    ['with the id of the database', `Tasks/Tasks ${TASKS_ID}.html`],
    ['without an id', 'Tasks/Mail.html'],
  ])('gives no row page %s', (_case, name) => {
    const files = { [TASKS]: CSV, [name]: '' };

    expect(rowPages(files)).toEqual(listed(1, 0));
    expect(rowPages({ ...files, [`Tasks/${CALL}`]: '' })).toEqual(
      listed(1, 1, line('Call', CALL_ID)),
    );
  });

  it('gives no row page when two databases could own the title folder', () => {
    expect(
      rowPages({
        [TASKS]: CSV,
        [`Tasks ${OTHER_DB_ID}.csv`]: CSV,
        [`Tasks/${CALL}`]: '',
      }),
    ).toEqual(listed(2, 0));
  });

  it('ignores ordinary files, system files, sitemaps, attachments and leftover parts', () => {
    expect(
      rowPages({
        [TASKS]: CSV,
        [`Tasks/${CALL}`]: '',
        'index.html': '',
        'data.csv': '',
        'Tasks/picture.png': '',
        [`Tasks/Note ${MAIL_ID}.md`]: '',
        [`Tasks/Tasks ${TASKS_ID}.html`]: '',
        '.DS_Store': '',
        'Thumbs.db': '',
        [`__MACOSX/Tasks/${CALL}`]: '',
        'Tasks/Export-1-Part-1.zip': '',
      }),
    ).toEqual(listed(1, 1, line('Call', CALL_ID)));
  });

  it('keeps every database of a shared folder', () => {
    const path = writeFolder({ [HOME]: '', ...SHARED });

    expect(run('row-pages', path)).toEqual(
      listed(
        2,
        1,
        line('Call', CALL_ID, 'Tasks', TASKS_ID),
        line('Call', CALL_ID, 'Work', WORK_DB_ID),
      ),
    );
    expect(run('row-pages', path, '--json')).toEqual(printed(SHARED_VALUE));
  });

  it('counts each duplicate page entry', () => {
    expect(
      rowPages({
        [TASKS]: CSV,
        [`Tasks ${TASKS_ID}/${CALL}`]: '<title>Call</title>',
        [`Tasks aaaa-1111/${CALL}`]: '<title>Call</title>',
      }),
    ).toEqual(listed(1, 2, line('Call', CALL_ID), line('Call', CALL_ID)));
  });

  it('keeps path order for row pages with the same title and id', () => {
    const files = {
      [`a/Aaa ${OTHER_DB_ID}.csv`]: CSV,
      [`a/Aaa/${CALL}`]: '',
      [`b/Bbb ${WORK_DB_ID}.csv`]: CSV,
      [`b/Bbb/${CALL}`]: '',
    };

    expect(rowPages(files)).toEqual(
      listed(
        2,
        2,
        line('Call', CALL_ID, 'Aaa', OTHER_DB_ID),
        line('Call', CALL_ID, 'Bbb', WORK_DB_ID),
      ),
    );
  });

  it.each<[string, string, string, string]>([
    ['from the title tag', CALL, '<title>Call &amp; Write</title>', 'Call & Write'],
    ['from the filename without a title', CALL, '', 'Call'],
    ['from the filename with a blank title', CALL, '<title>  </title>', 'Call'],
    ['from a filename with spaces', `My Call ${CALL_ID}.html`, '', 'My Call'],
  ])('has a title %s', (_case, fileName, html, title) => {
    expect(rowPages({ [TASKS]: CSV, [`Tasks/${fileName}`]: html })).toEqual(
      listed(1, 1, line(title, CALL_ID)),
    );
  });

  it('sorts by title, then id', () => {
    expect(
      rowPages({
        [TASKS]: CSV,
        [`Tasks/${CALL}`]: '<title>Beta</title>',
        [`Tasks/${MAIL}`]: '<title>Alpha</title>',
        [`Tasks/${SITE}`]: '<title>Alpha</title>',
      }),
    ).toEqual(listed(1, 3, line('Alpha', MAIL_ID), line('Alpha', SITE_ID), line('Beta', CALL_ID)));
  });
});

describe('the totals', () => {
  it('counts databases that have no row page', () => {
    expect(
      rowPages({
        [TASKS]: CSV,
        [`Zoo ${OTHER_DB_ID}.csv`]: CSV,
        [`Tasks/${CALL}`]: '',
      }),
    ).toEqual(listed(2, 1, line('Call', CALL_ID)));
  });

  it('prints only the totals without row pages', () => {
    const folder = writeFolder({ [HOME]: '', [TASKS]: CSV });

    expect(run('row-pages', folder)).toEqual(listed(1, 0));
    expect(run('row-pages', folder, '--json')).toEqual(printed({ rowPages: [] }));
  });

  it('prints zero totals without databases or row pages', () => {
    const folder = writeFolder({ [HOME]: '' });

    expect(run('row-pages', folder)).toEqual(listed(0, 0));
    expect(run('row-pages', folder, '--json')).toEqual(printed({ rowPages: [] }));
  });
});

describe('what is printed', () => {
  it.each(SHAPES)('has no content of a page or CSV cells, for %s', (_case, write) => {
    const path = write({
      [HOME]: '<title>Home</title><div class="page-body">SECRET</div>',
      [TASKS]: 'Name,Status\nSECRET,SECRET\n',
      [`Tasks/${CALL}`]:
        '<title>Call</title><table class="properties">' +
        '<tr class="property-row property-row-text"><th>Status</th><td>SECRET</td></tr>' +
        '</table><div class="page-body">SECRET</div>',
    });
    const text = run('row-pages', path);
    const json = run('row-pages', path, '--json');

    expect(text).toEqual(listed(1, 1, line('Call', CALL_ID)));
    expect(json).toEqual(
      printed({
        rowPages: [{ title: 'Call', id: CALL_ID, databases: [{ title: 'Tasks', id: TASKS_ID }] }],
      }),
    );
    expect(text.stdout + text.stderr + json.stdout + json.stderr).not.toContain('SECRET');
  });

  it('has escapes for control characters, in text and JSON', () => {
    const folder = writeFolder({
      [HOME]: '',
      [`Ta\u001bsks ${TASKS_ID}.csv`]: 'Name\n',
      [`Ta\u001bsks/${CALL}`]: '<title>Call\n\u009b\u007fName</title>',
    });
    const from = `Ta\\u001bsks ${TASKS_ID}`;
    const json = run('row-pages', folder, '--json').stdout;

    expect(run('row-pages', folder)).toEqual(
      listed(
        1,
        1,
        `Row: Call\\u000a\\u009b\\u007fName -> https://app.notion.com/p/${CALL_ID} (database: ${from})`,
      ),
    );
    expect(json.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(json).toContain('Call\\n\\u009b\\u007fName');
    expect(JSON.parse(json)).toMatchObject({
      rowPages: [
        {
          title: 'Call\n\u009b\u007fName',
          databases: [{ title: 'Ta\u001bsks', id: TASKS_ID }],
        },
      ],
    });
  });
});

describe('errors', () => {
  const damaged = (name: string): ZipEntry => ({ name, content: 'SECRET', checksum: 1 });

  function unreadable(name: string): string {
    const folder = writeFolder(EXAMPLE);
    chmodSync(join(folder, name), 0);
    return folder;
  }

  it.each<[string, () => string[], RegExp]>([
    ['no path', () => [], /^NotNote importer\n/],
    ['an empty path', () => [''], /^NotNote importer\n/],
    ['two paths', () => [writeFolder(EXAMPLE), writeFolder(EXAMPLE)], /^NotNote importer\n/],
    ['a path and an extra argument', () => [writeFolder(EXAMPLE), '--jsn'], /^NotNote importer\n/],
    ['only an unknown option', () => ['--jsn'], /^Cannot inspect --jsn: it does not exist\n$/],
    ['a missing path', () => [newPath('no\npe')], /\\u000ape: it does not exist\n$/],
    ['an empty folder', () => [writeFolder({})], /^No Notion page found in /],
    ['a Markdown export', () => [writeFolder({ [`Home ${HOME_ID}.md`]: '' })], /Markdown export/],
    [
      'a damaged ZIP',
      () => {
        const path = newPath('export.zip');
        writeFileSync(path, buildZip(entriesOf(EXAMPLE)).subarray(0, -1));
        return [path];
      },
      /incomplete or damaged, download it again\n$/,
    ],
    [
      'a damaged row page in a ZIP',
      () => [writeZip([{ name: HOME }, { name: TASKS }, damaged(`Tasks/${CALL}`)])],
      /incomplete or damaged \(Tasks\/Call .+\), download it again\n$/,
    ],
    [
      'a damaged row page in a part',
      () => [
        writeZip([
          {
            name: PART,
            content: buildZip([{ name: HOME }, { name: TASKS }, damaged(`Tasks/${CALL}`)]),
          },
        ]),
      ],
      /incomplete or damaged \(.*Tasks\/Call .+\), download it again\n$/,
    ],
    ['an unreadable row page', () => [unreadable(`Tasks/${CALL}`)], /^Cannot read .+: EACCES\n$/],
    ['an unreadable CSV', () => [unreadable(TASKS)], /^Cannot read .+: EACCES\n$/],
    [
      'a header with an open quote',
      () => [writeFolder({ [HOME]: '', [TASKS]: 'Name,"SECRET\nA,SECRET\n' })],
      /a quote in its header is not closed\n$/,
    ],
    [
      'a CSV with a wrong CRC-32',
      () => [writeZip([{ name: HOME }, { name: TASKS, content: 'Name\nSECRET\n', checksum: 1 }])],
      /incomplete or damaged \(Tasks .+\.csv\), download it again\n$/,
    ],
    [
      'an encrypted CSV',
      () => [writeZip([{ name: HOME }, { name: TASKS, content: 'Name\n', flags: 1 }])],
      /is encrypted/,
    ],
    [
      'a CSV with an unsupported compression method',
      () => [writeZip([{ name: HOME }, { name: TASKS, content: 'Name\n', method: 14 }])],
      /uses compression method 14/,
    ],
  ])('are those of properties and relations for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('row-pages', ...args);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(result).toEqual(run('properties', ...args));
    expect(result).toEqual(run('relations', ...args));
    expect(run('row-pages', ...args, '--json')).toEqual(result);
    expect(run('row-pages', '--json', ...args)).toEqual(result);
  });

  it('prints usage with --json alone', () => {
    const result = run('row-pages', '--json');

    expect(result).toEqual(run('properties', '--json'));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: `${usage()}\n` });
  });

  it('treats --json before the command as an unknown command', () => {
    const result = run('--json', 'row-pages', writeFolder(EXAMPLE));

    expect(result).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringMatching(/^Unknown command: --json\n\n/),
    });
  });

  it('does not print CSV cells from a malformed header', () => {
    const folder = writeFolder({ [HOME]: '', [TASKS]: 'Name,"SECRET\nA,SECRET\n' });
    const result = run('row-pages', folder);

    expect(result).toEqual(run('properties', folder));
    expect(result.stderr).not.toContain('SECRET');
  });

  it('ignores damaged files that are not row pages or chosen CSVs', () => {
    const path = writeZip([
      { name: HOME, content: '<title>Home</title>', checksum: 1 },
      { name: TASKS, content: CSV },
      { name: `Tasks/${CALL}`, content: '<title>Call</title>' },
      { name: 'index.html', content: 'x', checksum: 1 },
      { name: 'Tasks/picture.png', content: 'x', checksum: 1 },
      { name: `Tasks/Call/${MAIL}`, content: 'x', checksum: 1 },
      { name: `__MACOSX/Tasks/${CALL}`, content: 'x', checksum: 1 },
    ]);

    expect(run('row-pages', path)).toEqual(listed(1, 1, line('Call', CALL_ID)));
  });
});

describe('usage', () => {
  it('lists both forms after backlinks, and names row-pages in both sentences', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import backlinks <folder>\n' +
        '  notnote-import backlinks <export.zip>\n' +
        '  notnote-import row-pages <folder>\n' +
        '  notnote-import row-pages <export.zip>\n' +
        '  notnote-import page-parents <folder>\n' +
        '  notnote-import page-parents <export.zip>\n' +
        '  notnote-import page-tree <folder>\n' +
        '  notnote-import page-tree <export.zip>\n  notnote-import missing-pages <folder>\n  notnote-import missing-pages <export.zip>\n' +
        '  notnote-import placeholders <folder>\n' +
        '  notnote-import placeholders <export.zip>\n' +
        '  notnote-import duplicate-titles <folder>\n' +
        '  notnote-import duplicate-titles <export.zip>\n' +
        '  notnote-import compare <old> <new>\n  notnote-import compare-parents <old> <new>\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors or equations to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors and equations work so far. ',
    );
  });
});
