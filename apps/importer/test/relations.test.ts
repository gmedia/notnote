import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { CPU_LIMIT_MS, measureCpu } from './timing';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const PROJECTS_ID = '99998888777766665555444433332222';
const OTHER_ID = '11112222333344445555666677778888';
const CALL_ID = '0000111122223333444455556666777f';
const MAIL_ID = '0000111122223333444455556666888f';
const SITE_ID = '0000111122223333444455556666999f';
const SITE_ID_WITH_DASHES = '00001111-2222-3333-4444-55556666999f';
const MISSING_ID = 'fedcba9876543210fedcba9876543210';
const HOME = `Home ${HOME_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const PROJECTS = `Projects ${PROJECTS_ID}.csv`;
const CALL = `Call ${CALL_ID}.html`;
const MAIL = `Mail ${MAIL_ID}.html`;
const SITE = `Site ${SITE_ID}.html`;
const PART = 'Export-1-Part-1.zip';

const TO_SITE = link(`../Projects/Site%20${SITE_ID}.html`);
const TO_SITE_ON_NOTION = link(`https://www.notion.so/Site-${SITE_ID}?pvs=4`);
const TO_MISSING = link(`https://app.notion.com/p/Old-${MISSING_ID}?pvs=21`);
const TO_CALL = link(`Call%20${CALL_ID}.html`);
const TO_HOME = link(`../Home%20${HOME_ID}.html`);

const EXAMPLE: Files = {
  'Home 0123456789abcdef0123456789abcdef.html': '',
  'Tasks aaaabbbbccccddddeeeeffff00001111.csv':
    'Name,Project,Blocked by,Owner\nCall,Site,,\nMail,"Site, Old",Call,\n',
  'Tasks/Call 0000111122223333444455556666777f.html':
    '<table class="properties"><tbody><tr class="property-row property-row-relation"><th>Project</th><td><a href="../Projects/Site%200000111122223333444455556666999f.html">Site</a></td></tr><tr class="property-row property-row-relation"><th>Blocked by</th><td></td></tr><tr class="property-row property-row-relation"><th>Owner</th><td></td></tr></tbody></table><div class="page-body"></div>',
  'Tasks/Mail 0000111122223333444455556666888f.html':
    '<table class="properties"><tbody><tr class="property-row property-row-relation"><th>Project</th><td><a href="../Projects/Site%200000111122223333444455556666999f.html">Site</a>, <a href="https://app.notion.com/p/Old-fedcba9876543210fedcba9876543210?pvs=21">Old</a></td></tr><tr class="property-row property-row-relation"><th>Blocked by</th><td><a href="Call%200000111122223333444455556666777f.html">Call</a></td></tr><tr class="property-row property-row-relation"><th>Owner</th><td></td></tr></tbody></table><div class="page-body"></div>',
  'Projects 99998888777766665555444433332222.csv': 'Name\nSite\n',
  'Projects/Site 0000111122223333444455556666999f.html': '',
};

type Totals = [databases: number, rowPages: number, relations: number, links: number, not: number];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-relations-'));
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

function relations(files: Files) {
  return run('relations', writeFolder({ [HOME]: '', ...files }));
}

function listed([databases, rowPages, count, links, not]: Totals, ...lines: string[]) {
  return {
    exitCode: 0,
    stdout:
      (lines.length === 0 ? '' : `${lines.join('\n')}\n\n`) +
      `Databases:    ${databases}\nRow pages:    ${rowPages}\n` +
      `Relations:    ${count}\nLinks:        ${links}, ${not} not in this export\n`,
    stderr: '',
  };
}

