import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { CPU_LIMIT_MS, measureCpu } from './timing';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const CALL_ID = '0000111122223333444455556666777f';
const HOME = `Home ${HOME_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const PART = 'Export-1-Part-1.zip';

const IMAGE = '<img src="a.png" class="icon user-icon"/>';
const INITIAL =
  '<span class="icon text-icon user-icon"><span class="user-icon-inner">B</span></span>';

const EXAMPLE: Files = {
  [HOME]: '<title>Home</title><p>Ask <span class="user">@Ana Lima</span> first</p>',
  [`Tasks ${TASKS_ID}.csv`]: 'Name,Owner\nCall,"Ana Lima, Budi Santoso"\n',
  [`Tasks/${CALL}`]:
    '<title>Call</title><table class="properties"><tbody>' +
    '<tr class="property-row property-row-person"><th>Owner</th><td>' +
    `<span class="user">${IMAGE}Ana Lima</span><span class="user">${INITIAL}Budi Santoso</span>` +
    '</td></tr></tbody></table>',
};

type Listed = [name: string, pages: number];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-people-'));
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

function person(content: string): string {
  return `<span class="user">${content}</span>`;
}

function listed(...people: Listed[]) {
  const lines = people.map(([name, pages]) => `Person: ${name} (pages: ${pages})\n`);
  return {
    exitCode: 0,
    stdout: `${lines.length === 0 ? '' : `${lines.join('')}\n`}People:       ${people.length}\n`,
    stderr: '',
  };
}

function printed(...people: Listed[]) {
  const value = { people: people.map(([name, pages]) => ({ name, pages })) };
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  [
    'a ZIP with a part',
    (files) => writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
];

describe('the list', () => {
  it.each(SHAPES)('has a line for each person and a total, for %s', (_case, write) => {
    expect(run('people', write(EXAMPLE))).toEqual({
      exitCode: 0,
      stdout:
        'Person: Ana Lima (pages: 2)\n' +
        'Person: Budi Santoso (pages: 1)\n' +
        '\n' +
        'People:       2\n',
      stderr: '',
    });
  });

  it.each(SHAPES)('is printed as JSON, for %s', (_case, write) => {
    const value = {
      people: [
        { name: 'Ana Lima', pages: 2 },
        { name: 'Budi Santoso', pages: 1 },
      ],
    };

    expect(run('people', write(EXAMPLE), '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify(value, null, 2)}\n`,
      stderr: '',
    });
  });

  it.each(SHAPES)('has only a total of 0 without people, for %s', (_case, write) => {
    const path = write({ [HOME]: '<title>Home</title><p>Text</p>' });

    expect(run('people', path)).toEqual({
      exitCode: 0,
      stdout: 'People:       0\n',
      stderr: '',
    });
    expect(run('people', path, '--json')).toEqual({
      exitCode: 0,
      stdout: '{\n  "people": []\n}\n',
      stderr: '',
    });
  });
});

describe('a person', () => {
  it.each<[string, string, string[]]>([
    ['in upper case tags, with a second class', '<SPAN CLASS="x user">Ana</SPAN>', ['Ana']],
    ['without quotes', '<span class=user>Ana</span>', ['Ana']],
    [
      'with other white space between the classes',
      '<span class="\tx\n\fuser\r">Ana</span>',
      ['Ana'],
    ],
    [
      'with spans in the name',
      person('<span>Ana</span> <span><span>Li</span>ma</span>'),
      ['Ana Lima'],
    ],
    ['with other tags in the name', person('<b>Ana</b> <i>Lima</i>'), ['Ana Lima']],
    ['with an image as avatar', person(`${IMAGE}Ana`), ['Ana']],
    ['with an initial as avatar', person(`${INITIAL}Budi`), ['Budi']],
    ['with an avatar after the name', person(`Budi${INITIAL}`), ['Budi']],
    ['with two avatars', person(`${INITIAL}Bu${INITIAL}di`), ['Budi']],
    [
      'with an avatar in an avatar',
      person(`<span class="user-icon">x${INITIAL}y</span>Budi`),
      ['Budi'],
    ],
    ['with an avatar before an @', person(`${INITIAL}@Ana`), ['Ana']],
    ['with an image before an @', person(`${IMAGE} @Ana`), ['Ana']],
    ['with two @', person('@@Ana'), ['@Ana']],
    ['with an @ in the name', person('Ana@Lima'), ['Ana@Lima']],
    ['with white space around the name', person(' \n&nbsp;@Ana Lima\t '), ['Ana Lima']],
    ['with entities', person('Ana &amp; Budi &#76;&#x69;ma'), ['Ana & Budi Lima']],
    ['with an entity as @', person('&#64;Ana'), ['Ana']],
    ['with < in the name', person('Ana < Budi'), ['Ana < Budi']],
    ['with a comment in the name', person('An<!-- x</span> -->a'), ['Ana']],
    ['with a script in the name', person('An<script>"x</span>"</script>a'), ['Ana']],
    ['with a person in the name', person(`Ana ${person('Budi')} Lima`), ['Ana Budi Lima']],
    [
      'with a person in the avatar',
      person(`<span class="user-icon">${person('Budi')}</span>Ana`),
      ['Ana'],
    ],
    [
      'with a class that only starts like that of an avatar',
      person('<span class="user-icon-inner">Ana</span>'),
      ['Ana'],
    ],
    ['in a span', `<span>${person('Ana')}</span> text`, ['Ana']],
    ['after an end tag without a start', `</span></span>${person('Ana')}`, ['Ana']],
    ['next to another one', person('Budi') + person('Ana'), ['Ana', 'Budi']],
    ['before one that never closes', `${person('Ana')}<span class="user">Budi`, ['Ana']],
  ])('%s is listed with the name', (_case, html, names) => {
    const folder = writeFolder({ [HOME]: `<title>Home</title><p>Ask ${html} first</p>` });
    const people = names.map((name): Listed => [name, 1]);

    expect(run('people', folder)).toEqual(listed(...people));
    expect(run('people', folder, '--json')).toEqual(printed(...people));
  });
});

