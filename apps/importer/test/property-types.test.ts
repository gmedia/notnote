import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli';
import { CPU_LIMIT_MS, measureCpu } from './timing';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const OTHER_ID = '99998888777766665555444433332222';
const CALL_ID = '0000111122223333444455556666777f';
const MAIL_ID = '0000111122223333444455556666888f';
const WORK_ID = '11112222333344445555666677778888';
const PRIVATE_ID = 'fedcba9876543210fedcba9876543210';
const HOME = `Home ${HOME_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const MAIL = `Mail ${MAIL_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const OTHER_TASKS = `Tasks ${OTHER_ID}.csv`;
const WORK = `Tasks ${TASKS_ID}_Work ${WORK_ID}.csv`;
const PRIVATE = `Tasks ${TASKS_ID}_Private ${PRIVATE_ID}.csv`;
const PART = 'Export-1-Part-1.zip';
const CSV = 'Name,Project\nCall,Site\n';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-property-types-'));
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

function properties(files: Files) {
  return run('properties', writeFolder({ [HOME]: '', ...files }));
}

function listed(databases: number, ...lines: string[]) {
  const withType = lines.filter((text) => text.includes(' (type: ')).length;
  return {
    exitCode: 0,
    stdout:
      `${lines.join('\n')}\n\n` +
      `Databases:    ${databases}\nProperties:   ${lines.length}\nWith type:    ${withType}\n`,
    stderr: '',
  };
}

function line(id: string, name: string, type?: string, title = 'Tasks'): string {
  return `Property: ${title} ${id} -> ${name}${type === undefined ? '' : ` (type: ${type})`}`;
}

function project(type?: string) {
  return listed(1, line(TASKS_ID, 'Name'), line(TASKS_ID, 'Project', type));
}

function row(className: string, heading: string, value = ''): string {
  return `<tr class="${className}"><th>${heading}</th><td>${value}</td></tr>`;
}

function page(...rows: string[]): string {
  return `<table class="properties"><tbody>${rows.join('')}</tbody></table><div class="page-body"></div>`;
}

function projectPage(type: string): string {
  return page(row(`property-row property-row-${type}`, 'Project', 'Site'));
}

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  [
    'a ZIP with a part',
    (files) => writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
];

const EXAMPLE: Files = {
  [HOME]: '',
  [TASKS]: 'Name,Project,Total,Note\nCall,Site,3,\n',
  [`Tasks/${CALL}`]:
    '<table class="properties"><tbody><tr class="property-row property-row-relation"><th><span class="icon property-icon"></span>Project</th><td>Site</td></tr><tr class="property-row property-row-rollup"><th><span class="icon property-icon"></span>Total</th><td>3</td></tr></tbody></table><div class="page-body"></div>',
};

describe('the example', () => {
  it.each(SHAPES)(
    'has a type for each property that the row page shows, for %s',
    (_case, write) => {
      expect(run('properties', write(EXAMPLE))).toEqual({
        exitCode: 0,
        stdout:
          'Property: Tasks aaaabbbbccccddddeeeeffff00001111 -> Name\n' +
          'Property: Tasks aaaabbbbccccddddeeeeffff00001111 -> Project (type: relation)\n' +
          'Property: Tasks aaaabbbbccccddddeeeeffff00001111 -> Total (type: rollup)\n' +
          'Property: Tasks aaaabbbbccccddddeeeeffff00001111 -> Note\n' +
          '\n' +
          'Databases:    1\n' +
          'Properties:   4\n' +
          'With type:    2\n',
        stderr: '',
      });
    },
  );

  it.each(SHAPES)('has no type with all files in one folder, for %s', (_case, write) => {
    const files = Object.entries(EXAMPLE).map(([name, content]) => [basename(name), content]);

    expect(run('properties', write(Object.fromEntries(files)))).toEqual({
      exitCode: 0,
      stdout:
        'Property: Tasks aaaabbbbccccddddeeeeffff00001111 -> Name\n' +
        'Property: Tasks aaaabbbbccccddddeeeeffff00001111 -> Project\n' +
        'Property: Tasks aaaabbbbccccddddeeeeffff00001111 -> Total\n' +
        'Property: Tasks aaaabbbbccccddddeeeeffff00001111 -> Note\n' +
        '\n' +
        'Databases:    1\n' +
        'Properties:   4\n' +
        'With type:    0\n',
      stderr: '',
    });
  });
});

describe('a row page', () => {
  it.each<[string, Files]>([
    ['with the id', { [TASKS]: CSV, [`Tasks ${TASKS_ID}/${CALL}`]: projectPage('relation') }],
    [
      'with the id in upper case',
      { [TASKS]: CSV, [`Tasks ${TASKS_ID.toUpperCase()}/${CALL}`]: projectPage('relation') },
    ],
    [
      'with both ends of the id',
      { [TASKS]: CSV, [`Tasks aaaa-1111/${CALL}`]: projectPage('relation') },
    ],
    [
      'with both ends of the id in upper case',
      { [TASKS]: CSV, [`Tasks AAAA-1111/${CALL}`]: projectPage('relation') },
    ],
    ['with the title', { [TASKS]: CSV, [`Tasks/${CALL}`]: projectPage('relation') }],
    [
      'with the title, next to a CSV that is not at the top',
      { [`Home/a/${TASKS}`]: CSV, [`Home/a/Tasks/${CALL}`]: projectPage('relation') },
    ],
    [
      'next to the CSV that is not counted',
      {
        [`a/${TASKS}`]: CSV,
        [`b/Tasks ${TASKS_ID}_all.csv`]: CSV,
        [`a/Tasks/${CALL}`]: projectPage('relation'),
      },
    ],
    ['of the only data source', { [WORK]: CSV, [`Tasks/Work/${CALL}`]: projectPage('relation') }],
    [
      'of the only data source, in a folder with the id',
      { [WORK]: CSV, [`Tasks ${TASKS_ID}/Work/${CALL}`]: projectPage('relation') },
    ],
    [
      'of the only data source, in a folder with both ends of the id',
      { [WORK]: CSV, [`Tasks aaaa-1111/Work/${CALL}`]: projectPage('relation') },
    ],
    [
      'of a data source whose CSV is not counted',
      { [TASKS]: CSV, [WORK]: 'Hidden\n', [`Tasks/Work/${CALL}`]: projectPage('relation') },
    ],
    [
      'of one of two data sources',
      { [WORK]: CSV, [PRIVATE]: CSV, [`Tasks/Private/${CALL}`]: projectPage('relation') },
    ],
    [
      'with the title, for a database with a data source',
      { [WORK]: CSV, [`Tasks/${CALL}`]: projectPage('relation') },
    ],
  ])('gives a type in the folder %s', (_case, files) => {
    expect(properties(files)).toEqual(project('relation'));
  });

  it.each([
    ['next to the CSV', MAIL],
    ['in the folder of a row', `Tasks/Call/${MAIL}`],
    ['in the folder of a row with an id', `Tasks/Call ${CALL_ID}/${MAIL}`],
    ['in a folder with another name', `Projects/${MAIL}`],
    ['in a folder with the title in other case', `tasks/${MAIL}`],
    ['in a folder with a longer title', `Tasks 2/${MAIL}`],
    ['in a folder with another id', `Tasks ${OTHER_ID}/${MAIL}`],
    ['in a folder with both ends of another id', `Tasks 9999-2222/${MAIL}`],
    ['in a folder with one end of the id', `Tasks aaaa-2222/${MAIL}`],
    ['in a folder with the id and another title', `Projects ${TASKS_ID}/${MAIL}`],
    ['in a folder with the title that is not next to the CSV', `Home/Tasks/${MAIL}`],
    ['in a subfolder that is no data source', `Tasks/Work/${MAIL}`],
    ['in a folder of the system', `__MACOSX/Tasks/${MAIL}`],
    ['with the id of the database', `Tasks/Tasks ${TASKS_ID}.html`],
    ['without an id', 'Tasks/Mail.html'],
  ])('gives no type %s', (_case, name) => {
    const files = { [TASKS]: CSV, [name]: projectPage('number') };

    expect(properties(files)).toEqual(project());
    expect(properties({ ...files, [`Tasks/${CALL}`]: projectPage('relation') })).toEqual(
      project('relation'),
    );
  });

  it('gives no type next to the CSV of a database with the title "."', () => {
    expect(properties({ [`. ${TASKS_ID}.csv`]: CSV, [CALL]: projectPage('relation') })).toEqual(
      listed(1, line(TASKS_ID, 'Name', undefined, '.'), line(TASKS_ID, 'Project', undefined, '.')),
    );
  });
});

describe('the folder of a database', () => {
  const both = { [TASKS]: CSV, [OTHER_TASKS]: CSV };

  function bothTasks(otherType?: string, type?: string) {
    return listed(
      2,
      line(OTHER_ID, 'Name'),
      line(OTHER_ID, 'Project', otherType),
      line(TASKS_ID, 'Name'),
      line(TASKS_ID, 'Project', type),
    );
  }

  it('is the one with its id, and the title is left for the other database', () => {
    expect(
      properties({
        ...both,
        [`Tasks/${CALL}`]: projectPage('relation'),
        [`Tasks 9999-2222/${CALL}`]: projectPage('formula'),
      }),
    ).toEqual(bothTasks('formula', 'relation'));
  });

  it('is unknown if two databases could have the title', () => {
    expect(properties({ ...both, [`Tasks/${CALL}`]: projectPage('relation') })).toEqual(
      bothTasks(),
    );
  });

  it('is not the title if both databases have a folder with their id', () => {
    expect(
      properties({
        ...both,
        [`Tasks/${CALL}`]: projectPage('text'),
        [`Tasks aaaa-1111/${CALL}`]: projectPage('relation'),
        [`Tasks ${OTHER_ID}/${CALL}`]: projectPage('formula'),
      }),
    ).toEqual(bothTasks('formula', 'relation'));
  });

  it('is the title if the other database is in another place', () => {
    expect(
      properties({
        [`a/${TASKS}`]: CSV,
        [`b/${OTHER_TASKS}`]: CSV,
        [`a/Tasks/${CALL}`]: projectPage('relation'),
        [`b/Tasks/${CALL}`]: projectPage('formula'),
      }),
    ).toEqual(bothTasks('formula', 'relation'));
  });

  it.each([`Tasks ${TASKS_ID}`, 'Tasks aaaa-1111'])('is only %s next to the title', (folder) => {
    expect(
      properties({
        [TASKS]: 'Name,Project,Total\n',
        [`Tasks/${CALL}`]: page(row('property-row-number', 'Total')),
        [`${folder}/${CALL}`]: projectPage('relation'),
      }),
    ).toEqual(
      listed(
        1,
        line(TASKS_ID, 'Name'),
        line(TASKS_ID, 'Project', 'relation'),
        line(TASKS_ID, 'Total'),
      ),
    );
  });

  it('is only the one with its id, also if that holds no page directly', () => {
    expect(
      properties({
        [WORK]: CSV,
        [`Tasks/${CALL}`]: projectPage('number'),
        [`Tasks aaaa-1111/Work/${CALL}`]: projectPage('relation'),
      }),
    ).toEqual(project('relation'));
  });

  it('is each one with its id', () => {
    expect(
      properties({
        [TASKS]: 'Name,Project,Total\n',
        [`Tasks ${TASKS_ID}/${CALL}`]: page(row('property-row-number', 'Total')),
        [`Tasks aaaa-1111/${CALL}`]: projectPage('relation'),
      }),
    ).toEqual(
      listed(
        1,
        line(TASKS_ID, 'Name'),
        line(TASKS_ID, 'Project', 'relation'),
        line(TASKS_ID, 'Total', 'number'),
      ),
    );
  });

  it('is not the title if that carries the id of another database', () => {
    const title = 'Tasks 9999-2222';

    expect(
      properties({
        [OTHER_TASKS]: CSV,
        [`${title} ${TASKS_ID}.csv`]: CSV,
        [`${title}/${CALL}`]: projectPage('relation'),
      }),
    ).toEqual(
      listed(
        2,
        line(OTHER_ID, 'Name'),
        line(OTHER_ID, 'Project', 'relation'),
        line(TASKS_ID, 'Name', undefined, title),
        line(TASKS_ID, 'Project', undefined, title),
      ),
    );
  });
});

describe('a type', () => {
  it.each([
    ['that is unknown', row('property-row property-row-made_up', 'Project'), 'made_up'],
    ['with a hyphen', row('property-row property-row-a-b', 'Project'), 'a-b'],
    ['in upper case', row('property-row property-row-Text', 'Project'), 'Text'],
    ['with an entity', row('property-row property-row-a&amp;b', 'Project'), 'a&amp;b'],
    ['with an escape character', row('property-row-a\u001b[31m', 'Project'), 'a\\u001b[31m'],
    ['between other classes', row(' a\tproperty-row-url\n b ', 'Project'), 'url'],
    [
      'before a second one',
      row('property-row- property-row-url property-row-text', 'Project'),
      'url',
    ],
    ['in upper case tags', '<TR CLASS=property-row-url><TH>Project</TH></TR>', 'url'],
    [
      'in the first of two class attributes',
      '<tr class="property-row-url" class="property-row-text"><th>Project</th></tr>',
      'url',
    ],
  ])('%s is printed as written', (_case, html, type) => {
    expect(properties({ [TASKS]: CSV, [`Tasks/${CALL}`]: page(html) })).toEqual(project(type));
  });

  const projectRow = row('property-row property-row-relation', 'Project');
  const table = `<table class="properties">${projectRow}</table>`;

  it.each([
    ['after other classes', `<table class="wide properties">${projectRow}</table>`],
    ['in a page without a page body', `<article><header>${table}</header></article>`],
    ['after another table', `<table>${row('property-row-text', 'Project')}</table>${table}`],
    ['after a table in a comment', `<!-- ${projectPage('text')} -->${table}`],
    ['after a table in a script', `<script>"${projectPage('text')}"</script>${table}`],
    [
      'before a second table and a table in the page body',
      `${table}${projectPage('text')}<div class="page-body">${projectPage('text')}</div>`,
    ],
  ])('is found %s', (_case, html) => {
    expect(properties({ [TASKS]: CSV, [`Tasks/${CALL}`]: html })).toEqual(project('relation'));
  });

  it.each([
    ['the page is empty', ''],
    ['the table is in the page body', `<div class="page-body">${table}</div>`],
    ['the table is in a page body with more classes', `<div class="a page-body">${table}</div>`],
    ['the table is after the page body', `<div class="page-body"></div>${table}`],
    ['the table has no class', `<table>${projectRow}</table>`],
    ['the table has another class', `<table class="properties-2">${projectRow}</table>`],
    ['the class is not on a table', `<div class="properties">${projectRow}</div>`],
    ['the row has no class', page('<tr><th>Project</th></tr>')],
    ['the row has only the start of the class', page(row('property-row', 'Project'))],
    ['the type is empty', page(row('property-row property-row-', 'Project'))],
    ['the class is not on the row', page('<tr><th class="property-row-text">Project</th></tr>')],
    ['the name is in a cell', page('<tr class="property-row-text"><td>Project</td></tr>')],
    [
      'the name is in a second heading',
      page('<tr class="property-row-text"><th>Other</th><th>Project</th></tr>'),
    ],
    ['the name is after the row', page('<tr class="property-row-text"></tr><th>Project</th>')],
    ['the name is never closed', page('<tr class="property-row-text"><th>Project</tr>')],
    [
      'the page ends in the name',
      '<table class="properties"><tr class="property-row-text"><th>Project',
    ],
  ])('is missing if %s', (_case, html) => {
    expect(properties({ [TASKS]: CSV, [`Tasks/${CALL}`]: html })).toEqual(project());
  });
});

describe('the name of a property', () => {
  const relation = 'property-row property-row-relation';

  it.each([
    ['in tags', '<b>Pro<i>ject</i></b>', 'Project', 'Project'],
    [
      'after an SVG with a title',
      '<span class="icon"><svg><title>Icon</title><path d="M0"></path></svg></span>Project',
      'Project',
      'Project',
    ],
    ['with a comment', 'Pro<!-- > -->ject', 'Project', 'Project'],
    ['with entities', 'R&amp;D &lt;b&gt; &#39;a&#x27;', '"R&D <b> \'a\'"', "R&D <b> 'a'"],
    ['with an entity written out', '&amp;lt;', '&lt;', '&lt;'],
    ['with a lone less-than sign', 'a < b', 'a < b', 'a < b'],
    ['with white space around it', ' \n Project&nbsp;\t', 'Project', 'Project'],
    ['with white space around it in the CSV', 'Project', ' Project ', ' Project '],
    [
      'with other letters',
      '\u65e5\u672c \u{1f600}',
      '\u65e5\u672c \u{1f600}',
      '\u65e5\u672c \u{1f600}',
    ],
    ['with a line break', 'a\nb', '"a\nb"', 'a\\u000ab'],
  ])('%s is the text of the heading', (_case, heading, header, name) => {
    expect(
      properties({ [TASKS]: `Name,${header}\n`, [`Tasks/${CALL}`]: page(row(relation, heading)) }),
    ).toEqual(listed(1, line(TASKS_ID, 'Name'), line(TASKS_ID, name, 'relation')));
  });

  it.each([
    ['other case', 'project'],
    ['white space inside', 'Pro ject'],
    ['more text', 'Project 2'],
    ['no text', ''],
  ])('does not match with %s', (_case, heading) => {
    expect(properties({ [TASKS]: CSV, [`Tasks/${CALL}`]: page(row(relation, heading)) })).toEqual(
      project(),
    );
  });

  it('comes from the CSV, in the order of the CSV', () => {
    expect(
      properties({
        [TASKS]: 'Name,b,a,B\n',
        [`Tasks/${CALL}`]: page(
          row('property-row-text', 'B'),
          row('property-row-date', 'Extra'),
          row('property-row-url', 'a'),
          row('property-row-email', 'b'),
        ),
      }),
    ).toEqual(
      listed(
        1,
        line(TASKS_ID, 'Name'),
        line(TASKS_ID, 'b', 'email'),
        line(TASKS_ID, 'a', 'url'),
        line(TASKS_ID, 'B', 'text'),
      ),
    );
  });
});

describe('several row pages', () => {
  const third = `Note ${OTHER_ID}.html`;

  it('add up to one list', () => {
    expect(
      properties({
        [TASKS]: 'Name,Project,Total\n',
        [`Tasks/${CALL}`]: projectPage('relation'),
        [`Tasks/${MAIL}`]: page(
          row('property-row-relation', 'Project'),
          row('property-row-rollup', 'Total'),
        ),
        [`Tasks/${third}`]: '',
      }),
    ).toEqual(
      listed(
        1,
        line(TASKS_ID, 'Name'),
        line(TASKS_ID, 'Project', 'relation'),
        line(TASKS_ID, 'Total', 'rollup'),
      ),
    );
  });

  it.each<[string, Files]>([
    [
      'two pages disagree',
      {
        [TASKS]: CSV,
        [`Tasks/${CALL}`]: projectPage('text'),
        [`Tasks/${MAIL}`]: projectPage('number'),
      },
    ],
    [
      'a third page agrees with the first',
      {
        [TASKS]: CSV,
        [`Tasks/${CALL}`]: projectPage('text'),
        [`Tasks/${MAIL}`]: projectPage('number'),
        [`Tasks/${third}`]: projectPage('text'),
      },
    ],
    [
      'two data sources disagree',
      {
        [WORK]: CSV,
        [PRIVATE]: CSV,
        [`Tasks/Private/${CALL}`]: projectPage('text'),
        [`Tasks/Work/${MAIL}`]: projectPage('number'),
      },
    ],
    [
      'one page disagrees with itself',
      {
        [TASKS]: CSV,
        [`Tasks/${CALL}`]: page(
          row('property-row-text', 'Project'),
          row('property-row-number', 'Project'),
        ),
      },
    ],
  ])('give no type if %s', (_case, files) => {
    expect(properties(files)).toEqual(project());
  });
});

describe('nothing else is printed', () => {
  it.each(SHAPES)('from cells, page titles and page bodies, for %s', (_case, write) => {
    const path = write({
      [HOME]: '',
      [TASKS]: 'Name,Project\nSECRET,SECRET\n',
      [`Tasks/SECRET ${CALL_ID}.html`]:
        '<title>SECRET</title><h1 class="page-title">SECRET</h1>' +
        '<table class="properties">' +
        row('property-row property-row-relation', 'Project', 'SECRET') +
        row('property-row property-row-text', 'SECRET', 'SECRET') +
        '</table><div class="page-body">SECRET</div>',
    });

    expect(run('properties', path)).toEqual(project('relation'));
  });
});

describe('errors', () => {
  it('name a row page in a folder that cannot be read, and print no list', () => {
    const folder = writeFolder({
      [HOME]: '',
      [TASKS]: CSV,
      [`Tasks/${CALL}`]: projectPage('relation'),
      [`Tasks/${MAIL}`]: projectPage('relation'),
    });
    chmodSync(join(folder, 'Tasks', MAIL), 0);

    expect(run('properties', folder)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Cannot read Tasks/${MAIL}: EACCES\n`,
    });
  });

  it('name the CSV if a row page cannot be read either', () => {
    const folder = writeFolder({
      [HOME]: '',
      [TASKS]: CSV,
      [`Tasks/${CALL}`]: projectPage('relation'),
      [`Zoo ${OTHER_ID}.csv`]: CSV,
    });
    chmodSync(join(folder, 'Tasks', CALL), 0);
    chmodSync(join(folder, `Zoo ${OTHER_ID}.csv`), 0);
    const result = run('properties', folder);

    expect(result).toEqual(run('databases', folder));
    expect(result.stderr).toBe(`Cannot read Zoo ${OTHER_ID}.csv: EACCES\n`);

    chmodSync(join(folder, `Zoo ${OTHER_ID}.csv`), 0o600);
    expect(run('properties', folder).stderr).toBe(`Cannot read Tasks/${CALL}: EACCES\n`);
  });

  const damagedCall = {
    name: `Tasks/${CALL}`,
    content: `${projectPage('relation')}SECRET`,
    checksum: 1,
  };

  it.each<[string, ZipEntry[], string]>([
    ['a ZIP', [damagedCall], `Tasks/${CALL}`],
    ['a part', [{ name: PART, content: buildZip([damagedCall]) }], `${PART}/Tasks/${CALL}`],
  ])('name a row page in %s with a wrong CRC-32, and print no list', (_case, entries, name) => {
    const path = writeZip([{ name: HOME }, { name: TASKS, content: CSV }, ...entries]);

    expect(run('properties', path)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Cannot inspect ${path}: the file is incomplete or damaged (${name}), download it again\n`,
    });
  });

  it('do not come from a damaged page that is no row page', () => {
    const path = writeZip([
      { name: HOME, content: 'home', checksum: 1 },
      { name: TASKS, content: CSV },
      { name: `Tasks/${CALL}`, content: projectPage('relation') },
      { name: `Tasks/Call/${MAIL}`, content: 'mail', checksum: 1 },
    ]);

    expect(run('properties', path)).toEqual(project('relation'));
  });
});

describe('a hostile row page', () => {
  const start = '<table class="properties"><tr class="property-row property-row-text"><th>';

  it.each([
    ['unfinished tags', '<a'],
    ['headings', '<th>'],
    ['unfinished comments', '<!--'],
    ['less-than signs', '< '],
  ])(
    'with a million %s stays within the CPU time limit',
    (_case, text) => {
      const folder = writeFolder({
        [HOME]: '',
        [TASKS]: CSV,
        [`Tasks/${CALL}`]: `${start}${text.repeat(1_000_000)}`,
      });
      const { result, cpuMs } = measureCpu(() => run('properties', folder));

      expect(cpuMs).toBeLessThan(CPU_LIMIT_MS);
      expect(result).toEqual(project());
    },
    60_000,
  );
});