function printed(value: object) {
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function line(target: string, links?: number, property = 'Project', from = `Tasks ${TASKS_ID}`) {
  return `Relation: ${from} -> ${property} -> ${target}${links === undefined ? '' : ` (links: ${links})`}`;
}

function link(address: string): string {
  return `<a href="${address}">Site</a>`;
}

function row(property: string, cell: string, type = 'relation'): string {
  return `<tr class="property-row property-row-${type}"><th>${property}</th><td>${cell}</td></tr>`;
}

function page(...rows: string[]): string {
  return `<table class="properties"><tbody>${rows.join('')}</tbody></table><div class="page-body"></div>`;
}

function projectPage(...links: string[]): string {
  return page(row('Project', links.join(', ')));
}

function withCall(html: string): Files {
  return {
    [TASKS]: 'Name,Project\n',
    [`Tasks/${CALL}`]: html,
    [PROJECTS]: 'Name\n',
    [`Projects/${SITE}`]: '',
  };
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
  it.each(SHAPES)('names the database behind each relation, for %s', (_case, write) => {
    expect(run('relations', write(EXAMPLE))).toEqual({
      exitCode: 0,
      stdout:
        'Relation: Tasks aaaabbbbccccddddeeeeffff00001111 -> Project -> Projects 99998888777766665555444433332222 (links: 2)\n' +
        'Relation: Tasks aaaabbbbccccddddeeeeffff00001111 -> Project -> not in this export (links: 1)\n' +
        'Relation: Tasks aaaabbbbccccddddeeeeffff00001111 -> Blocked by -> Tasks aaaabbbbccccddddeeeeffff00001111 (links: 1)\n' +
        'Relation: Tasks aaaabbbbccccddddeeeeffff00001111 -> Owner -> no links\n' +
        '\n' +
        'Databases:    2\n' +
        'Row pages:    3\n' +
        'Relations:    3\n' +
        'Links:        4, 1 not in this export\n',
      stderr: '',
    });
  });

  it.each(SHAPES)('is printed as JSON, for %s', (_case, write) => {
    const tasks = { title: 'Tasks', id: TASKS_ID };
    const value = {
      rowPages: 3,
      relations: [
        {
          ...tasks,
          property: 'Project',
          targets: [{ title: 'Projects', id: PROJECTS_ID, links: 2 }],
          unknownDatabase: 0,
          notInExport: 1,
        },
        {
          ...tasks,
          property: 'Blocked by',
          targets: [{ ...tasks, links: 1 }],
          unknownDatabase: 0,
          notInExport: 0,
        },
        { ...tasks, property: 'Owner', targets: [], unknownDatabase: 0, notInExport: 0 },
      ],
    };

    expect(run('relations', write(EXAMPLE), '--json')).toEqual(printed(value));
  });

  it.each(SHAPES)('has only totals with all files in one folder, for %s', (_case, write) => {
    const files = Object.entries(EXAMPLE).map(([name, content]) => [basename(name), content]);
    const path = write(Object.fromEntries(files));

    expect(run('relations', path)).toEqual({
      exitCode: 0,
      stdout:
        'Databases:    2\n' +
        'Row pages:    0\n' +
        'Relations:    0\n' +
        'Links:        0, 0 not in this export\n',
      stderr: '',
    });
    expect(run('relations', path, '--json')).toEqual(printed({ rowPages: 0, relations: [] }));
  });
});

describe('the relations', () => {
  it('are the properties with the type relation, in the same order', () => {
    const folder = writeFolder({
      [HOME]: '',
      [`Zoo ${OTHER_ID}.csv`]: 'Name,Keeper\n',
      [`Zoo/${SITE}`]: page(row('Keeper', TO_MISSING)),
      [TASKS]: 'Name,Site,Note,Mixed,No type, Project ,Project,"a\nb"\n',
      [`Tasks/${CALL}`]: page(
        row('a\nb', TO_CALL),
        row('Project', TO_CALL),
        row('Mixed', TO_CALL),
        row('Not in the CSV', TO_CALL),
        row('Note', TO_CALL, 'text'),
        row('Site', TO_CALL),
      ),
      [`Tasks/${MAIL}`]: page(row('Mixed', TO_CALL, 'text')),
    });
    const starts = run('properties', folder)
      .stdout.split('\n')
      .filter((text) => text.endsWith(' (type: relation)'))
      .map((text) => text.replace(/^Property: (.*) \(type: relation\)$/, 'Relation: $1 -> '));
    const { stdout } = run('relations', folder);

    expect(starts).toHaveLength(5);
    expect(stdout.split('\n').slice(0, 6)).toEqual([
      ...starts.map((start) => expect.stringMatching(`^${start.replaceAll('\\', '\\\\')}`)),
      '',
    ]);
    expect(stdout).toContain('\nRelations:    5\nLinks:        5, 1 not in this export\n');
    expect(JSON.parse(run('relations', folder, '--json').stdout)).toMatchObject({
      relations: ['Site', ' Project ', 'Project', 'a\nb', 'Keeper'].map((property) => ({
        property,
      })),
    });
  });

  it('have the type of the first of two classes', () => {
    const cell = `<th>Project</th><td>${TO_SITE}</td></tr>`;

    expect(
      relations(withCall(page(`<tr class="property-row-relation property-row-text">${cell}`))),
    ).toEqual(listed([2, 2, 1, 1, 0], line(`Projects ${PROJECTS_ID}`, 1)));
    expect(
      relations(withCall(page(`<tr class="property-row-text property-row-relation">${cell}`))),
    ).toEqual(listed([2, 2, 0, 0, 0]));
  });
});