describe('no person', () => {
  it.each([
    ['an empty name', person('')],
    ['only white space', person(' \n\t&nbsp;')],
    ['only an @', person('@')],
    ['an @ and white space', person(' @ ')],
    ['only an image as avatar', person(IMAGE)],
    ['only an initial as avatar', person(INITIAL)],
    ['a span that never closes', '<span class="user">Ana'],
    [
      'a span that closes only its avatar',
      '<span class="user"><span class="user-icon">A</span>Ana',
    ],
    ['a longer class', '<span class="users">Ana</span>'],
    ['a class in upper case', '<span class="User">Ana</span>'],
    ['another tag', '<div class="user">Ana</div>'],
    ['a span without a class', '<span id="user">Ana</span>'],
    ['an avatar outside of a person', INITIAL],
    ['an end tag with the class', '</span class="user">Ana</span>'],
    ['a name in ordinary text', '<p>@Ana</p>'],
    ['a person in a comment', `<!-- ${person('Ana')} -->`],
    ['a person in a script', `<script>"${person('Ana')}"</script>`],
  ])('is %s', (_case, html) => {
    const seen = writeFolder({ [HOME]: `<title>Home</title>${person('Seen')}${html}` });
    const alone = writeFolder({ [HOME]: `<title>Home</title>${html}` });

    expect(run('people', seen)).toEqual(listed(['Seen', 1]));
    expect(run('people', alone)).toEqual(listed());
    expect(run('people', alone, '--json')).toEqual(printed());
  });
});

describe('the number', () => {
  it.each(SHAPES)('is that of the pages that pages prints, for %s', (_case, write) => {
    const html = person('Ana') + person('@Ana');
    const path = write({
      [HOME]: html + person('Budi'),
      [`a/${CALL}`]: html,
      [`b/${CALL}`]: html,
      [`Tasks ${TASKS_ID}.csv`]: `Name,Owner\nCall,${person('Csv')}\n`,
      [`Tasks ${TASKS_ID}_all.csv`]: `Name,Owner\nCall,${person('Csv')}\n`,
      [`Tasks ${TASKS_ID}.html`]: html + person('Database'),
      'index.html': html + person('Index'),
      [`${HOME_ID}.html`]: html + person('Unnamed'),
      [`__MACOSX/${HOME}`]: html + person('System'),
    });

    expect(run('pages', path).stdout).toContain('Pages:        3 ');
    expect(run('people', path)).toEqual(listed(['Ana', 3], ['Budi', 1]));
    expect(run('people', path, '--json')).toEqual(printed(['Ana', 3], ['Budi', 1]));
  });

  it('does not include the page of a database, which is not read', () => {
    const path = writeZip([
      { name: HOME, content: person('Ana') },
      { name: `Tasks ${TASKS_ID}.csv`, content: 'Name\n', checksum: 1 },
      { name: `Tasks ${TASKS_ID}.html`, content: person('Ana'), checksum: 1 },
    ]);

    expect(run('people', path)).toEqual(listed(['Ana', 1]));
  });
});

