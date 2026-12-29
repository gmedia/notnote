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
const MISSING_ID = 'fedcba9876543210fedcba9876543210';
const HOME = `Home ${HOME_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const PROJECTS = `Projects ${PROJECTS_ID}.csv`;
const CALL = `Call ${CALL_ID}.html`;
const MAIL = `Mail ${MAIL_ID}.html`;
const SITE = `Site ${SITE_ID}.html`;
const PART = 'Export-1-Part-1.zip';

const TO_SITE = link(`../Projects/Site%20${SITE_ID}.html`);
const TO_MISSING = link(`https://app.notion.com/p/Old-${MISSING_ID}?pvs=21`);
const TO_CALL = link(`Call%20${CALL_ID}.html`);
const TO_HOME = link(`../Home%20${HOME_ID}.html`);
const TO_DATABASE = link(`../Projects%20${PROJECTS_ID}.html`);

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

const NO_MISSING: Files = {
  ...EXAMPLE,
  [`Tasks/${MAIL}`]: page(row('Project', TO_SITE), row('Blocked by', TO_CALL), row('Owner', '')),
};

const PARITY: Files = {
  [HOME]: '',
  [TASKS]: 'Name,Project,Other\n',
  [PROJECTS]: 'Name\n',
  [`Tasks/${CALL}`]: page(
    row('Project', TO_SITE + TO_HOME + TO_MISSING + TO_MISSING + TO_DATABASE),
    row('Other', TO_MISSING + TO_MISSING),
  ),
  [`Tasks/${MAIL}`]: page(row('Project', TO_SITE + TO_MISSING + link(`Old%20${MISSING_ID}.html`))),
  [`Projects/${SITE}`]: '',
  [`__MACOSX/Old ${MISSING_ID}.html`]: '',
};

const ALPHA_DB = 'aaaa0000'.repeat(4);
const BETA_LOW_DB = 'bbbb0000'.repeat(4);
const BETA_HIGH_DB = 'cccc0000'.repeat(4);
const M_ONE = '1'.repeat(32);
const M_A = 'abcdef00'.repeat(4);
const M_F = 'f'.repeat(32);
const R1 = '10000000000000000000000000000001';
const R2 = '20000000000000000000000000000002';
const R3 = '30000000000000000000000000000003';
const R4 = '40000000000000000000000000000004';

const ORDERED: Files = {
  [`Alpha ${ALPHA_DB}.csv`]: 'Name,Project\n',
  [`Alpha ${ALPHA_DB}/Row ${R1}.html`]: page(
    row('Project', toMissing(M_A.toUpperCase()) + toMissing(M_F)),
  ),
  [`Beta ${BETA_LOW_DB}.csv`]: 'Name,Zeta,Alpha\n',
  [`Beta ${BETA_LOW_DB}/Row ${R2}.html`]: page(
    row('Zeta', toMissing(M_ONE) + toMissing(M_ONE)),
    row('Alpha', toMissing(M_ONE)),
  ),
  [`Beta ${BETA_LOW_DB}/Row ${R3}.html`]: page(
    row('Zeta', toMissing(M_ONE) + toMissing(M_A)),
    row('Alpha', ''),
  ),
  [`Beta ${BETA_HIGH_DB}.csv`]: 'Name,Project\n',
  [`Beta ${BETA_HIGH_DB}/Row ${R4}.html`]: page(row('Project', toMissing(M_F))),
};

type Totals = [databases: number, rowPages: number, relations: number, links: number, not: number];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-missing-relations-'));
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