describe('a link', () => {
  const start = '<tr class="property-row-relation"><th>Project</th>';

  it.each([
    ['to a file that exists', projectPage(TO_SITE)],
    ['to a path that does not exist', projectPage(link(`Gone/Site%20${SITE_ID}.html`))],
    ['with only the ID as the file name', projectPage(link(`${SITE_ID}.html`))],
    ['with a space that is not encoded', projectPage(link(`Site ${SITE_ID}.html`))],
    ['with an encoded point', projectPage(link(`Site%20${SITE_ID}%2ehtml`))],
    [
      'with an encoded letter in the ID',
      projectPage(link(`Site%20${SITE_ID.slice(0, -1)}%66.html`)),
    ],
    ['with an encoded colon', projectPage(link(`Note%3A%20Site%20${SITE_ID}.html`))],
    ['with an encoded question mark', projectPage(link(`Site%3F%20${SITE_ID}.html`))],
    ['with an encoded number sign', projectPage(link(`Site%20%231%20${SITE_ID}.html`))],
    ['with a percent sign that is not encoded', projectPage(link(`100%/Site ${SITE_ID}.html`))],
    ['with a query', projectPage(link(`Site%20${SITE_ID}.html?pvs=4`))],
    ['with a fragment', projectPage(link(`Site%20${SITE_ID}.html#start`))],
    ['with a query and a fragment', projectPage(link(`Site%20${SITE_ID}.html?a=/b.md#c?d`))],
    ['with entities', projectPage(link(`Site&#32;&#x30;${SITE_ID.slice(1)}&#46;html`))],
    ['in upper case', projectPage(link(`Site%20${SITE_ID.toUpperCase()}.HTML`))],
    ['to www.notion.so', projectPage(TO_SITE_ON_NOTION)],
    ['to app.notion.com', projectPage(link(`https://app.notion.com/p/${SITE_ID}`))],
    ['to Notion with dashes', projectPage(link(`https://notion.so/${SITE_ID_WITH_DASHES}`))],
    ['to Notion in upper case', projectPage(link(`HTTPS://NOTION.SO/${SITE_ID.toUpperCase()}`))],
    [
      'in upper case tags',
      `<TABLE CLASS=properties><TR CLASS=property-row-relation><TH>Project</TH><TD><A HREF=${SITE_ID}.html>`,
    ],
    ['without quotes', projectPage(`<a href=${SITE_ID}.html>Site</a>`)],
    ['that never closes', projectPage(`<a href="${SITE_ID}.html">`)],
    ['before a second address', projectPage(`<a href="${SITE_ID}.html" href="${CALL_ID}.html">`)],
    ['in other tags', projectPage(`<ul><li><span>${TO_SITE}</span></li></ul>`)],
    ['in the second cell', page(`${start}<td></td><td>${TO_SITE}</td></tr>`)],
    [
      'in a cell before the name',
      page(`<tr class="property-row-relation"><td>${TO_SITE}</td><th>Project</th></tr>`),
    ],
    ['in a cell that never closes', page(`${start}<td>${TO_SITE}</tr>`)],
    [
      'in a page without a page body',
      `<table class="properties">${row('Project', TO_SITE)}</table>`,
    ],
  ])('%s counts', (_case, html) => {
    expect(relations(withCall(html))).toEqual(
      listed([2, 2, 1, 1, 0], line(`Projects ${PROJECTS_ID}`, 1)),
    );
  });

  it('matches an ID in upper case in the file name', () => {
    const files = withCall(projectPage(link(`Big%20${'abcdef00'.repeat(4)}.html`)));

    expect(relations({ ...files, [`Projects/Big ${'ABCDEF00'.repeat(4)}.html`]: '' })).toEqual(
      listed([2, 3, 1, 1, 0], line(`Projects ${PROJECTS_ID}`, 1)),
    );
  });
});

