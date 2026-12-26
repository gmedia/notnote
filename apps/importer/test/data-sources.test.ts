import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const WORK_ID = '11112222333344445555666677778888';
const PRIVATE_ID = 'fedcba9876543210fedcba9876543210';
const OTHER_ID = '99998888777766665555444433332222';
const THIRD_ID = '3333444455556666777788889999aaaa';
const FOURTH_ID = '444455556666777788889999aaaabbbb';
const HOME = `Home ${HOME_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const ALL_TASKS = `Tasks ${TASKS_ID}_all.csv`;
const WORK = `Tasks ${TASKS_ID}_Work ${WORK_ID}.csv`;
const ALL_WORK = `Tasks ${TASKS_ID}_Work ${WORK_ID}_all.csv`;
const PRIVATE = `Tasks ${TASKS_ID}_Private ${PRIVATE_ID}.csv`;
const PART = 'Export-1-Part-1.zip';
const CSV = 'Name\nA\n';

const EXAMPLE: Files = {
  [HOME]: '',
  [TASKS]: CSV,
  [PRIVATE]: CSV,
  [WORK]: 'Name\nA\nB\n',
};

const EXAMPLE_VALUE = {
  dataSources: [
    {
      database: { title: 'Tasks', id: TASKS_ID },
      title: 'Private',
      id: PRIVATE_ID,
      rows: 1,
    },
    {
      database: { title: 'Tasks', id: TASKS_ID },
      title: 'Work',
      id: WORK_ID,
      rows: 2,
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
  const parent = mkdtempSync(join(tmpdir(), 'notnote-data-sources-'));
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

function dataSources(files: Files) {
  return run('data-sources', writeFolder({ [HOME]: '', ...files }));
}

function listed(databases: number, dataSourceCount: number, ...lines: string[]) {
  return {
    exitCode: 0,
    stdout:
      (lines.length === 0 ? '' : `${lines.join('\n')}\n\n`) +
      `Databases:    ${databases}\n` +
      `Data sources: ${dataSourceCount}\n`,
    stderr: '',
  };
}

function printed(value: object) {
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function line(
  database: string,
  databaseId: string,
  source: string,
  sourceId: string,
  rows: number,
): string {
  const name = source === '' ? '' : `${source} `;
  return `Data source: ${database} ${databaseId} -> ${name}${sourceId} (rows: ${rows})`;
}

function csv(rows: number): string {
  return `Name\n${'A\n'.repeat(rows)}`;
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
  it.each(SHAPES)('lists each data source and its rows, for %s', (_case, write) => {
    expect(run('data-sources', write(EXAMPLE))).toEqual(
      listed(
        1,
        2,
        line('Tasks', TASKS_ID, 'Private', PRIVATE_ID, 1),
        line('Tasks', TASKS_ID, 'Work', WORK_ID, 2),
      ),
    );
  });

  it.each(SHAPES)('is printed as JSON, for %s', (_case, write) => {
    expect(run('data-sources', write(EXAMPLE), '--json')).toEqual(printed(EXAMPLE_VALUE));
  });

  it('prints the same JSON with --json before the path or twice', () => {
    const folder = writeFolder(EXAMPLE);

    expect(run('data-sources', '--json', folder)).toEqual(printed(EXAMPLE_VALUE));
    expect(run('data-sources', '--json', folder, '--json')).toEqual(printed(EXAMPLE_VALUE));
    expect(run('data-sources', folder, '--json', '--json')).toEqual(printed(EXAMPLE_VALUE));
  });
});

describe('the list', () => {
  it('lists one data source', () => {
    expect(dataSources({ [WORK]: csv(2) })).toEqual(
      listed(1, 1, line('Tasks', TASKS_ID, 'Work', WORK_ID, 2)),
    );
  });

  it('lists a data source with an _all.csv', () => {
    expect(dataSources({ [WORK]: csv(2), [ALL_WORK]: csv(5) })).toEqual(
      listed(1, 1, line('Tasks', TASKS_ID, 'Work', WORK_ID, 5)),
    );
  });

  it('does not list a plain file that wins over one data source', () => {
    expect(dataSources({ [TASKS]: csv(4), [WORK]: csv(2) })).toEqual(listed(1, 0));
    expect(
      run('data-sources', writeFolder({ [HOME]: '', [TASKS]: csv(4), [WORK]: csv(2) }), '--json'),
    ).toEqual(printed({ dataSources: [] }));
  });

  it('does not list a plain-only database', () => {
    expect(dataSources({ [TASKS]: csv(1) })).toEqual(listed(1, 0));
    expect(dataSources({ [ALL_TASKS]: csv(1) })).toEqual(listed(1, 0));
  });

  it('lists two and three data sources', () => {
    expect(dataSources({ [PRIVATE]: csv(1), [WORK]: csv(2) })).toEqual(
      listed(
        1,
        2,
        line('Tasks', TASKS_ID, 'Private', PRIVATE_ID, 1),
        line('Tasks', TASKS_ID, 'Work', WORK_ID, 2),
      ),
    );
    expect(
      dataSources({
        [`a/${WORK}`]: csv(2),
        [`b/${PRIVATE}`]: csv(1),
        [`c/Tasks ${TASKS_ID}_Third ${THIRD_ID}.csv`]: csv(4),
      }),
    ).toEqual(
      listed(
        1,
        3,
        line('Tasks', TASKS_ID, 'Private', PRIVATE_ID, 1),
        line('Tasks', TASKS_ID, 'Third', THIRD_ID, 4),
        line('Tasks', TASKS_ID, 'Work', WORK_ID, 2),
      ),
    );
  });

  it('lists the data sources when a plain file is next to two of them', () => {
    expect(
      dataSources({ [TASKS]: csv(9), [ALL_TASKS]: csv(9), [PRIVATE]: csv(1), [WORK]: csv(2) }),
    ).toEqual(
      listed(
        1,
        2,
        line('Tasks', TASKS_ID, 'Private', PRIVATE_ID, 1),
        line('Tasks', TASKS_ID, 'Work', WORK_ID, 2),
      ),
    );
  });

  it('keeps an unnamed data source as an empty JSON title and omits it in text', () => {
    const files = {
      [`Tasks ${TASKS_ID}_ ${WORK_ID}.csv`]: csv(2),
      [PRIVATE]: csv(1),
    };

    expect(dataSources(files)).toEqual(
      listed(
        1,
        2,
        line('Tasks', TASKS_ID, '', WORK_ID, 2),
        line('Tasks', TASKS_ID, 'Private', PRIVATE_ID, 1),
      ),
    );
    expect(run('data-sources', writeFolder({ [HOME]: '', ...files }), '--json')).toEqual(
      printed({
        dataSources: [
          {
            database: { title: 'Tasks', id: TASKS_ID },
            title: '',
            id: WORK_ID,
            rows: 2,
          },
          {
            database: { title: 'Tasks', id: TASKS_ID },
            title: 'Private',
            id: PRIVATE_ID,
            rows: 1,
          },
        ],
      }),
    );
  });

  it('prints ids in lower case and accepts .CSV', () => {
    expect(
      dataSources({
        [`Tasks ${TASKS_ID.toUpperCase()}_Work ${WORK_ID.toUpperCase()}.CSV`]: csv(1),
      }),
    ).toEqual(listed(1, 1, line('Tasks', TASKS_ID, 'Work', WORK_ID, 1)));
  });

  it('collapses duplicate copies of one data source and takes the first path', () => {
    expect(
      dataSources({
        [`b/Old ${TASKS_ID}_Work ${WORK_ID}.csv`]: csv(1),
        [`a/New ${TASKS_ID}_Work ${WORK_ID}.csv`]: csv(2),
      }),
    ).toEqual(listed(1, 1, line('New', TASKS_ID, 'Work', WORK_ID, 2)));
  });

  it('does not list files that are not named like a database or data source', () => {
    expect(
      dataSources({
        [WORK]: csv(2),
        [PRIVATE]: csv(1),
        'data.csv': csv(9),
        [`${WORK_ID}.csv`]: csv(9),
        [`Work ${WORK_ID}_copy.csv`]: csv(9),
        [`Tasks ${TASKS_ID}_Work ${WORK_ID}_ALL.csv`]: csv(9),
        [`Tasks ${TASKS_ID}_Work ${WORK_ID.slice(1)}.csv`]: csv(9),
      }),
    ).toEqual(
      listed(
        1,
        2,
        line('Tasks', TASKS_ID, 'Private', PRIVATE_ID, 1),
        line('Tasks', TASKS_ID, 'Work', WORK_ID, 2),
      ),
    );
  });
});

describe('rows', () => {
  it.each([
    ['', 0],
    ['Name', 0],
    ['Name\n', 0],
    ['Name\nA', 1],
    ['Name\r\nA\r\n', 1],
    ['Name\n"a\nb"\n"c\r\nd"', 2],
    ['Name\n"a ""b\n"" c"\nd', 2],
    ['"Na\nme"\nA', 1],
  ])('of %j are %i', (content, rows) => {
    expect(dataSources({ [WORK]: content })).toEqual(
      listed(1, 1, line('Tasks', TASKS_ID, 'Work', WORK_ID, rows)),
    );
  });

  it('come from the winning _all.csv for each data source', () => {
    expect(dataSources({ [WORK]: csv(2), [ALL_WORK]: csv(5), [PRIVATE]: csv(1) })).toEqual(
      listed(
        1,
        2,
        line('Tasks', TASKS_ID, 'Private', PRIVATE_ID, 1),
        line('Tasks', TASKS_ID, 'Work', WORK_ID, 5),
      ),
    );
  });
});

describe('order', () => {
  it('sorts databases and their data sources by title, then id', () => {
    expect(
      dataSources({
        [`Beta ${OTHER_ID}_Zoo ${FOURTH_ID}.csv`]: csv(1),
        [`Beta ${OTHER_ID}_Alpha ${THIRD_ID}.csv`]: csv(2),
        [`Alpha ${TASKS_ID}_Zulu ${WORK_ID}.csv`]: csv(3),
        [`Beta ${OTHER_ID}_ ${PRIVATE_ID}.csv`]: csv(4),
        [`Alpha ${TASKS_ID}_Same ${FOURTH_ID}.csv`]: csv(5),
        [`Alpha ${TASKS_ID}_Same ${THIRD_ID}.csv`]: csv(6),
      }),
    ).toEqual(
      listed(
        2,
        6,
        line('Alpha', TASKS_ID, 'Same', THIRD_ID, 6),
        line('Alpha', TASKS_ID, 'Same', FOURTH_ID, 5),
        line('Alpha', TASKS_ID, 'Zulu', WORK_ID, 3),
        line('Beta', OTHER_ID, '', PRIVATE_ID, 4),
        line('Beta', OTHER_ID, 'Alpha', THIRD_ID, 2),
        line('Beta', OTHER_ID, 'Zoo', FOURTH_ID, 1),
      ),
    );
  });

  it('sorts databases with the same title by id', () => {
    expect(
      dataSources({
        [`Same ${FOURTH_ID}_One ${WORK_ID}.csv`]: csv(1),
        [`Same ${THIRD_ID}_Two ${PRIVATE_ID}.csv`]: csv(2),
      }),
    ).toEqual(
      listed(
        2,
        2,
        line('Same', THIRD_ID, 'Two', PRIVATE_ID, 2),
        line('Same', FOURTH_ID, 'One', WORK_ID, 1),
      ),
    );
  });
});

describe('the totals', () => {
  it('count all databases, including plain-only databases', () => {
    expect(
      dataSources({
        [PRIVATE]: csv(1),
        [WORK]: csv(2),
        [`Plain ${OTHER_ID}.csv`]: csv(3),
      }),
    ).toEqual(
      listed(
        2,
        2,
        line('Tasks', TASKS_ID, 'Private', PRIVATE_ID, 1),
        line('Tasks', TASKS_ID, 'Work', WORK_ID, 2),
      ),
    );
  });

  it('print only the totals without data sources', () => {
    expect(dataSources({ [TASKS]: csv(1) })).toEqual(listed(1, 0));
    expect(run('data-sources', writeFolder({ [HOME]: '', [TASKS]: csv(1) }), '--json')).toEqual(
      printed({ dataSources: [] }),
    );
  });

  it('print zero totals without databases or data sources', () => {
    const folder = writeFolder({ [HOME]: '' });

    expect(run('data-sources', folder)).toEqual(listed(0, 0));
    expect(run('data-sources', folder, '--json')).toEqual(printed({ dataSources: [] }));
  });
});

describe('what is printed', () => {
  it.each(SHAPES)('has no content of a page or CSV cells, for %s', (_case, write) => {
    const path = write({
      [HOME]: '<title>Home</title><div class="page-body">SECRET</div>',
      [`Tasks ${TASKS_ID}_Work ${WORK_ID}.csv`]: 'Name,Status\nSECRET,SECRET\n',
    });
    const text = run('data-sources', path);
    const json = run('data-sources', path, '--json');

    expect(text).toEqual(listed(1, 1, line('Tasks', TASKS_ID, 'Work', WORK_ID, 1)));
    expect(json).toEqual(
      printed({
        dataSources: [
          {
            database: { title: 'Tasks', id: TASKS_ID },
            title: 'Work',
            id: WORK_ID,
            rows: 1,
          },
        ],
      }),
    );
    expect(text.stdout + text.stderr + json.stdout + json.stderr).not.toContain('SECRET');
  });

  it('has escapes for control characters, in text and JSON', () => {
    const folder = writeFolder({
      [HOME]: '',
      [`Ta\u001bsks ${TASKS_ID}_Wo\nrk\u009b\u007f ${WORK_ID}.csv`]: 'Name\nA\n',
    });
    const json = run('data-sources', folder, '--json').stdout;

    expect(run('data-sources', folder)).toEqual(
      listed(
        1,
        1,
        `Data source: Ta\\u001bsks ${TASKS_ID} -> Wo\\u000ark\\u009b\\u007f ${WORK_ID} (rows: 1)`,
      ),
    );
    expect(json.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(json).toContain('Wo\\n');
    expect(json).toContain('\\u009b\\u007f');
    expect(JSON.parse(json)).toEqual({
      dataSources: [
        {
          database: { title: 'Ta\u001bsks', id: TASKS_ID },
          title: 'Wo\nrk\u009b\u007f',
          id: WORK_ID,
          rows: 1,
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
    ['an unreadable data source CSV', () => [unreadable(WORK)], /^Cannot read .+: EACCES\n$/],
    [
      'a data source CSV with a wrong CRC-32',
      () => [writeZip([{ name: HOME }, damaged(WORK)])],
      /incomplete or damaged \(Tasks .+\.csv\), download it again\n$/,
    ],
    [
      'a data source CSV in a part with a wrong CRC-32',
      () => [
        writeZip([
          {
            name: PART,
            content: buildZip([{ name: HOME }, damaged(WORK)]),
          },
        ]),
      ],
      /incomplete or damaged \(.*Tasks .+\.csv\), download it again\n$/,
    ],
    [
      'an encrypted data source CSV',
      () => [writeZip([{ name: HOME }, { name: WORK, content: 'Name\n', flags: 1 }])],
      /is encrypted/,
    ],
    [
      'a data source CSV with an unsupported compression method',
      () => [writeZip([{ name: HOME }, { name: WORK, content: 'Name\n', method: 14 }])],
      /uses compression method 14/,
    ],
  ])('are those of databases for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('data-sources', ...args);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(result).toEqual(run('databases', ...args));
    expect(run('data-sources', ...args, '--json')).toEqual(result);
    expect(run('data-sources', '--json', ...args)).toEqual(result);
  });

  it('prints usage with --json alone', () => {
    const result = run('data-sources', '--json');

    expect(result).toEqual(run('databases', '--json'));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: `${usage()}\n` });
  });

  it('treats --json before the command as an unknown command', () => {
    const result = run('--json', 'data-sources', writeFolder(EXAMPLE));

    expect(result).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringMatching(/^Unknown command: --json\n\n/),
    });
  });

  it('does not read or fail on a corrupt plain CSV in a folder', () => {
    const folder = writeFolder({ [HOME]: '', [TASKS]: 'Name\nSECRET\n' });
    chmodSync(join(folder, TASKS), 0);

    expect(run('data-sources', folder)).toEqual(listed(1, 0));
    expect(run('data-sources', folder, '--json')).toEqual(printed({ dataSources: [] }));
  });

  it('does not read or fail on a corrupt plain CSV in a ZIP', () => {
    const path = writeZip([
      { name: HOME },
      damaged(TASKS),
      { name: `Other ${OTHER_ID}_One ${WORK_ID}.csv`, content: csv(1) },
    ]);

    expect(run('data-sources', path)).toEqual(
      listed(2, 1, line('Other', OTHER_ID, 'One', WORK_ID, 1)),
    );
  });

  it('does not read or fail on a non-winning duplicate data source CSV', () => {
    const path = writeZip([
      { name: HOME },
      { name: `a/${WORK}`, content: csv(1) },
      damaged(`b/${WORK}`),
    ]);

    expect(run('data-sources', path)).toEqual(
      listed(1, 1, line('Tasks', TASKS_ID, 'Work', WORK_ID, 1)),
    );
  });

  it('succeeds on a malformed CSV header like databases, without leaking cells', () => {
    const folder = writeFolder({ [HOME]: '', [WORK]: 'Name,"SECRET\nA,SECRET\n' });
    const result = run('data-sources', folder);
    const fromDatabases = run('databases', folder);

    expect(result).toEqual(listed(1, 1, line('Tasks', TASKS_ID, 'Work', WORK_ID, 0)));
    expect({ exitCode: fromDatabases.exitCode, stderr: fromDatabases.stderr }).toEqual({
      exitCode: 0,
      stderr: '',
    });
    expect(result.stdout + result.stderr).not.toContain('SECRET');
  });

  it('reports the first damaged winning data source CSV in path order', () => {
    const path = writeZip([
      { name: HOME },
      damaged(`a/Plain ${THIRD_ID}.csv`),
      damaged(`b/${WORK}`),
      damaged(`c/Other ${OTHER_ID}_One ${PRIVATE_ID}.csv`),
    ]);

    expect(run('data-sources', path)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringMatching(
        /incomplete or damaged \(b\/Tasks .+\.csv\), download it again\n$/,
      ),
    });
  });
});

describe('usage', () => {
  it('lists both forms after databases, and names data-sources in both sentences', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import databases <folder>\n' +
        '  notnote-import databases <export.zip>\n' +
        '  notnote-import data-sources <folder>\n' +
        '  notnote-import data-sources <export.zip>\n' +
        '  notnote-import properties <folder>\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
  });
});