function missingRelations(files: Files) {
  return run('missing-relations', writeFolder(files));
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

function missingLine(target: string, links = 1, property = 'Project', from = `Tasks ${TASKS_ID}`) {
  return `Missing relation: ${from} -> ${property} -> https://app.notion.com/p/${target} (links: ${links})`;
}

function link(address: string): string {
  return `<a href="${address}">Site</a>`;
}

function toMissing(id: string): string {
  return link(`https://app.notion.com/p/Old-${id}?pvs=21`);
}

function row(property: string, cell: string, type = 'relation'): string {
  return `<tr class="property-row property-row-${type}"><th>${property}</th><td>${cell}</td></tr>`;
}

function page(...rows: string[]): string {
  return `<table class="properties"><tbody>${rows.join('')}</tbody></table><div class="page-body"></div>`;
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
  it.each(SHAPES)('names the missing target, for %s', (_case, write) => {
    expect(run('missing-relations', write(EXAMPLE))).toEqual(
      listed([2, 3, 3, 4, 1], missingLine(MISSING_ID)),
    );
  });

  it.each(SHAPES)('is printed as JSON in every flag position, for %s', (_case, write) => {
    const path = write(EXAMPLE);
    const value = {
      missingRelations: [
        {
          title: 'Tasks',
          id: TASKS_ID,
          property: 'Project',
          targets: [{ id: MISSING_ID, links: 1 }],
        },
      ],
    };

    expect(run('missing-relations', path, '--json')).toEqual(printed(value));
    expect(run('missing-relations', '--json', path)).toEqual(printed(value));
    expect(run('missing-relations', path, '--json', '--json')).toEqual(printed(value));
  });

  it.each(SHAPES)('has only totals when nothing is missing, for %s', (_case, write) => {
    const path = write(NO_MISSING);

    expect(run('missing-relations', path)).toEqual(listed([2, 3, 3, 3, 0]));
    expect(run('missing-relations', path, '--json')).toEqual(printed({ missingRelations: [] }));
  });

  it.each(SHAPES)('has only totals with all files in one folder, for %s', (_case, write) => {
    const files = Object.entries(EXAMPLE).map(([name, content]) => [basename(name), content]);
    const path = write(Object.fromEntries(files));

    expect(run('missing-relations', path)).toEqual(listed([2, 0, 0, 0, 0]));
    expect(run('missing-relations', path, '--json')).toEqual(printed({ missingRelations: [] }));
  });

  it('has zero totals for an export without databases or relations', () => {
    const path = writeFolder({ [HOME]: '' });

    expect(run('missing-relations', path)).toEqual(listed([0, 0, 0, 0, 0]));
    expect(run('missing-relations', path, '--json')).toEqual(printed({ missingRelations: [] }));
  });
});