describe('no link', () => {
  const cell = (content: string) => row('Project', content);

  it.each([
    ['an empty address', cell(link(''))],
    ['a fragment', cell(link('#top'))],
    ['a fragment that looks like a file', cell(link(`#Site%20${SITE_ID}.html`))],
    ['a file without an ID', cell(link('Notes.html'))],
    ['a file on another website', cell(link(`https://example.com/${SITE_ID}.html`))],
    ['a file on a website without a scheme', cell(link(`//example.com/${SITE_ID}.html`))],
    ['a page ID on another website', cell(link(`https://example.com/Site-${SITE_ID}`))],
    ['a Notion address without encryption', cell(link(`http://www.notion.so/Site-${SITE_ID}`))],
    ['a path from the root', cell(link(`/Projects/Site%20${SITE_ID}.html`))],
    ['a path from the root that is encoded', cell(link(`%2FProjects/Site%20${SITE_ID}.html`))],
    ['a mail address', cell(link(`mailto:${SITE_ID}.html`))],
    ['an ID that is one digit short', cell(link(`Site%20${SITE_ID.slice(1)}.html`))],
    ['a file with text after the ID', cell(link(`Site%20${SITE_ID}%20.html`))],
    ['a file with another ending', cell(link(`Site%20${SITE_ID}.md`))],
    ['a file with a longer ending', cell(link(`Site%20${SITE_ID}.html.zip`))],
    ['a page in the query', cell(link(`a.html?Site%20${SITE_ID}.html`))],
    ['a page in the fragment', cell(link(`a.html#Site%20${SITE_ID}.html`))],
    ['an image', cell(`<img src="Site%20${SITE_ID}.html">`)],
    ['an <a> with src', cell(`<a src="Site%20${SITE_ID}.html">Site</a>`)],
    ['an <a> without an address', cell('<a>Site</a>')],
    ['a <link>', cell(`<link href="Site%20${SITE_ID}.html">`)],
    ['an end tag with an address', cell(`</a href="Site%20${SITE_ID}.html">`)],
    ['a link in a comment', cell(`<!-- ${TO_SITE} -->`)],
    ['a link in a script', cell(`<script>"${TO_SITE}"</script>`)],
    [
      'a link in the heading',
      `<tr class="property-row-relation"><th><a href="${SITE_ID}.html">Project</a></th><td></td></tr>`,
    ],
    [
      'a link in a second heading',
      `<tr class="property-row-relation"><th>Project</th><td><th>${TO_SITE}</th></tr>`,
    ],
    ['a link next to the cell', cell(`</td>${TO_SITE}`)],
    ['a link between two rows', `${cell('')}${TO_SITE}`],
    [
      'a link before the heading, after a cell that never closes',
      `${cell('').replace('</td>', '')}<tr class="property-row-relation">${TO_SITE}<th>Project</th></tr>`,
    ],
    ['a cell between two rows', `${cell('')}<td>${TO_SITE}</td>`],
    ['a link in a row without a type', `${cell('')}<tr><th>Project</th><td>${TO_SITE}</td></tr>`],
    ['a link in a row of another property', `${cell('')}${row('Extra', TO_SITE)}`],
    ['a link in the text of another type', `${cell('')}${row('Name', TO_SITE, 'text')}`],
    ['a link in a second table', `${cell('')}</table><table class="properties">${cell(TO_SITE)}`],
    ['a link in the page body', `${cell('')}<div class="page-body">${cell(TO_SITE)}</div>`],
  ])('is %s', (_case, rows) => {
    const alone = writeFolder({ [HOME]: '', ...withCall(page(rows)) });
    const seen = relations({ ...withCall(page(rows)), [`Tasks/${MAIL}`]: projectPage(TO_CALL) });

    expect(run('relations', alone)).toEqual(listed([2, 2, 1, 0, 0], line('no links')));
    expect(run('relations', alone, '--json')).toEqual(
      printed({
        rowPages: 2,
        relations: [
          {
            title: 'Tasks',
            id: TASKS_ID,
            property: 'Project',
            targets: [],
            unknownDatabase: 0,
            notInExport: 0,
          },
        ],
      }),
    );
    expect(seen).toEqual(listed([2, 3, 1, 1, 0], line(`Tasks ${TASKS_ID}`, 1)));
  });
});

