import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildPageTree } from '../src/page-tree';
import type { PageWithParents } from '../src/page-parents';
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
const SUB_ID = '88889999aaaabbbbccccddddeeeeffff';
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
  `Page: Home -> https://app.notion.com/p/${HOME_ID}\n` +
  `  Page: Child -> https://app.notion.com/p/${CHILD_ID}\n` +
  `Database: Tasks -> https://app.notion.com/p/${TASKS_ID}\n` +
  `  Page: Call -> https://app.notion.com/p/${CALL_ID}\n` +
  '\n' +
  'Pages:        3 (including database rows)\n';

const EXAMPLE_JSON = {
  tree: [
    {
      kind: 'page',
      title: 'Home',
      id: HOME_ID,
      children: [
        {
          kind: 'page',
          title: 'Child',
          id: CHILD_ID,
          children: [],
        },
      ],
    },
    {
      kind: 'database',
      title: 'Tasks',
      id: TASKS_ID,
      children: [
        {
          kind: 'page',
          title: 'Call',
          id: CALL_ID,
          children: [],
        },
      ],
    },
  ],
};

const SHARED: Files = {
  [`Tasks ${TASKS_ID}_Work ${DATA_SOURCE_ID}.csv`]: CSV,
  [`Tasks/Work ${WORK_DB_ID}.csv`]: CSV,
  [`Tasks/Work/${CALL}`]: '<title>Call</title>',
};

const SHARED_TEXT =
  `Database: Tasks -> https://app.notion.com/p/${TASKS_ID}\n` +
  `  Page: Call -> https://app.notion.com/p/${CALL_ID}\n` +
  `Database: Work -> https://app.notion.com/p/${WORK_DB_ID}\n` +
  `  Page: Call -> https://app.notion.com/p/${CALL_ID}\n` +
  '\n' +
  'Pages:        1 (including database rows)\n';

const SHARED_JSON = {
  tree: [
    {
      kind: 'database',
      title: 'Tasks',
      id: TASKS_ID,
      children: [
        {
          kind: 'page',
          title: 'Call',
          id: CALL_ID,
          children: [],
        },
      ],
    },
    {
      kind: 'database',
      title: 'Work',
      id: WORK_DB_ID,
      children: [
        {
          kind: 'page',
          title: 'Call',
          id: CALL_ID,
          children: [],
        },
      ],
    },
  ],
};

const DUPLICATE: Files = {
  [HOME]: '<title>Home</title>',
  [`Home ${HOME_ID}/${HOME}`]: '<title>Home</title>',
  [`Home ${HOME_ID}/${CHILD}`]: '<title>Child</title>',
};

const DUPLICATE_TEXT =
  `Page: Home -> https://app.notion.com/p/${HOME_ID}\n` +
  `  Page: Child -> https://app.notion.com/p/${CHILD_ID}\n` +
  `  Page: Home -> https://app.notion.com/p/${HOME_ID}\n` +
  `    Page: Child -> https://app.notion.com/p/${CHILD_ID}\n` +
  '\n' +
  'Pages:        3 (including database rows)\n';

const DUPLICATE_JSON = {
  tree: [
    {
      kind: 'page',
      title: 'Home',
      id: HOME_ID,
      children: [
        {
          kind: 'page',
          title: 'Child',
          id: CHILD_ID,
          children: [],
        },
        {
          kind: 'page',
          title: 'Home',
          id: HOME_ID,
          children: [
            {
              kind: 'page',
              title: 'Child',
              id: CHILD_ID,
              children: [],
            },
          ],
        },
      ],
    },
  ],
};

const UNKNOWN: Files = {
  [`Elsewhere/${ORPHAN}`]: '<title>Orphan</title>',
};

const UNKNOWN_TEXT =
  `Unknown: Elsewhere\n` +
  `  Page: Orphan -> https://app.notion.com/p/${ORPHAN_ID}\n` +
  '\n' +
  'Pages:        1 (including database rows)\n';

