import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const CALL_ID = '22223333444455556666777788889999';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const HOME = `Home ${HOME_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const PART = 'Export-1-Part-1.zip';
const HOME_SHA = 'fd280d2482028b3ab39d3786f43699f69a79d9ff624596350b2cafe321eb2c6f';
const CALL_SHA = 'cf82375ba40d6b99bbc285fcbecc1d9a297d2c174dcbeb7ea7a4e9f9f2a82905';
const TASKS_SHA = 'cc844ccc906b509abafa2ee6755cafa808cd63e4b81feb447736cb74aef0d4f7';
const CHANGED_SHA = '981e155ebb6ec959af0f7dfcc752fd7f29e55a21c304071bc4f5bb829ce899a8';
const RENAMED_SHA = '565f94a67be08e5fd4bc634f7e163ad0b48bb5acf74a255fe370c897c6fe095b';
const EMPTY_SHA = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const UNTYPED_SHA = 'a97390e0f9899f43ef98ad74c64787899959ec064379d0ae8c296d3c4e2f0971';

interface Entry {
  readonly title: string;
  readonly id: string;
  readonly sha256: string;
}

interface Report {
  readonly pages: readonly Entry[];
  readonly databases: readonly Entry[];
}

const EXAMPLE: Files = {
  [HOME]: '<title>Home</title><p>Welcome</p>',
  [TASKS]: 'Name,Status\nCall,Open\n',
  [`Tasks ${TASKS_ID}/${CALL}`]:
    '<title>Call</title><table class="properties"><tbody><tr class="property-row property-row-select"><th>Status</th><td>Open</td></tr></tbody></table>',
};

const EXAMPLE_TEXT =
  `Page: Home -> https://app.notion.com/p/${HOME_ID} (sha256: ${HOME_SHA})\n` +
  `Page: Call -> https://app.notion.com/p/${CALL_ID} (sha256: ${CALL_SHA})\n` +
  `Database: Tasks -> https://app.notion.com/p/${TASKS_ID} (sha256: ${TASKS_SHA})\n` +
  '\n' +
  'Pages:        2\n' +
  'Databases:    1\n';

const EXAMPLE_JSON = {
  pages: [
    { title: 'Home', id: HOME_ID, sha256: HOME_SHA },
    { title: 'Call', id: CALL_ID, sha256: CALL_SHA },
  ],
  databases: [{ title: 'Tasks', id: TASKS_ID, sha256: TASKS_SHA }],
};

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-manifest-'));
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

function manifestJson(files: Files, ...flags: string[]): Report {
  const result = run('manifest', writeFolder(files), ...flags, '--json');
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout) as Report;
}