describe('the database of a linked page', () => {
  it.each<[string, string, Files]>([
    ['outside every database folder', TO_HOME, {}],
    ['in the folder of a row', link(`${MAIL_ID}.html`), { [`Projects/Site/${MAIL}`]: '' }],
    [
      'in the folder that two databases share',
      link(`${MAIL_ID}.html`),
      { [`a/${TASKS}`]: '', [`a/Tasks ${OTHER_ID}.csv`]: '', [`a/Tasks/${MAIL}`]: '' },
    ],
  ])('is unknown for a page %s', (_case, html, files) => {
    const exported = {
      [HOME]: '',
      [`People ${'e'.repeat(32)}.csv`]: 'Name,Project\n',
      [`People/${CALL}`]: projectPage(html),
      ...files,
    };
    const { stdout } = run('relations', writeFolder(exported));

    expect(stdout).toContain(line('unknown database', 1, 'Project', `People ${'e'.repeat(32)}`));
    expect(stdout).toContain('\nRow pages:    1\nRelations:    1\nLinks:        1, 0 not in');
  });

  it('is unknown for a page in the folders of two databases', () => {
    expect(
      relations({ ...withCall(projectPage(TO_SITE)), [`Tasks/${SITE}`]: projectPage() }),
    ).toEqual(listed([2, 3, 1, 1, 0], line('unknown database', 1)));
  });

  it('is unknown for a page in a folder that belongs to two databases', () => {
    const work = `Work ${OTHER_ID}`;

    expect(
      relations({
        [`Tasks ${TASKS_ID}_Work ${PROJECTS_ID}.csv`]: 'Name,Project\n',
        [`Tasks/${work}.csv`]: 'Name,Project\n',
        [`Tasks/Work/${CALL}`]: projectPage(TO_CALL),
      }),
    ).toEqual(
      listed(
        [2, 1, 2, 2, 0],
        line('unknown database', 1),
        line('unknown database', 1, 'Project', work),
      ),
    );
  });

  it('is known for a page that is also outside every database folder', () => {
    expect(relations({ ...withCall(projectPage(TO_SITE)), [`Copy/${SITE}`]: '' })).toEqual(
      listed([2, 2, 1, 1, 0], line(`Projects ${PROJECTS_ID}`, 1)),
    );
  });

  it('is known for a page that one database has twice', () => {
    expect(
      relations({
        ...withCall(projectPage(TO_SITE)),
        [`Projects ${PROJECTS_ID}/${SITE}`]: '',
        [`Projects 9999-2222/${SITE}`]: '',
      }),
    ).toEqual(listed([2, 3, 1, 1, 0], line(`Projects ${PROJECTS_ID}`, 1)));
  });
});

describe('a page that is not in this export', () => {
  it.each<[string, string, Files]>([
    ['by its path', link(`../Old/Old%20${MISSING_ID}.html`), {}],
    ['by its address', TO_MISSING, {}],
    ['that is a database', link(`../Projects%20${PROJECTS_ID}.html`), {}],
    ['in a folder of the system', TO_MISSING, { [`__MACOSX/Old ${MISSING_ID}.html`]: '' }],
  ])('counts %s', (_case, html, files) => {
    expect(relations({ ...withCall(projectPage(html)), ...files })).toEqual(
      listed([2, 2, 1, 1, 1], line('not in this export', 1)),
    );
  });
});