const UNKNOWN_JSON = {
  tree: [
    {
      kind: 'unknown',
      folder: 'Elsewhere',
      children: [
        {
          kind: 'page',
          title: 'Orphan',
          id: ORPHAN_ID,
          children: [],
        },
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
  const parent = mkdtempSync(join(tmpdir(), 'notnote-page-tree-'));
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

function pageTree(files: Files) {
  return run('page-tree', writeFolder(files));
}

function printed(value: object) {
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function listed(pageCount: number, ...lines: string[]) {
  const total = `Pages:        ${pageCount} (including database rows)\n`;
  return {
    exitCode: 0,
    stdout: lines.length === 0 ? total : `${lines.join('\n')}\n\n${total}`,
    stderr: '',
  };
}

function line(title: string, id: string, depth = 0): string {
  return `${'  '.repeat(depth)}Page: ${title} -> https://app.notion.com/p/${id}`;
}

function databaseLine(title: string, id: string, depth = 0): string {
  return `${'  '.repeat(depth)}Database: ${title} -> https://app.notion.com/p/${id}`;
}

function unknownLine(folder: string, depth = 0): string {
  return `${'  '.repeat(depth)}Unknown: ${folder}`;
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
    expect(run('page-tree', write(EXAMPLE))).toEqual({
      exitCode: 0,
      stdout: EXAMPLE_TEXT,
      stderr: '',
    });
  });

  it.each(SHAPES)('prints the exact JSON, for %s', (_case, write) => {
    expect(run('page-tree', write(EXAMPLE), '--json')).toEqual(printed(EXAMPLE_JSON));
  });

  it('prints the same JSON with --json before the path, after it, or twice after it', () => {
    const folder = writeFolder(EXAMPLE);

    expect(run('page-tree', '--json', folder)).toEqual(printed(EXAMPLE_JSON));
    expect(run('page-tree', folder, '--json')).toEqual(printed(EXAMPLE_JSON));
    expect(run('page-tree', folder, '--json', '--json')).toEqual(printed(EXAMPLE_JSON));
    expect(run('page-tree', '--json', folder, '--json')).toEqual(printed(EXAMPLE_JSON));
  });

  it.each(SHAPES)('names an unknown folder literally, for %s', (_case, write) => {
    const path = write(UNKNOWN);

    expect(run('page-tree', path)).toEqual({
      exitCode: 0,
      stdout: UNKNOWN_TEXT,
      stderr: '',
    });
    expect(run('page-tree', path, '--json')).toEqual(printed(UNKNOWN_JSON));
  });

  it('strips the folder of the export from a workspace and unknown parent', () => {
    const files = {
      [`${EXPORT_FOLDER}/${HOME}`]: '<title>Home</title>',
      [`${EXPORT_FOLDER}/Home ${HOME_ID}/${CHILD}`]: '<title>Child</title>',
      [`${EXPORT_FOLDER}/Elsewhere/${ORPHAN}`]: '<title>Orphan</title>',
    };

    expect(pageTree(files)).toEqual(
      listed(
        3,
        unknownLine('Elsewhere'),
        line('Orphan', ORPHAN_ID, 1),
        line('Home', HOME_ID),
        line('Child', CHILD_ID, 1),
      ),
    );
  });
});

describe('unknown folders', () => {
  it('groups pages in the same unknown folder and sorts the children', () => {
    const files = {
      [`Elsewhere/${ORPHAN}`]: '<title>Orphan</title>',
      [`Elsewhere/Another ${SITE_ID}.html`]: '<title>Another</title>',
    };

    expect(pageTree(files)).toEqual(
      listed(
        2,
        unknownLine('Elsewhere'),
        line('Another', SITE_ID, 1),
        line('Orphan', ORPHAN_ID, 1),
      ),
    );
    expect(run('page-tree', writeFolder(files), '--json')).toEqual(
      printed({
        tree: [
          {
            kind: 'unknown',
            folder: 'Elsewhere',
            children: [
              { kind: 'page', title: 'Another', id: SITE_ID, children: [] },
              { kind: 'page', title: 'Orphan', id: ORPHAN_ID, children: [] },
            ],
          },
        ],
      }),
    );
  });

  it('sorts an unknown root by folder as title and empty id among titled roots', () => {
    const files = {
      [`Alpha/Child ${ORPHAN_ID}.html`]: '<title>Child</title>',
      [`Alpha ${HOME_ID}.html`]: '<title>Alpha</title>',
      [`Alpha ${SITE_ID}.html`]: '<title>Alpha</title>',
      [`Zed ${OTHER_ID}.html`]: '<title>Zed</title>',
    };

    expect(pageTree(files)).toEqual(
      listed(
        4,
        unknownLine('Alpha'),
        line('Child', ORPHAN_ID, 1),
        line('Alpha', HOME_ID),
        line('Alpha', SITE_ID),
        line('Zed', OTHER_ID),
      ),
    );
  });
});

describe('workspace and page nesting', () => {
  it('prints a nested page chain and falls back to the file name for a blank title', () => {
    const files = {
      [`File ${HOME_ID}.html`]: '<title>Display Home</title>',
      [`File ${HOME_ID}/${CHILD}`]: '',
      [`File ${HOME_ID}/Child ${CHILD_ID}/Grand ${SITE_ID}.html`]: '<title>Grand</title>',
    };

    expect(pageTree(files)).toEqual(
      listed(
        3,
        line('Display Home', HOME_ID),
        line('Child', CHILD_ID, 1),
        line('Grand', SITE_ID, 2),
      ),
    );
  });

  it.each<[string, string, string, string]>([
    ['from the title tag', CALL, '<title>Call &amp; Write</title>', 'Call & Write'],
    ['from the filename without a title', CALL, '', 'Call'],
    ['from the filename with a blank title', CALL, '<title>  </title>', 'Call'],
    ['from a filename with spaces', `My Call ${CALL_ID}.html`, '', 'My Call'],
  ])('has a title %s', (_case, fileName, html, title) => {
    expect(pageTree({ [fileName]: html })).toEqual(listed(1, line(title, CALL_ID)));
  });
});

describe('database roots and row pages', () => {
  it('attaches a shared-folder row page under every database root and counts it once', () => {
    const folder = writeFolder(SHARED);

    expect(run('page-tree', folder)).toEqual({
      exitCode: 0,
      stdout: SHARED_TEXT,
      stderr: '',
    });
    expect(run('page-tree', folder, '--json')).toEqual(printed(SHARED_JSON));
  });

  it('nests pages under a row page', () => {
    const files = {
      [TASKS]: CSV,
      [`Tasks/${CALL}`]: '<title>Call</title>',
      [`Tasks/Call ${CALL_ID}/Sub ${SUB_ID}.html`]: '<title>Sub</title>',
    };

    expect(pageTree(files)).toEqual(
      listed(2, databaseLine('Tasks', TASKS_ID), line('Call', CALL_ID, 1), line('Sub', SUB_ID, 2)),
    );
  });

  it('omits databases that have no row pages', () => {
    const files = {
      [`Tasks ${TASKS_ID}.html`]: '<title>Tasks</title>',
      [TASKS]: CSV,
      [HOME]: '<title>Home</title>',
    };

    expect(pageTree(files)).toEqual(listed(1, line('Home', HOME_ID)));
  });

  it('prints only the total without pages', () => {
    const folder = writeFolder({
      [`Tasks ${TASKS_ID}.html`]: '<title>Tasks</title>',
      [TASKS]: CSV,
    });

    expect(run('page-tree', folder)).toEqual(listed(0));
    expect(run('page-tree', folder, '--json')).toEqual(printed({ tree: [] }));
  });

  it('sorts roots and children by title then id', () => {
    const files = {
      [`Tasks ${TASKS_ID}.csv`]: CSV,
      [`Tasks/Zed ${ORPHAN_ID}.html`]: '<title>Zed</title>',
      [`Tasks/Amy ${SITE_ID}.html`]: '<title>Amy</title>',
      [HOME]: '<title>Home</title>',
    };

    expect(pageTree(files)).toEqual(
      listed(
        3,
        line('Home', HOME_ID),
        databaseLine('Tasks', TASKS_ID),
        line('Amy', SITE_ID, 1),
        line('Zed', ORPHAN_ID, 1),
      ),
    );
  });
});

describe('multiple parents, duplicates and cycles', () => {
  it('repeats a page with two page parents under both and counts it once', () => {
    const firstId = 'aaaa1111000000000000000000001111';
    const secondId = 'aaaa2222000000000000000000001111';
    const files = {
      [`Same ${firstId}.html`]: '<title>Same</title>',
      [`Same ${secondId}.html`]: '<title>Same</title>',
      [`Same aaaa-1111/${CHILD}`]: '<title>Child</title>',
    };

    expect(pageTree(files)).toEqual(
      listed(
        3,
        line('Same', firstId),
        line('Child', CHILD_ID, 1),
        line('Same', secondId),
        line('Child', CHILD_ID, 1),
      ),
    );
    expect(run('page-tree', writeFolder(files), '--json')).toEqual(
      printed({
        tree: [
          {
            kind: 'page',
            title: 'Same',
            id: firstId,
            children: [{ kind: 'page', title: 'Child', id: CHILD_ID, children: [] }],
          },
          {
            kind: 'page',
            title: 'Same',
            id: secondId,
            children: [{ kind: 'page', title: 'Child', id: CHILD_ID, children: [] }],
          },
        ],
      }),
    );
  });

  it('keeps duplicate entries separate and skips self edges', () => {
    const folder = writeFolder(DUPLICATE);

    expect(run('page-tree', folder)).toEqual({
      exitCode: 0,
      stdout: DUPLICATE_TEXT,
      stderr: '',
    });
    expect(run('page-tree', folder, '--json')).toEqual(printed(DUPLICATE_JSON));
  });

  it('promotes the first entry of a pure cycle and skips only the back edge', () => {
    const pages: PageWithParents[] = [
      {
        title: 'A',
        id: 'a',
        parents: [{ kind: 'page', title: 'B', id: 'b' }],
      },
      {
        title: 'B',
        id: 'b',
        parents: [{ kind: 'page', title: 'A', id: 'a' }],
      },
    ];

    expect(buildPageTree(pages)).toEqual({
      tree: [
        {
          kind: 'page',
          title: 'A',
          id: 'a',
          children: [{ kind: 'page', title: 'B', id: 'b', children: [] }],
        },
      ],
      pages: 2,
    });
  });

  it('skips a self-parent edge and promotes the entry to a root', () => {
    const pages: PageWithParents[] = [
      {
        title: 'Self',
        id: 'self',
        parents: [{ kind: 'page', title: 'Self', id: 'self' }],
      },
    ];

    expect(buildPageTree(pages)).toEqual({
      tree: [{ kind: 'page', title: 'Self', id: 'self', children: [] }],
      pages: 1,
    });
  });

  it('promotes an entry whose page parent matches no entry, sorted with other roots', () => {
    const pages: PageWithParents[] = [
      {
        title: 'Zeta',
        id: 'z',
        parents: [{ kind: 'page', title: 'Missing', id: 'missing' }],
      },
      {
        title: 'Alpha',
        id: 'a',
        parents: [],
      },
    ];

    expect(buildPageTree(pages)).toEqual({
      tree: [
        { kind: 'page', title: 'Alpha', id: 'a', children: [] },
        { kind: 'page', title: 'Zeta', id: 'z', children: [] },
      ],
      pages: 2,
    });
  });

  it('promotes the top of an unreachable chain before its child', () => {
    const pages: PageWithParents[] = [
      {
        title: 'Child',
        id: 'c',
        parents: [{ kind: 'page', title: 'Parent', id: 'p' }],
      },
      {
        title: 'Parent',
        id: 'p',
        parents: [{ kind: 'page', title: 'Missing', id: 'm' }],
      },
    ];

    expect(buildPageTree(pages)).toEqual({
      tree: [
        {
          kind: 'page',
          title: 'Parent',
          id: 'p',
          children: [{ kind: 'page', title: 'Child', id: 'c', children: [] }],
        },
      ],
      pages: 2,
    });
  });

  it('does not promote a child of an unreachable cycle as a second root', () => {
    const pages: PageWithParents[] = [
      {
        title: 'Child',
        id: 'c',
        parents: [{ kind: 'page', title: 'A', id: 'a' }],
      },
      {
        title: 'A',
        id: 'a',
        parents: [{ kind: 'page', title: 'B', id: 'b' }],
      },
      {
        title: 'B',
        id: 'b',
        parents: [{ kind: 'page', title: 'A', id: 'a' }],
      },
    ];

    expect(buildPageTree(pages)).toEqual({
      tree: [
        {
          kind: 'page',
          title: 'A',
          id: 'a',
          children: [
            { kind: 'page', title: 'B', id: 'b', children: [] },
            { kind: 'page', title: 'Child', id: 'c', children: [] },
          ],
        },
      ],
      pages: 3,
    });
  });

  it('matches page parents by both title and id', () => {
    const pages: PageWithParents[] = [
      {
        title: 'Same',
        id: 'one',
        parents: [{ kind: 'workspace' }],
      },
      {
        title: 'Same',
        id: 'two',
        parents: [{ kind: 'workspace' }],
      },
      {
        title: 'Child',
        id: 'c',
        parents: [{ kind: 'page', title: 'Same', id: 'one' }],
      },
      {
        title: 'Other',
        id: 'd',
        parents: [{ kind: 'page', title: 'Same', id: 'missing' }],
      },
    ];

    expect(buildPageTree(pages)).toEqual({
      tree: [
        {
          kind: 'page',
          title: 'Other',
          id: 'd',
          children: [],
        },
        {
          kind: 'page',
          title: 'Same',
          id: 'one',
          children: [{ kind: 'page', title: 'Child', id: 'c', children: [] }],
        },
        { kind: 'page', title: 'Same', id: 'two', children: [] },
      ],
      pages: 4,
    });
  });

  it('keeps exact duplicate entries separate and counts each', () => {
    const pages: PageWithParents[] = [
      { title: 'Dup', id: 'd', parents: [{ kind: 'workspace' }] },
      { title: 'Dup', id: 'd', parents: [{ kind: 'workspace' }] },
      { title: 'Child', id: 'c', parents: [{ kind: 'page', title: 'Dup', id: 'd' }] },
    ];
    const result = buildPageTree(pages);

    expect(result.pages).toBe(3);
    expect(result.tree).toHaveLength(2);
    expect(result.tree).toEqual([
      {
        kind: 'page',
        title: 'Dup',
        id: 'd',
        children: [{ kind: 'page', title: 'Child', id: 'c', children: [] }],
      },
      {
        kind: 'page',
        title: 'Dup',
        id: 'd',
        children: [{ kind: 'page', title: 'Child', id: 'c', children: [] }],
      },
    ]);
  });

  it('sorts an unknown root before a page or database with the same title', () => {
    const pages: PageWithParents[] = [
      {
        title: 'Orphan',
        id: 'o',
        parents: [{ kind: 'unknown', folder: 'Alpha' }],
      },
      {
        title: 'Row',
        id: 'r',
        parents: [{ kind: 'database', title: 'Alpha', id: 'db' }],
      },
      { title: 'Alpha', id: 'aaa', parents: [{ kind: 'workspace' }] },
    ];

    expect(buildPageTree(pages)).toEqual({
      tree: [
        {
          kind: 'unknown',
          folder: 'Alpha',
          children: [{ kind: 'page', title: 'Orphan', id: 'o', children: [] }],
        },
        { kind: 'page', title: 'Alpha', id: 'aaa', children: [] },
        {
          kind: 'database',
          title: 'Alpha',
          id: 'db',
          children: [{ kind: 'page', title: 'Row', id: 'r', children: [] }],
        },
      ],
      pages: 3,
    });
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
    const text = run('page-tree', path);
    const json = run('page-tree', path, '--json');

    expect(text).toEqual(
      listed(2, line('Home', HOME_ID), databaseLine('Tasks', TASKS_ID), line('Call', CALL_ID, 1)),
    );
    expect(json).toEqual(
      printed({
        tree: [
          { kind: 'page', title: 'Home', id: HOME_ID, children: [] },
          {
            kind: 'database',
            title: 'Tasks',
            id: TASKS_ID,
            children: [{ kind: 'page', title: 'Call', id: CALL_ID, children: [] }],
          },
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
    const json = run('page-tree', folder, '--json').stdout;

    expect(run('page-tree', folder)).toEqual(
      listed(
        4,
        unknownLine('Else\\u001bwhere'),
        line('Orphan', ORPHAN_ID, 1),
        line('Home\\u0007', HOME_ID),
        line('Child', CHILD_ID, 1),
        databaseLine('Ta\\u001bsks', TASKS_ID),
        line('Call\\u000a\\u009b\\u007fName', CALL_ID, 1),
      ),
    );
    expect(json.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(json).toContain('Call\\n\\u009b\\u007fName');
    expect(json).toContain('Home\\u0007');
    expect(JSON.parse(json)).toMatchObject({
      tree: [
        {
          kind: 'unknown',
          folder: 'Else\u001bwhere',
          children: [{ kind: 'page', title: 'Orphan', id: ORPHAN_ID, children: [] }],
        },
        {
          kind: 'page',
          title: 'Home\u0007',
          id: HOME_ID,
          children: [{ kind: 'page', title: 'Child', id: CHILD_ID, children: [] }],
        },
        {
          kind: 'database',
          title: 'Ta\u001bsks',
          id: TASKS_ID,
          children: [
            {
              kind: 'page',
              title: 'Call\n\u009b\u007fName',
              id: CALL_ID,
              children: [],
            },
          ],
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
  ])('are the same as those of pages and page-parents for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('page-tree', ...args);

    expect(result).toEqual(run('pages', ...args));
    expect(result).toEqual(run('page-parents', ...args));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(run('page-tree', ...args, '--json')).toEqual(result);
    expect(run('page-tree', '--json', ...args)).toEqual(result);
  });

  it('prints usage with --json alone', () => {
    const result = run('page-tree', '--json');

    expect(result).toEqual(run('pages', '--json'));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: `${usage()}\n` });
  });

  it('treats --json before the command as an unknown command', () => {
    const result = run('--json', 'page-tree', writeFolder(EXAMPLE));

    expect(result).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringMatching(/^Unknown command: --json\n\n/),
    });
  });

  it('does not error on a malformed or damaged CSV', () => {
    const files = {
      [HOME]: '<title>Home</title>',
      [`Tasks ${TASKS_ID}.csv`]: 'Name,"SECRET\nA,SECRET\n',
      [`Tasks/${CALL}`]: '<title>Call</title>',
    };
    const folder = writeFolder(files);
    const zipPath = writeZip([
      { name: HOME, content: '<title>Home</title>' },
      { name: `Tasks ${TASKS_ID}.csv`, content: 'Name,"SECRET\n', checksum: 1 },
      { name: `Tasks/${CALL}`, content: '<title>Call</title>' },
    ]);
    const partPath = writeZip([
      {
        name: PART,
        content: buildZip([
          { name: HOME, content: '<title>Home</title>' },
          { name: `Tasks ${TASKS_ID}.csv`, content: 'Name,"SECRET\n', checksum: 1 },
          { name: `Tasks/${CALL}`, content: '<title>Call</title>' },
        ]),
        stored: true,
      },
    ]);
    const expected = listed(
      2,
      line('Home', HOME_ID),
      databaseLine('Tasks', TASKS_ID),
      line('Call', CALL_ID, 1),
    );

    expect(run('page-tree', folder)).toEqual(expected);
    expect(run('page-tree', zipPath)).toEqual(expected);
    expect(run('page-tree', partPath)).toEqual(expected);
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

    expect(run('page-tree', path)).toEqual(listed(1, line('Home', HOME_ID)));
  });
});

describe('usage', () => {
  it('lists both forms after page-parents, and names page-tree in both sentences', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import page-parents <folder>\n' +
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
