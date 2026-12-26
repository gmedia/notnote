import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const CHILD_ID = '11112222333344445555666677778888';
const CALL_ID = '22223333444455556666777788889999';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const OTHER_ID = '444455556666777788889999aaaabbbb';
const WORK_DB_ID = '3333444455556666777788889999aaaa';
const DATA_SOURCE_ID = '55556666777788889999aaaabbbbcccc';
const ORPHAN_ID = '777788889999aaaabbbbccccddddeeee';
const SITE_ID = '9999aaaabbbbccccddddeeeeffff0000';
const HOME = `Home ${HOME_ID}.html`;
const CHILD = `Child ${CHILD_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const ORPHAN = `Orphan ${ORPHAN_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const EXPORT_FOLDER = 'Export-01234567-89ab-cdef-0123-456789abcdef';
const CSV = 'Name\n';

const EXAMPLE: Files = {
  [HOME]: '<title>Home</title>',
  [`Home ${HOME_ID}/${CHILD}`]: '<title>Child</title>',
  [TASKS]: CSV,
  [`Tasks/${CALL}`]: '<title>Call</title>',
};

const EXAMPLE_TEXT =
  `Page: Call -> https://app.notion.com/p/${CALL_ID} (parent: database Tasks ${TASKS_ID})\n` +
  `Page: Child -> https://app.notion.com/p/${CHILD_ID} (parent: page Home ${HOME_ID})\n` +
  `Page: Home -> https://app.notion.com/p/${HOME_ID} (parent: workspace)\n` +
  '\n' +
  'Pages:        3 (including database rows)\n';

const EXAMPLE_JSON = {
  pages: [
    {
      title: 'Call',
      id: CALL_ID,
      parents: [{ kind: 'database', title: 'Tasks', id: TASKS_ID }],
    },
    {
      title: 'Child',
      id: CHILD_ID,
      parents: [{ kind: 'page', title: 'Home', id: HOME_ID }],
    },
    {
      title: 'Home',
      id: HOME_ID,
      parents: [{ kind: 'workspace' }],
    },
  ],
};

const SHARED: Files = {
  [`Tasks ${TASKS_ID}_Work ${DATA_SOURCE_ID}.csv`]: CSV,
  [`Tasks/Work ${WORK_DB_ID}.csv`]: CSV,
  [`Tasks/Work/${CALL}`]: '<title>Call</title>',
};

const SHARED_VALUE = {
  pages: [
    {
      title: 'Call',
      id: CALL_ID,
      parents: [
        { kind: 'database', title: 'Tasks', id: TASKS_ID },
        { kind: 'database', title: 'Work', id: WORK_DB_ID },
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
  const parent = mkdtempSync(join(tmpdir(), 'notnote-page-parents-'));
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

function pageParents(files: Files) {
  return run('page-parents', writeFolder(files));
}

function listed(pageCount: number, ...lines: string[]) {
  const total = `Pages:        ${pageCount} (including database rows)\n`;
  return {
    exitCode: 0,
    stdout: lines.length === 0 ? total : `${lines.join('\n')}\n\n${total}`,
    stderr: '',
  };
}

function printed(value: object) {
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function line(title: string, id: string, parent: string): string {
  return `Page: ${title} -> https://app.notion.com/p/${id} (parent: ${parent})`;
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
  it.each(SHAPES)('prints the exact text, for %s', (_case, write) => {
    expect(run('page-parents', write(EXAMPLE))).toEqual({
      exitCode: 0,
      stdout: EXAMPLE_TEXT,
      stderr: '',
    });
  });

  it.each(SHAPES)('prints the exact JSON, for %s', (_case, write) => {
    expect(run('page-parents', write(EXAMPLE), '--json')).toEqual(printed(EXAMPLE_JSON));
  });

  it('prints the same JSON with --json before the path, after it, or twice after it', () => {
    const folder = writeFolder(EXAMPLE);

    expect(run('page-parents', '--json', folder)).toEqual(printed(EXAMPLE_JSON));
    expect(run('page-parents', folder, '--json')).toEqual(printed(EXAMPLE_JSON));
    expect(run('page-parents', folder, '--json', '--json')).toEqual(printed(EXAMPLE_JSON));
    expect(run('page-parents', '--json', folder, '--json')).toEqual(printed(EXAMPLE_JSON));
  });

  it.each(SHAPES)('names an unknown folder literally, for %s', (_case, write) => {
    const path = write({ [`Elsewhere/${ORPHAN}`]: '<title>Orphan</title>' });

    expect(run('page-parents', path)).toEqual(
      listed(1, line('Orphan', ORPHAN_ID, 'unknown Elsewhere')),
    );
    expect(run('page-parents', path, '--json')).toEqual(
      printed({
        pages: [
          {
            title: 'Orphan',
            id: ORPHAN_ID,
            parents: [{ kind: 'unknown', folder: 'Elsewhere' }],
          },
        ],
      }),
    );
  });

  it('strips the folder of the export from a workspace and unknown parent', () => {
    const files = {
      [`${EXPORT_FOLDER}/${HOME}`]: '<title>Home</title>',
      [`${EXPORT_FOLDER}/${HOME.replace('.html', '')}/${CHILD}`]: '<title>Child</title>',
      [`${EXPORT_FOLDER}/Elsewhere/${ORPHAN}`]: '<title>Orphan</title>',
    };

    expect(pageParents(files)).toEqual(
      listed(
        3,
        line('Child', CHILD_ID, `page Home ${HOME_ID}`),
        line('Home', HOME_ID, 'workspace'),
        line('Orphan', ORPHAN_ID, 'unknown Elsewhere'),
      ),
    );
  });
});

describe('a parent page folder', () => {
  it.each<[string, string]>([
    ['with the full id', `Home ${HOME_ID}/${CHILD}`],
    ['with the short id', `Home 0123-cdef/${CHILD}`],
    ['with the full id in upper case', `Home ${HOME_ID.toUpperCase()}/${CHILD}`],
    ['with the short id in upper case', `Home 0123-CDEF/${CHILD}`],
    ['with the title only', `Home/${CHILD}`],
  ])('is found %s', (_case, childPath) => {
    expect(
      pageParents({ [HOME]: '<title>Home</title>', [childPath]: '<title>Child</title>' }),
    ).toEqual(
      listed(
        2,
        line('Child', CHILD_ID, `page Home ${HOME_ID}`),
        line('Home', HOME_ID, 'workspace'),
      ),
    );
  });

  it('matches a parent page by its file name and displays its HTML title', () => {
    const files = {
      [`File name ${HOME_ID}.html`]: '<title>Display Home</title>',
      [`File name ${HOME_ID}/${CHILD}`]: '<title>Child</title>',
    };

    expect(pageParents(files)).toEqual(
      listed(
        2,
        line('Child', CHILD_ID, `page Display Home ${HOME_ID}`),
        line('Display Home', HOME_ID, 'workspace'),
      ),
    );
  });

  it('is not used when two pages claim the same title-only folder', () => {
    const files = {
      [HOME]: '<title>Home</title>',
      [`Home ${OTHER_ID}.html`]: '<title>Other</title>',
      [`Home/${CHILD}`]: '<title>Child</title>',
    };

    expect(pageParents(files)).toEqual(
      listed(
        3,
        line('Child', CHILD_ID, 'unknown Home'),
        line('Home', HOME_ID, 'workspace'),
        line('Other', OTHER_ID, 'workspace'),
      ),
    );
  });

  it('keeps a title-only folder ambiguous when only one page has an id folder', () => {
    const files = {
      [HOME]: '<title>Home</title>',
      [`Home ${OTHER_ID}.html`]: '<title>Other</title>',
      [`Home ${HOME_ID}/${CHILD}`]: '<title>Child</title>',
      [`Home/${ORPHAN}`]: '<title>Orphan</title>',
    };

    expect(pageParents(files)).toEqual(
      listed(
        4,
        line('Child', CHILD_ID, `page Home ${HOME_ID}`),
        line('Home', HOME_ID, 'workspace'),
        line('Orphan', ORPHAN_ID, 'unknown Home'),
        line('Other', OTHER_ID, 'workspace'),
      ),
    );
  });

  it('is still used when the same page also has an id folder', () => {
    const files = {
      [HOME]: '<title>Home</title>',
      [`Home ${HOME_ID}/${CHILD}`]: '<title>Child</title>',
      [`Home/${ORPHAN}`]: '<title>Orphan</title>',
    };

    expect(pageParents(files)).toEqual(
      listed(
        3,
        line('Child', CHILD_ID, `page Home ${HOME_ID}`),
        line('Home', HOME_ID, 'workspace'),
        line('Orphan', ORPHAN_ID, `page Home ${HOME_ID}`),
      ),
    );
  });

  it('is beaten by an id folder', () => {
    const files = {
      [`Tasks ${TASKS_ID}.html`]: '<title>Id Page</title>',
      [`Tasks ${TASKS_ID} ${OTHER_ID}.html`]: '<title>Title Only</title>',
      [`Tasks ${TASKS_ID}/${CHILD}`]: '<title>Child</title>',
    };

    expect(pageParents(files)).toEqual(
      listed(
        3,
        line('Child', CHILD_ID, `page Id Page ${TASKS_ID}`),
        line('Id Page', TASKS_ID, 'workspace'),
        line('Title Only', OTHER_ID, 'workspace'),
      ),
    );
  });

  it.each<[string, string]>([
    ['with the title in other case', 'home/'],
    ['with a longer title', 'Home 2/'],
    ['with another id', `Home ${OTHER_ID}/`],
    ['with one end of the id', 'Home 0123-1234/'],
    ['with the id and another title', `Projects ${HOME_ID}/`],
    ['in a subfolder that is no data source', 'Tasks/Work/'],
  ])('is not matched %s', (_case, folder) => {
    const files = {
      [HOME]: '<title>Home</title>',
      [`${folder}${CHILD}`]: '<title>Child</title>',
    };
    const unknown = folder.replace(/\/$/, '');

    expect(pageParents(files)).toEqual(
      listed(2, line('Child', CHILD_ID, `unknown ${unknown}`), line('Home', HOME_ID, 'workspace')),
    );
  });

  it('does not turn the folder of a row page into a database parent', () => {
    const files = {
      [TASKS]: CSV,
      [`Tasks/Call/${ORPHAN}`]: '<title>Orphan</title>',
    };

    expect(pageParents(files)).toEqual(listed(1, line('Orphan', ORPHAN_ID, 'unknown Tasks/Call')));
  });

  it('ignores system files, database HTML pages, and files without a page id', () => {
    const files = {
      [HOME]: '<title>Home</title>',
      [TASKS]: CSV,
      [`Tasks ${TASKS_ID}.html`]: '<title>Tasks</title>',
      [`__MACOSX/${CALL}`]: '<title>Hidden</title>',
      'Tasks/Mail.html': '<title>Mail</title>',
    };

    expect(pageParents(files)).toEqual(listed(1, line('Home', HOME_ID, 'workspace')));
  });
});

describe('a row page', () => {
  it.each<[string, Files]>([
    ['with the id', { [TASKS]: CSV, [`Tasks ${TASKS_ID}/${CALL}`]: '<title>Call</title>' }],
    [
      'with the id in upper case',
      { [TASKS]: CSV, [`Tasks ${TASKS_ID.toUpperCase()}/${CALL}`]: '<title>Call</title>' },
    ],
    [
      'with both ends of the id',
      { [TASKS]: CSV, [`Tasks aaaa-1111/${CALL}`]: '<title>Call</title>' },
    ],
    ['with the title', { [TASKS]: CSV, [`Tasks/${CALL}`]: '<title>Call</title>' }],
    [
      'of the only data source',
      {
        [`Tasks ${TASKS_ID}_Work ${DATA_SOURCE_ID}.csv`]: CSV,
        [`Tasks/Work/${CALL}`]: '<title>Call</title>',
      },
    ],
    [
      'with the database id in upper case',
      {
        [`Tasks ${TASKS_ID.toUpperCase()}.csv`]: CSV,
        [`Tasks/${CALL}`]: '<title>Call</title>',
      },
    ],
  ])('takes its database parent %s', (_case, files) => {
    expect(pageParents(files)).toEqual(
      listed(1, line('Call', CALL_ID, `database Tasks ${TASKS_ID}`)),
    );
  });

  it('takes the database parent over a page folder match', () => {
    const files = {
      [`Parent ${HOME_ID}.html`]: '<title>Parent</title>',
      [`Parent ${OTHER_ID}.csv`]: CSV,
      [`Parent/${CALL}`]: '<title>Call</title>',
    };

    expect(pageParents(files)).toEqual(
      listed(
        2,
        line('Call', CALL_ID, `database Parent ${OTHER_ID}`),
        line('Parent', HOME_ID, 'workspace'),
      ),
    );
  });

  it('lists every database of a shared folder, sorted by title then id', () => {
    const folder = writeFolder(SHARED);

    expect(run('page-parents', folder)).toEqual(
      listed(
        1,
        line('Call', CALL_ID, `database Tasks ${TASKS_ID}`),
        line('Call', CALL_ID, `database Work ${WORK_DB_ID}`),
      ),
    );
    expect(run('page-parents', folder, '--json')).toEqual(printed(SHARED_VALUE));
  });

  it('picks the database title like databases does', () => {
    const files = {
      [`Old ${TASKS_ID}_Work ${DATA_SOURCE_ID}.csv`]: CSV,
      [`New ${TASKS_ID}.csv`]: CSV,
      [`Old/${CALL}`]: '<title>Call</title>',
    };

    expect(pageParents(files)).toEqual(
      listed(1, line('Call', CALL_ID, `database New ${TASKS_ID}`)),
    );
  });

  it('does not take a folder without a database match as a database parent', () => {
    const files = {
      [TASKS]: CSV,
      [`Tasks/Work/${ORPHAN}`]: '<title>Orphan</title>',
    };

    expect(pageParents(files)).toEqual(listed(1, line('Orphan', ORPHAN_ID, 'unknown Tasks/Work')));
  });
});

describe('ordering, duplicates and titles', () => {
  it('lists both pages when a short id matches two pages, sorted by id', () => {
    const firstId = 'aaaa1111000000000000000000001111';
    const secondId = 'aaaa2222000000000000000000001111';
    const files = {
      [`Same ${firstId}.html`]: '<title>Same</title>',
      [`Same ${secondId}.html`]: '<title>Same</title>',
      [`Same aaaa-1111/${CHILD}`]: '<title>Child</title>',
    };

    expect(pageParents(files)).toEqual(
      listed(
        3,
        line('Child', CHILD_ID, `page Same ${firstId}`),
        line('Child', CHILD_ID, `page Same ${secondId}`),
        line('Same', firstId, 'workspace'),
        line('Same', secondId, 'workspace'),
      ),
    );
  });

  it('keeps path order for duplicate pages with the same title and id', () => {
    const files = {
      [`a/${CALL}`]: '<title>Call</title>',
      [`b/${CALL}`]: '<title>Call</title>',
    };

    expect(pageParents(files)).toEqual(
      listed(2, line('Call', CALL_ID, 'unknown a'), line('Call', CALL_ID, 'unknown b')),
    );
  });

  it('sorts pages by title then id', () => {
    const files = {
      [`File ${CALL_ID}.html`]: '<title>Beta</title>',
      [`File ${CHILD_ID}.html`]: '<title>Alpha</title>',
      [`File ${SITE_ID}.html`]: '<title>Alpha</title>',
    };

    expect(pageParents(files)).toEqual(
      listed(
        3,
        line('Alpha', CHILD_ID, 'workspace'),
        line('Alpha', SITE_ID, 'workspace'),
        line('Beta', CALL_ID, 'workspace'),
      ),
    );
  });

  it.each<[string, string, string, string]>([
    ['from the title tag', CALL, '<title>Call &amp; Write</title>', 'Call & Write'],
    ['from the filename without a title', CALL, '', 'Call'],
    ['from the filename with a blank title', CALL, '<title>  </title>', 'Call'],
    ['from a filename with spaces', `My Call ${CALL_ID}.html`, '', 'My Call'],
  ])('has a title %s', (_case, fileName, html, title) => {
    expect(pageParents({ [fileName]: html })).toEqual(listed(1, line(title, CALL_ID, 'workspace')));
  });

  it('prints only the total without pages', () => {
    const folder = writeFolder({
      [`Tasks ${TASKS_ID}.html`]: '<title>Tasks</title>',
      [TASKS]: CSV,
    });

    expect(run('page-parents', folder)).toEqual(listed(0));
    expect(run('page-parents', folder, '--json')).toEqual(printed({ pages: [] }));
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
    const text = run('page-parents', path);
    const json = run('page-parents', path, '--json');

    expect(text).toEqual(
      listed(
        2,
        line('Call', CALL_ID, `database Tasks ${TASKS_ID}`),
        line('Home', HOME_ID, 'workspace'),
      ),
    );
    expect(json).toEqual(
      printed({
        pages: [
          {
            title: 'Call',
            id: CALL_ID,
            parents: [{ kind: 'database', title: 'Tasks', id: TASKS_ID }],
          },
          { title: 'Home', id: HOME_ID, parents: [{ kind: 'workspace' }] },
        ],
      }),
    );
    expect(text.stdout + text.stderr + json.stdout + json.stderr).not.toContain('SECRET');
  });

  it('has escapes for control characters, in text and JSON', () => {
    const folder = writeFolder({
      [`Ta\u001bsks ${TASKS_ID}.csv`]: 'Name\n',
      [`Ta\u001bsks/${CALL}`]: '<title>Call\n\u009b\u007fName</title>',
      [`Home \u0007 ${HOME_ID}.html`]: '<title>Home\u0007</title>',
      [`Home \u0007 ${HOME_ID}/${CHILD}`]: '<title>Child</title>',
      [`Else\u001bwhere/${ORPHAN}`]: '<title>Orphan</title>',
    });
    const json = run('page-parents', folder, '--json').stdout;

    expect(run('page-parents', folder)).toEqual(
      listed(
        4,
        line('Call\\u000a\\u009b\\u007fName', CALL_ID, `database Ta\\u001bsks ${TASKS_ID}`),
        line('Child', CHILD_ID, `page Home\\u0007 ${HOME_ID}`),
        line('Home\\u0007', HOME_ID, 'workspace'),
        line('Orphan', ORPHAN_ID, 'unknown Else\\u001bwhere'),
      ),
    );
    expect(json.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(json).toContain('Call\\n\\u009b\\u007fName');
    expect(json).toContain('Home\\u0007');
    expect(JSON.parse(json)).toMatchObject({
      pages: [
        {
          title: 'Call\n\u009b\u007fName',
          id: CALL_ID,
          parents: [{ kind: 'database', title: 'Ta\u001bsks', id: TASKS_ID }],
        },
        {
          title: 'Child',
          id: CHILD_ID,
          parents: [{ kind: 'page', title: 'Home\u0007', id: HOME_ID }],
        },
        { title: 'Home\u0007', id: HOME_ID, parents: [{ kind: 'workspace' }] },
        {
          title: 'Orphan',
          id: ORPHAN_ID,
          parents: [{ kind: 'unknown', folder: 'Else\u001bwhere' }],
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
      'a damaged page in a ZIP',
      () => [writeZip([{ name: HOME }, damaged(`Tasks/${CALL}`)])],
      /incomplete or damaged \(Tasks\/Call .+\), download it again\n$/,
    ],
    [
      'a damaged page in a part',
      () => [
        writeZip([{ name: PART, content: buildZip([{ name: HOME }, damaged(`Tasks/${CALL}`)]) }]),
      ],
      /incomplete or damaged \(.*Tasks\/Call .+\), download it again\n$/,
    ],
    ['an unreadable page', () => [unreadable(`Tasks/${CALL}`)], /^Cannot read .+: EACCES\n$/],
  ])('are the same as those of pages for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('page-parents', ...args);

    expect(result).toEqual(run('pages', ...args));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(run('page-parents', ...args, '--json')).toEqual(result);
    expect(run('page-parents', '--json', ...args)).toEqual(result);
  });

  it('prints usage with --json alone', () => {
    const result = run('page-parents', '--json');

    expect(result).toEqual(run('pages', '--json'));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: `${usage()}\n` });
  });

  it('treats --json before the command as an unknown command', () => {
    const result = run('--json', 'page-parents', writeFolder(EXAMPLE));

    expect(result).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringMatching(/^Unknown command: --json\n\n/),
    });
  });

  it('does not error on a malformed or damaged CSV', () => {
    const folder = writeFolder({
      [HOME]: '<title>Home</title>',
      [`Tasks ${TASKS_ID}.csv`]: 'Name,"SECRET\nA,SECRET\n',
      [`Tasks/${CALL}`]: '<title>Call</title>',
    });
    const zipPath = writeZip([
      { name: HOME, content: '<title>Home</title>' },
      { name: `Tasks ${TASKS_ID}.csv`, content: 'Name,"SECRET\n', checksum: 1 },
      { name: `Tasks/${CALL}`, content: '<title>Call</title>' },
    ]);
    const expected = listed(
      2,
      line('Call', CALL_ID, `database Tasks ${TASKS_ID}`),
      line('Home', HOME_ID, 'workspace'),
    );

    expect(run('page-parents', folder)).toEqual(expected);
    expect(run('page-parents', zipPath)).toEqual(expected);
  });

  it('ignores damaged files that are not pages', () => {
    const path = writeZip([
      { name: HOME, content: '<title>Home</title>' },
      { name: 'index.html', content: 'x', checksum: 1 },
      { name: TASKS, content: CSV, checksum: 1 },
      { name: `Tasks ${TASKS_ID}.html`, content: '<title>Tasks</title>', checksum: 1 },
      { name: 'Tasks/picture.png', content: 'x', checksum: 1 },
      { name: `__MACOSX/${CALL}`, content: 'x', checksum: 1 },
    ]);

    expect(run('page-parents', path)).toEqual(listed(1, line('Home', HOME_ID, 'workspace')));
  });
});

describe('usage', () => {
  it('lists both forms after row-pages, and names page-parents in both sentences', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import row-pages <folder>\n' +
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