describe('the count', () => {
  it('has a page once per row page and property', () => {
    expect(
      relations({
        ...withCall(''),
        [TASKS]: 'Name,Project,Other\n',
        [`Tasks/${CALL}`]: page(
          row('Project', TO_SITE + TO_SITE_ON_NOTION + TO_SITE + TO_MISSING),
          row('Other', TO_SITE),
          row('Project', TO_SITE + link(`Old%20${MISSING_ID}.html`)),
        ),
        [`Tasks/${MAIL}`]: projectPage(TO_SITE_ON_NOTION),
      }),
    ).toEqual(
      listed(
        [2, 3, 2, 4, 1],
        line(`Projects ${PROJECTS_ID}`, 2),
        line('not in this export', 1),
        line(`Projects ${PROJECTS_ID}`, 1, 'Other'),
      ),
    );
  });

  it('has a row that links to itself', () => {
    expect(relations(withCall(projectPage(TO_CALL)))).toEqual(
      listed([2, 2, 1, 1, 0], line(`Tasks ${TASKS_ID}`, 1)),
    );
  });

  it('has the lines by title, then ID, then unknown and missing pages', () => {
    const rowId = (digit: string) => digit.repeat(32);
    const files = {
      [HOME]: '',
      [TASKS]: 'Name,Project\n',
      [`Tasks/${CALL}`]: projectPage(
        ...[TO_MISSING, TO_HOME],
        ...['1', '2', '3', '4'].map((digit) => link(`${rowId(digit)}.html`)),
        link(`${'5'.repeat(32)}.html`),
      ),
      [`Zoo ${rowId('a')}.csv`]: '',
      [`Zoo/Row ${rowId('1')}.html`]: '',
      [`x/Area ${rowId('c')}.csv`]: '',
      [`x/Area/Row ${rowId('2')}.html`]: '',
      [`y/Area ${rowId('b')}.csv`]: '',
      [`y/Area/Row ${rowId('3')}.html`]: '',
      [`y/Area/Row ${rowId('4')}.html`]: '',
    };
    const folder = writeFolder(files);

    expect(run('relations', folder)).toEqual(
      listed(
        [4, 5, 1, 7, 2],
        line(`Area ${rowId('b')}`, 2),
        line(`Area ${rowId('c')}`, 1),
        line(`Zoo ${rowId('a')}`, 1),
        line('unknown database', 1),
        line('not in this export', 2),
      ),
    );
    expect(run('relations', folder, '--json')).toEqual(
      printed({
        rowPages: 5,
        relations: [
          {
            title: 'Tasks',
            id: TASKS_ID,
            property: 'Project',
            targets: [
              { title: 'Area', id: rowId('b'), links: 2 },
              { title: 'Area', id: rowId('c'), links: 1 },
              { title: 'Zoo', id: rowId('a'), links: 1 },
            ],
            unknownDatabase: 1,
            notInExport: 2,
          },
        ],
      }),
    );
  });
});