describe('the missing targets', () => {
  it('are exactly those relations counts as not in the export', () => {
    const folder = writeFolder(PARITY);
    const result = run('missing-relations', folder);

    expect(result).toEqual(
      listed(
        [2, 3, 2, 7, 4],
        missingLine(PROJECTS_ID, 1),
        missingLine(MISSING_ID, 2),
        missingLine(MISSING_ID, 1, 'Other'),
      ),
    );
    expect(run('missing-relations', folder, '--json')).toEqual(
      printed({
        missingRelations: [
          {
            title: 'Tasks',
            id: TASKS_ID,
            property: 'Project',
            targets: [
              { id: PROJECTS_ID, links: 1 },
              { id: MISSING_ID, links: 2 },
            ],
          },
          {
            title: 'Tasks',
            id: TASKS_ID,
            property: 'Other',
            targets: [{ id: MISSING_ID, links: 1 }],
          },
        ],
      }),
    );

    const missing = JSON.parse(run('missing-relations', folder, '--json').stdout) as {
      missingRelations: { targets: { links: number }[] }[];
    };
    const relations = JSON.parse(run('relations', folder, '--json').stdout) as {
      relations: { notInExport: number; unknownDatabase: number }[];
    };
    const fidelity = JSON.parse(run('fidelity', folder, '--json').stdout) as {
      relations: { missing: number };
    };
    const sum = missing.missingRelations
      .flatMap(({ targets }) => targets)
      .reduce((total, { links }) => total + links, 0);

    expect(sum).toBe(
      relations.relations.reduce((total, { notInExport }) => total + notInExport, 0),
    );
    expect(sum).toBe(fidelity.relations.missing);
    expect(relations.relations[0]?.unknownDatabase).toBe(1);
    expect(result.stdout).not.toContain(HOME_ID);
    expect(result.stdout).not.toContain(SITE_ID);
  });

  it('are sorted by database title then ID, property order and target ID', () => {
    const folder = writeFolder(ORDERED);
    const result = run('missing-relations', folder);
    const alpha = `Alpha ${ALPHA_DB}`;
    const betaLow = `Beta ${BETA_LOW_DB}`;
    const betaHigh = `Beta ${BETA_HIGH_DB}`;

    expect(result).toEqual(
      listed(
        [3, 4, 4, 7, 7],
        missingLine(M_A, 1, 'Project', alpha),
        missingLine(M_F, 1, 'Project', alpha),
        missingLine(M_ONE, 2, 'Zeta', betaLow),
        missingLine(M_A, 1, 'Zeta', betaLow),
        missingLine(M_ONE, 1, 'Alpha', betaLow),
        missingLine(M_F, 1, 'Project', betaHigh),
      ),
    );
    expect(run('missing-relations', folder, '--json')).toEqual(
      printed({
        missingRelations: [
          {
            title: 'Alpha',
            id: ALPHA_DB,
            property: 'Project',
            targets: [
              { id: M_A, links: 1 },
              { id: M_F, links: 1 },
            ],
          },
          {
            title: 'Beta',
            id: BETA_LOW_DB,
            property: 'Zeta',
            targets: [
              { id: M_ONE, links: 2 },
              { id: M_A, links: 1 },
            ],
          },
          {
            title: 'Beta',
            id: BETA_LOW_DB,
            property: 'Alpha',
            targets: [{ id: M_ONE, links: 1 }],
          },
          {
            title: 'Beta',
            id: BETA_HIGH_DB,
            property: 'Project',
            targets: [{ id: M_F, links: 1 }],
          },
        ],
      }),
    );
  });

  it('has no target that a page holds only under __MACOSX', () => {
    const files = {
      ...withCall(page(row('Project', TO_MISSING))),
      [`__MACOSX/Old ${MISSING_ID}.html`]: '',
    };

    expect(missingRelations(files)).toEqual(listed([2, 2, 1, 1, 1], missingLine(MISSING_ID)));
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
        row(
          'Project',
          `SECRET<a href="SECRET%20${SITE_ID}.html">SECRET</a>, ` +
            `<a href="https://www.notion.so/SECRET-${MISSING_ID}?SECRET">SECRET</a>`,
        ) +
        row('Note', 'SECRET', 'SECRET') +
        row('SECRET', 'SECRET') +
        '</table><div class="page-body">SECRET</div>',
      [`Tasks/SECRET-${MAIL_ID}.pdf`]: 'SECRET',
      [`SECRET/Notes ${OTHER_ID}.html`]: 'SECRET',
    });
    const text = run('missing-relations', path);
    const json = run('missing-relations', path, '--json');

    expect(text).toEqual(listed([2, 2, 1, 2, 1], missingLine(MISSING_ID)));
    expect(json).toMatchObject({ exitCode: 0, stderr: '' });
    expect(text.stdout).not.toContain('SECRET');
    expect(json.stdout).not.toContain('SECRET');
  });

  it('has escapes for control characters, as in properties', () => {
    const folder = writeFolder({
      [HOME]: '',
      [`Ta\u001bsks ${TASKS_ID}.csv`]: 'Name,"Pro\n\u009bject"\n',
      [`Ta\u001bsks/${CALL}`]: page(row('Pro\n\u009bject', TO_MISSING)),
    });
    const from = `Ta\\u001bsks ${TASKS_ID}`;
    const json = run('missing-relations', folder, '--json').stdout;

    expect(run('missing-relations', folder)).toEqual(
      listed([1, 1, 1, 1, 1], missingLine(MISSING_ID, 1, 'Pro\\u000a\\u009bject', from)),
    );
    expect(json.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(JSON.parse(json)).toMatchObject({
      missingRelations: [
        {
          title: 'Ta\u001bsks',
          property: 'Pro\n\u009bject',
          targets: [{ id: MISSING_ID, links: 1 }],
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
  ])('are those of relations for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('missing-relations', ...args);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(result).toEqual(run('relations', ...args));
    expect(result).toEqual(run('properties', ...args));
    expect(run('missing-relations', ...args, '--json')).toEqual(result);
    expect(run('missing-relations', '--json', ...args)).toEqual(result);
    expect(run('missing-relations', '--json', ...args, '--json')).toEqual(result);
  });
});

describe('a hostile row page', () => {
  const start = '<table class="properties"><tr class="property-row-relation"><th>Project</th><td>';

  it('with 100,000 links to one missing page stays within the CPU time limit', () => {
    const folder = writeFolder({ [HOME]: '', ...withCall(start + TO_MISSING.repeat(100_000)) });
    const { result: actual, cpuMs } = measureCpu(() => run('missing-relations', folder));

    expect(cpuMs).toBeLessThan(CPU_LIMIT_MS);
    expect(actual).toEqual(listed([2, 2, 1, 1, 1], missingLine(MISSING_ID, 1)));
  }, 60_000);
});

describe('usage', () => {
  it('lists missing-relations after relations, and names it in both sentences', () => {
    expect(usage()).toContain(
      '\n  notnote-import relations <export.zip>\n' +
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