describe('the order', () => {
  it.each(SHAPES)('is by name in code unit order, for %s', (_case, write) => {
    const path = write({
      [HOME]: ['\u00e9va', 'ana', 'Zoe', '\uff21na', 'Ana Lima'].map(person).join(''),
      [CALL]: ['\u{1f600}', 'zoe', 'Ana', 'ana', 'Ana-Lima'].map(person).join(''),
    });
    const people: Listed[] = [
      ['Ana', 1],
      ['Ana Lima', 1],
      ['Ana-Lima', 1],
      ['Zoe', 1],
      ['ana', 2],
      ['zoe', 1],
      ['\u00e9va', 1],
      ['\u{1f600}', 1],
      ['\uff21na', 1],
    ];

    expect(run('people', path)).toEqual(listed(...people));
    expect(run('people', path, '--json')).toEqual(printed(...people));
  });
});

describe('content', () => {
  it.each(SHAPES)('other than names is not printed, for %s', (_case, write) => {
    const path = write({
      [`SECRET/SECRET ${HOME_ID}.html`]:
        '<title>SECRET</title><body><h1>SECRET</h1><p>SECRET ' +
        '<span id="SECRET" class="SECRET user" title="SECRET" data-id="SECRET" style="SECRET">' +
        '<img src="SECRET.png" alt="SECRET" class="icon user-icon"/>' +
        '<span class="icon text-icon user-icon" title="SECRET">SECRET' +
        '<span class="user-icon-inner">SECRET</span>SECRET</span>Ana</span> SECRET</p></body>',
      'SECRET/SECRET.png': 'SECRET',
    });

    expect(run('people', path)).toEqual(listed(['Ana', 1]));
    expect(run('people', path, '--json')).toEqual(printed(['Ana', 1]));
  });
});

describe('control characters', () => {
  it('are escaped in names', () => {
    const folder = writeFolder({ [HOME]: person('a\u001b[31m\nb&#27;&#x9b;\u007fc') });
    const expected = printed(['a\u001b[31m\nb\u001b\u009b\u007fc', 1]);

    expect(run('people', folder)).toEqual(
      listed(['a\\u001b[31m\\u000ab\\u001b\\u009b\\u007fc', 1]),
    );
    expect(run('people', folder, '--json')).toEqual({
      ...expected,
      stdout: expected.stdout.replace('\u009b', '\\u009b').replace('\u007f', '\\u007f'),
    });
  });
});

describe('errors', () => {
  const USAGE = /^NotNote importer\n/;

  it.each<[string, () => string[], RegExp]>([
    ['no path', () => [], USAGE],
    ['an empty path', () => [''], USAGE],
    ['two paths', () => [writeFolder(EXAMPLE), writeFolder(EXAMPLE)], USAGE],
    ['a path and an unknown option', () => [writeFolder(EXAMPLE), '--jsn'], USAGE],
    [
      'a path that does not exist',
      () => [join(writeFolder({}), 'no\npe')],
      /^Cannot inspect .+\\u000ape: it does not exist\n$/,
    ],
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
      'a page in a folder that cannot be read',
      () => {
        const folder = writeFolder(EXAMPLE);
        chmodSync(join(folder, 'Tasks', CALL), 0);
        return [folder];
      },
      /^Cannot read Tasks\/Call .+\.html: EACCES\n$/,
    ],
    [
      'a page in a ZIP with a wrong CRC-32',
      () => [writeZip([...entriesOf({ [HOME]: '' }), { name: CALL, content: 'x', checksum: 1 }])],
      /incomplete or damaged \(Call .+\.html\), download it again\n$/,
    ],
  ])('are the same as those of pages for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('people', ...args);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(result).toEqual(run('pages', ...args));
    expect(run('people', ...args, '--json')).toEqual(run('pages', ...args, '--json'));
    expect(run('people', '--json', ...args)).toEqual(result);
  });
});

describe('a large page', () => {
  const names = Array.from(
    { length: 20_000 },
    (_, index) => `Ana ${String(index).padStart(5, '0')}`,
  );

  it.each<[string, string, Listed[]]>([
    [
      'an open person and 200,000 tags with text',
      `<span class="user">Ana${'<b>a'.repeat(200_000)}`,
      [],
    ],
    ['200,000 people that never close', '<span class="user">'.repeat(200_000), []],
    ['20,000 different people', names.map(person).join(''), names.map((name): Listed => [name, 1])],
  ])(
    'with %s stays within the CPU time limit',
    (_case, html, people) => {
      const folder = writeFolder({ [HOME]: html });
      const { result, cpuMs } = measureCpu(() => run('people', folder));

      expect(cpuMs).toBeLessThan(CPU_LIMIT_MS);
      expect(result).toEqual(listed(...people));
    },
    60_000,
  );
});

describe('usage', () => {
  it('lists both forms after embeds and says that people works', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import embeds <export.zip>\n  notnote-import people <folder>\n  notnote-import people <export.zip>\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors or equations to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors and equations work so far. ',
    );
  });
});