describe('what is printed', () => {
  it.each(SHAPES)('has no content of a row page, for %s', (_case, write) => {
    const path = write({
      [HOME]: '<title>SECRET</title>SECRET',
      [PROJECTS]: 'Name\nSECRET\n',
      [`Projects/${SITE}`]: 'SECRET',
      [TASKS]: 'Name,Project,Note\nSECRET,SECRET,SECRET\n',
      [`Tasks/SECRET ${CALL_ID}.html`]:
        '<title>SECRET</title><h1 class="page-title">SECRET</h1><table class="properties">' +
        row('Project', `SECRET<a href="SECRET%20${SITE_ID}.html">SECRET</a>`) +
        row('Project', `<a href="https://www.notion.so/SECRET-${MISSING_ID}?SECRET">SECRET</a>`) +
        row('Note', 'SECRET', 'SECRET') +
        row('SECRET', 'SECRET') +
        '</table><div class="page-body">SECRET</div>',
    });
    const text = run('relations', path);
    const json = run('relations', path, '--json');

    expect(text).toEqual(
      listed([2, 2, 1, 2, 1], line(`Projects ${PROJECTS_ID}`, 1), line('not in this export', 1)),
    );
    expect(json).toMatchObject({ exitCode: 0, stderr: '' });
    expect(json.stdout).toContain('"notInExport": 1');
    expect(json.stdout).not.toMatch(new RegExp(`SECRET|${MISSING_ID}|${SITE_ID}`));
  });

  it('has escapes for control characters, as in properties', () => {
    const folder = writeFolder({
      [HOME]: '',
      [`Ta\u001bsks ${TASKS_ID}.csv`]: 'Name,"Pro\n\u009bject"\n',
      [`Ta\u001bsks/${CALL}`]: page(row('Pro\n\u009bject', TO_CALL)),
    });
    const from = `Ta\\u001bsks ${TASKS_ID}`;
    const json = run('relations', folder, '--json').stdout;

    expect(run('properties', folder).stdout).toContain(`${from} -> Pro\\u000a\\u009bject (type`);
    expect(run('relations', folder)).toEqual(
      listed([1, 1, 1, 1, 0], line(from, 1, 'Pro\\u000a\\u009bject', from)),
    );
    expect(json.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(JSON.parse(json)).toMatchObject({
      relations: [{ title: 'Ta\u001bsks', property: 'Pro\n\u009bject' }],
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
    ['a path and --jsn', () => [writeFolder(EXAMPLE), '--jsn'], /^NotNote importer\n/],
    ['only --jsn', () => ['--jsn'], /^Cannot inspect --jsn: it does not exist\n$/],
    ['a missing path', () => [newPath('no\npe')], /\\u000ape: it does not exist\n$/],
    ['an empty folder', () => [writeFolder({})], /^No Notion page found in /],
    ['a Markdown export', () => [writeFolder({ [`Home ${HOME_ID}.md`]: '' })], /Markdown export/],
    [
      'a ZIP that is cut off',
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
    ['an unreadable row page', () => [unreadable(`Tasks/${MAIL}`)], /^Cannot read .+: EACCES\n$/],
    ['an unreadable CSV', () => [unreadable(PROJECTS)], /^Cannot read .+: EACCES\n$/],
    [
      'a header with an open quote',
      () => [writeFolder({ [HOME]: '', [TASKS]: '"Name' })],
      /a quote in its header is not closed\n$/,
    ],
  ])('are those of properties for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('relations', ...args);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(result).toEqual(run('properties', ...args));
    expect(run('relations', ...args, '--json')).toEqual(result);
    expect(run('relations', '--json', ...args)).toEqual(result);
  });

  it('do not come from a damaged page that is no row page', () => {
    const path = writeZip([
      ...entriesOf(withCall(projectPage(TO_HOME))),
      damaged(HOME),
      damaged(`Tasks/Call/${MAIL}`),
    ]);

    expect(run('relations', path)).toEqual(listed([2, 2, 1, 1, 0], line('unknown database', 1)));
  });
});

describe('a hostile row page', () => {
  const start = '<table class="properties"><tr class="property-row-relation"><th>Project</th><td>';
  const none = listed([2, 2, 1, 0, 0], line('no links'));
  const one = listed([2, 2, 1, 1, 0], line(`Projects ${PROJECTS_ID}`, 1));

  it.each([
    ['a million unfinished tags', '<a'.repeat(1_000_000), none],
    ['100,000 links to no page', '<a href=a.html>'.repeat(100_000), none],
    ['100,000 links to one page', TO_SITE.repeat(100_000), one],
    ['100,000 addresses of one page', TO_SITE_ON_NOTION.repeat(100_000), one],
    ['20,000 rows', `</td></tr>${row('Project', TO_SITE)}`.repeat(20_000), one],
    ['a long address', link(`${'%20'.repeat(1_000_000)}${SITE_ID}.html`), one],
  ])(
    'with %s stays within the CPU time limit',
    (_case, content, result) => {
      const folder = writeFolder({ [HOME]: '', ...withCall(start + content) });
      const { result: actual, cpuMs } = measureCpu(() => run('relations', folder));

      expect(cpuMs).toBeLessThan(CPU_LIMIT_MS);
      expect(actual).toEqual(result);
    },
    60_000,
  );
});

describe('usage', () => {
  it('lists relations after properties, and names it in both sentences', () => {
    expect(usage()).toContain(
      '\n  notnote-import properties <export.zip>\n' +
        '  notnote-import relations <folder>\n' +
        '  notnote-import relations <export.zip>\n' +
        '  notnote-import missing-relations <folder>\n' +
        '  notnote-import missing-relations <export.zip>\n' +
        '  notnote-import attachments <folder>\n',
    );
    expect(usage()).toMatch(
      /\nAdd --json to .*, properties, relations, missing-relations, attachments, .* as JSON\.\n/,
    );
    expect(usage()).toMatch(
      /\nOnly .*, properties, relations, missing-relations, attachments, .* work so far\. /,
    );
  });
});