function printed(value: object) {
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

describe('the report', () => {
  it.each(SHAPES)('prints the example as text and JSON for %s', (_case, write) => {
    const path = write(EXAMPLE);

    expect(run('manifest', path)).toEqual({ exitCode: 0, stdout: EXAMPLE_TEXT, stderr: '' });
    expect(run('manifest', path, '--json')).toEqual(printed(EXAMPLE_JSON));
  });

  it('accepts --json before, after and twice', () => {
    const path = writeFolder(EXAMPLE);
    const expected = printed(EXAMPLE_JSON);

    expect(run('manifest', '--json', path)).toEqual(expected);
    expect(run('manifest', '--json', path, '--json')).toEqual(expected);
    expect(run('manifest', path, '--json', '--json')).toEqual(expected);
  });

  it('prints both totals for a page-only export', () => {
    const files = { [HOME]: '<title>Home</title><p>Welcome</p>' };
    const path = writeFolder(files);

    expect(run('manifest', path)).toEqual({
      exitCode: 0,
      stdout:
        `Page: Home -> https://app.notion.com/p/${HOME_ID} (sha256: ${HOME_SHA})\n` +
        '\n' +
        'Pages:        1\n' +
        'Databases:    0\n',
      stderr: '',
    });
    expect(run('manifest', path, '--json')).toEqual(
      printed({ pages: EXAMPLE_JSON.pages.slice(0, 1), databases: [] }),
    );
  });

  it('prints both totals for a database-only export', () => {
    const files = { [TASKS]: '', [`Tasks ${TASKS_ID}.html`]: '' };
    const path = writeFolder(files);

    expect(run('manifest', path)).toEqual({
      exitCode: 0,
      stdout:
        `Database: Tasks -> https://app.notion.com/p/${TASKS_ID} (sha256: ${EMPTY_SHA})\n` +
        '\n' +
        'Pages:        0\n' +
        'Databases:    1\n',
      stderr: '',
    });
    expect(run('manifest', path, '--json')).toEqual(
      printed({
        pages: [],
        databases: [{ title: 'Tasks', id: TASKS_ID, sha256: EMPTY_SHA }],
      }),
    );
  });
});

describe('control characters', () => {
  const TITLE = 'a\u001b[31m\nb\u007f\u0085';
  const DATABASE_TITLE = 'Tasks\u0007';

  function folder(): string {
    return writeFolder({
      [HOME]: `<title>${TITLE}</title><p>Welcome</p>`,
      [`${DATABASE_TITLE} ${TASKS_ID}.csv`]: '',
    });
  }

  it('are escaped in text and round-trip through JSON', () => {
    const escapedTitle = 'a\\u001b[31m\\u000ab\\u007f\\u0085';
    const result = run('manifest', folder());
    const lines = result.stdout.split('\n');

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(lines[0]).toContain(
      `Page: ${escapedTitle} -> https://app.notion.com/p/${HOME_ID} (sha256: `,
    );
    expect(lines[0]).toMatch(/[0-9a-f]{64}\)$/);
    expect(lines[1]).toBe(
      `Database: Tasks\\u0007 -> https://app.notion.com/p/${TASKS_ID} (sha256: ${EMPTY_SHA})`,
    );
    expect(lines.slice(2)).toEqual(['', 'Pages:        1', 'Databases:    1', '']);
    expect(result.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);

    const json = run('manifest', folder(), '--json');
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe('');
    expect(JSON.parse(json.stdout)).toEqual({
      pages: [{ title: TITLE, id: HOME_ID, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      databases: [{ title: DATABASE_TITLE, id: TASKS_ID, sha256: EMPTY_SHA }],
    });
    expect(json.stdout).toContain('"title": "a\\u001b[31m\\nb\\u007f\\u0085"');
    expect(json.stdout).toContain('"title": "Tasks\\u0007"');
    expect(json.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
  });
});

describe('the list', () => {
  it('prints pages then databases, each sorted by id and not by title', () => {
    const LOW_ID = '0'.repeat(32);
    const HIGH_ID = 'f'.repeat(32);
    const DB_LOW_ID = '1'.repeat(32);
    const DB_HIGH_ID = 'e'.repeat(32);
    const files: Files = {
      [`Alpha ${HIGH_ID}.html`]: '<title>Alpha</title>',
      [`Zeta ${LOW_ID}.html`]: '<title>Zeta</title>',
      [`Alpha ${DB_HIGH_ID}.csv`]: '',
      [`Zeta ${DB_LOW_ID}.csv`]: '',
    };
    const result = run('manifest', writeFolder(files));
    const lines = result.stdout.split('\n');

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(lines[0]).toContain(`Page: Zeta -> https://app.notion.com/p/${LOW_ID} (sha256: `);
    expect(lines[1]).toContain(`Page: Alpha -> https://app.notion.com/p/${HIGH_ID} (sha256: `);
    expect(lines[2]).toBe(
      `Database: Zeta -> https://app.notion.com/p/${DB_LOW_ID} (sha256: ${EMPTY_SHA})`,
    );
    expect(lines[3]).toBe(
      `Database: Alpha -> https://app.notion.com/p/${DB_HIGH_ID} (sha256: ${EMPTY_SHA})`,
    );
    expect(lines.slice(4)).toEqual(['', 'Pages:        2', 'Databases:    2', '']);

    const report = manifestJson(files);
    expect(report.pages.map(({ title }) => title)).toEqual(['Zeta', 'Alpha']);
    expect(report.databases.map(({ title }) => title)).toEqual(['Zeta', 'Alpha']);
  });
});

describe('a page in two folders', () => {
  const ONE = '<title>Home</title><p>One</p>';
  const TWO = '<title>Home</title><p>Two</p>';

  it('collapses identical copies to one page with the same hash', () => {
    const single = run('manifest', writeFolder({ [HOME]: ONE }));
    const twice = run('manifest', writeFolder({ [`a/${HOME}`]: ONE, [`b/${HOME}`]: ONE }));

    expect(twice).toEqual(single);
    expect(manifestJson({ [`a/${HOME}`]: ONE, [`b/${HOME}`]: ONE }).pages).toHaveLength(1);
  });

  it('adds different copies as fingerprints in a sorted set', () => {
    const one = manifestJson({ [HOME]: ONE }).pages[0]?.sha256 ?? '';
    const two = manifestJson({ [HOME]: TWO }).pages[0]?.sha256 ?? '';
    const both = manifestJson({ [`a/${HOME}`]: ONE, [`b/${HOME}`]: TWO }).pages[0]?.sha256 ?? '';
    const swapped = manifestJson({ [`a/${HOME}`]: TWO, [`b/${HOME}`]: ONE }).pages[0]?.sha256 ?? '';

    expect(both).toBe(swapped);
    expect(both).not.toBe(one);
    expect(both).not.toBe(two);
    expect([one, two, both].every((sha) => /^[0-9a-f]{64}$/.test(sha))).toBe(true);
  });

  it('uses the first title in path order', () => {
    const report = manifestJson({
      [`a/${HOME}`]: '<title>Home</title><p>One</p>',
      [`b/${HOME}`]: '<title>Other</title><p>Two</p>',
    });
    const swapped = manifestJson({
      [`a/${HOME}`]: '<title>Other</title><p>Two</p>',
      [`b/${HOME}`]: '<title>Home</title><p>One</p>',
    });

    expect(report.pages).toHaveLength(1);
    expect(report.pages[0]?.title).toBe('Home');
    expect(swapped.pages[0]?.title).toBe('Other');
  });
});

describe('a page hash', () => {
  it('is pinned for the example and changes with content or title', () => {
    expect(manifestJson({ [HOME]: '<title>Home</title><p>Welcome</p>' }).pages).toEqual([
      { title: 'Home', id: HOME_ID, sha256: HOME_SHA },
    ]);
    expect(manifestJson({ [HOME]: '<title>Home</title><p>Changed</p>' }).pages).toEqual([
      { title: 'Home', id: HOME_ID, sha256: CHANGED_SHA },
    ]);
    expect(manifestJson({ [HOME]: '<title>Renamed</title><p>Welcome</p>' }).pages).toEqual([
      { title: 'Renamed', id: HOME_ID, sha256: RENAMED_SHA },
    ]);
  });

  it('does not change when the page moves to another folder', () => {
    expect(
      manifestJson({ [`some/folder/${HOME}`]: '<title>Home</title><p>Welcome</p>' }).pages,
    ).toEqual([{ title: 'Home', id: HOME_ID, sha256: HOME_SHA }]);
  });
});

describe('a database schema hash', () => {
  it('is pinned for the example, untyped and empty properties', () => {
    expect(manifestJson(EXAMPLE).databases).toEqual([
      { title: 'Tasks', id: TASKS_ID, sha256: TASKS_SHA },
    ]);
    expect(manifestJson({ [HOME]: '', [TASKS]: 'Name,Status\nCall,Open\n' }).databases).toEqual([
      { title: 'Tasks', id: TASKS_ID, sha256: UNTYPED_SHA },
    ]);
    expect(manifestJson({ [HOME]: '', [TASKS]: '' }).databases).toEqual([
      { title: 'Tasks', id: TASKS_ID, sha256: EMPTY_SHA },
    ]);
  });

  it('changes with a property name or order, and not with a database title or id', () => {
    const untyped = (csv: string, name = 'Tasks', id = TASKS_ID) =>
      manifestJson({ [HOME]: '', [`${name} ${id}.csv`]: csv }).databases[0]?.sha256;

    expect(untyped('Name,Status\n')).toBe(UNTYPED_SHA);
    expect(untyped('Title,Status\n')).not.toBe(UNTYPED_SHA);
    expect(untyped('Status,Name\n')).not.toBe(UNTYPED_SHA);
    expect(untyped('Status,Name\n')).not.toBe(untyped('Title,Status\n'));
    expect(untyped('Name,Status\n', 'Other')).toBe(UNTYPED_SHA);
    expect(untyped('Name,Status\n', 'Tasks', '99998888777766665555444433332222')).toBe(UNTYPED_SHA);
  });

  it('changes with a property type, and not with a database row value', () => {
    const row = (type: string, value = 'Open'): Files => ({
      [HOME]: '',
      [TASKS]: `Name,Status\nCall,${value}\n`,
      [`Tasks ${TASKS_ID}/${CALL}`]: `<title>Call</title><table class="properties"><tbody><tr class="property-row property-row-${type}"><th>Status</th><td>${value}</td></tr></tbody></table>`,
    });

    expect(manifestJson(row('select')).databases[0]?.sha256).toBe(TASKS_SHA);
    expect(manifestJson(row('text')).databases[0]?.sha256).not.toBe(TASKS_SHA);
    expect(manifestJson(row('select', 'Closed')).databases[0]?.sha256).toBe(TASKS_SHA);
  });
});

describe('errors', () => {
  it.each<[string, () => string[]]>([
    ['no path', () => []],
    ['an empty path', () => ['']],
    ['two paths', () => [writeFolder(EXAMPLE), writeFolder(EXAMPLE)]],
    ['a path and an unknown option', () => [writeFolder(EXAMPLE), '--jsn']],
  ])('print the help text for %s', (_case, prepare) => {
    const args = prepare();
    const result = { exitCode: 1, stdout: '', stderr: `${usage()}\n` };

    expect(run('manifest', ...args)).toEqual(result);
    expect(run('manifest', ...args, '--json')).toEqual(result);
    expect(run('manifest', '--json', ...args)).toEqual(result);
  });

  it('treats an unknown option alone like pages', () => {
    expect(run('manifest', '--jsn')).toEqual(run('pages', '--jsn'));
    expect(run('manifest', '--jsn', '--json')).toEqual(run('pages', '--jsn', '--json'));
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
        writeFileSync(path, buildZip(entriesOf(EXAMPLE)).subarray(0, -1));
        return path;
      },
      /incomplete or damaged, download it again\n$/,
    ],
  ];

  it.each(PROBLEMS)(
    'are the same as those of pages and properties for %s',
    (_case, prepare, message) => {
      const bad = prepare();
      const result = run('pages', bad);

      expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
      expect(run('manifest', bad)).toEqual(result);
      expect(run('manifest', bad, '--json')).toEqual(result);
      expect(run('manifest', '--json', bad)).toEqual(result);
      expect(run('properties', bad)).toEqual(result);
    },
  );

  it('matches pages for an unreadable page in a folder and a damaged page in a ZIP', () => {
    const folder = writeFolder({ [HOME]: '<title>Home</title>', [TASKS]: 'Name\n' });
    chmodSync(join(folder, HOME), 0);
    const folderResult = run('pages', folder);

    expect(folderResult).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringMatching(/^Cannot read Home .+\.html: EACCES\n$/),
    });
    expect(run('manifest', folder)).toEqual(folderResult);
    expect(run('manifest', folder, '--json')).toEqual(run('pages', folder, '--json'));

    const zip = writeZip([
      { name: HOME, content: '<title>Home</title>', checksum: 1 },
      { name: TASKS, content: 'Name\n' },
    ]);
    const zipResult = run('pages', zip);

    expect(zipResult).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringMatching(
        /incomplete or damaged \(Home .+\.html\), download it again\n$/,
      ),
    });
    expect(run('manifest', zip)).toEqual(zipResult);
    expect(run('manifest', zip, '--json')).toEqual(run('pages', zip, '--json'));
  });

  it('matches properties for broken database CSVs', () => {
    const unreadable = writeFolder({ [HOME]: '', [TASKS]: 'Name\n' });
    chmodSync(join(unreadable, TASKS), 0);
    expect(run('manifest', unreadable)).toEqual(run('properties', unreadable));
    expect(run('manifest', unreadable, '--json')).toEqual(run('properties', unreadable, '--json'));

    const unclosed = writeFolder({ [HOME]: '', [TASKS]: 'Name,"Due\nA,SECRET\n' });
    expect(run('manifest', unclosed)).toEqual(run('properties', unclosed));
    expect(run('manifest', unclosed, '--json')).toEqual(run('properties', unclosed, '--json'));

    const badZip = writeZip([
      { name: HOME, content: '' },
      { name: TASKS, content: 'Name\n', checksum: 1 },
    ]);
    expect(run('manifest', badZip)).toEqual(run('properties', badZip));
    expect(run('manifest', badZip, '--json')).toEqual(run('properties', badZip, '--json'));
    expect(run('manifest', badZip)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringMatching(
        /incomplete or damaged \(Tasks .+\.csv\), download it again\n$/,
      ),
    });

    const badPart = writeZip([
      {
        name: PART,
        content: buildZip([
          { name: HOME, content: '' },
          { name: TASKS, content: 'Name\n', checksum: 1 },
        ]),
      },
    ]);
    expect(run('manifest', badPart)).toEqual(run('properties', badPart));
  });

  it('ignores unreadable or damaged attachments, sitemaps and database HTML pages', () => {
    const clean: Files = { [HOME]: '<title>Home</title><p>Welcome</p>', [TASKS]: 'Name\n' };
    const cleanFolder = writeFolder(clean);
    const extraFolder = writeFolder({
      ...clean,
      'photo.png': 'secret',
      'index.html': '<title>Index</title>',
      [`Tasks ${TASKS_ID}.html`]: '<title>Tasks</title>',
    });
    chmodSync(join(extraFolder, 'photo.png'), 0);
    chmodSync(join(extraFolder, 'index.html'), 0);
    chmodSync(join(extraFolder, `Tasks ${TASKS_ID}.html`), 0);
    expect(run('manifest', extraFolder)).toEqual(run('manifest', cleanFolder));
    expect(run('manifest', extraFolder, '--json')).toEqual(run('manifest', cleanFolder, '--json'));

    const cleanZip = writeZip(entriesOf(clean));
    const damagedZip = writeZip([
      ...entriesOf(clean),
      { name: 'photo.png', content: 'secret', checksum: 1 },
      { name: 'index.html', content: '<title>Index</title>', checksum: 1 },
      { name: `Tasks ${TASKS_ID}.html`, content: '<title>Tasks</title>', checksum: 1 },
    ]);
    expect(run('manifest', damagedZip)).toEqual(run('manifest', cleanZip));
    expect(run('manifest', damagedZip, '--json')).toEqual(run('manifest', cleanZip, '--json'));
  });
});

describe('usage', () => {
  it('lists both manifest forms after fidelity and names manifest in both sentences', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import fidelity <folder>\n' +
        '  notnote-import fidelity <export.zip>\n' +
        '  notnote-import manifest <folder>\n' +
        '  notnote-import manifest <export.zip>\n' +
        '  notnote-import content <folder>\n' +
        '  notnote-import content <export.zip>\n  notnote-import formatting <folder>\n  notnote-import formatting <export.zip>\n  notnote-import compare-block-types <old> <new>\n  notnote-import compare-equations <old> <new>\n  notnote-import broken-anchors <folder>\n  notnote-import broken-anchors <export.zip>\n  notnote-import code-blocks <folder>\n  notnote-import code-blocks <export.zip>\n  notnote-import compare-code-blocks <old> <new>\n' +
        '  notnote-import plan ',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
  });
});
