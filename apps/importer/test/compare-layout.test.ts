import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const CALL_ID = '0000111122223333444455556666777f';
const OLD_ID = '11112222333344445555666677778888';
const SAME_ID = '22223333444455556666777788889999';
const NEW_ID = '33334444555566667777888899990000';
const HOME = `Home ${HOME_ID}.html`;
const PART = 'Export-1-Part-1.zip';

const OLD_EXAMPLE: Files = {
  [HOME]: '<title>Home</title>',
  [`Tasks ${TASKS_ID}.csv`]: 'Name,Status,Owner,Note\nCall,Open,Ann,-\n',
  [`Tasks ${TASKS_ID}/Call ${CALL_ID}.html`]:
    '<title>Call</title><table class="properties"><tbody>' +
    '<tr class="property-row property-row-select"><th>Status</th><td>Open</td></tr>' +
    '<tr class="property-row property-row-person"><th>Owner</th><td>Ann</td></tr>' +
    '<tr class="property-row property-row-text"><th>Note</th><td>Hi</td></tr>' +
    '</tbody></table>',
  [`Old db ${OLD_ID}.csv`]: 'A,B\nx,y\n',
  [`Same ${SAME_ID}.csv`]: 'X\n1\n',
};

const NEW_EXAMPLE: Files = {
  [HOME]: '<title>Home</title>',
  [`Tasks 2 ${TASKS_ID}.csv`]: 'Name,Owner,Status,Priority\nCall,Ann,Open,1\n',
  [`Tasks 2 ${TASKS_ID}/Call ${CALL_ID}.html`]:
    '<title>Call</title><table class="properties"><tbody>' +
    '<tr class="property-row property-row-person"><th>Owner</th><td>Ann</td></tr>' +
    '<tr class="property-row property-row-multi_select"><th>Status</th><td>Open</td></tr>' +
    '<tr class="property-row property-row-number"><th>Priority</th><td>1</td></tr>' +
    '</tbody></table>',
  [`New db ${NEW_ID}.csv`]: 'C,D\nz,w\n',
  [`Same ${SAME_ID}.csv`]: 'X\n2\n',
};

const EXAMPLE_TEXT =
  'Added: New db -> https://app.notion.com/p/33334444555566667777888899990000\n' +
  'Removed: Old db -> https://app.notion.com/p/11112222333344445555666677778888\n' +
  'Changed: Tasks 2 -> https://app.notion.com/p/aaaabbbbccccddddeeeeffff00001111 (was: Tasks)\n' +
  'Property added: Tasks 2 aaaabbbbccccddddeeeeffff00001111 -> Priority (inferred type: number)\n' +
  'Property removed: Tasks 2 aaaabbbbccccddddeeeeffff00001111 -> Note (was inferred type: text)\n' +
  'Property changed: Tasks 2 aaaabbbbccccddddeeeeffff00001111 -> Status (was inferred type: select, now: multi_select)\n' +
  'Properties reordered: Tasks 2 aaaabbbbccccddddeeeeffff00001111\n' +
  '\n' +
  'Added:        1\n' +
  'Removed:      1\n' +
  'Changed:      1\n' +
  'Unchanged:    1\n';

const EXAMPLE_JSON = {
  databases: [
    {
      change: 'added',
      title: 'New db',
      previousTitle: null,
      id: NEW_ID,
      properties: [],
      reordered: false,
    },
    {
      change: 'removed',
      title: 'Old db',
      previousTitle: null,
      id: OLD_ID,
      properties: [],
      reordered: false,
    },
    {
      change: 'changed',
      title: 'Tasks 2',
      previousTitle: 'Tasks',
      id: TASKS_ID,
      properties: [
        {
          change: 'added',
          name: 'Priority',
          inferredType: 'number',
          previousInferredType: null,
        },
        {
          change: 'removed',
          name: 'Note',
          inferredType: null,
          previousInferredType: 'text',
        },
        {
          change: 'changed',
          name: 'Status',
          inferredType: 'multi_select',
          previousInferredType: 'select',
        },
      ],
      reordered: true,
    },
  ],
  unchanged: 1,
};

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-layout-'));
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

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  [
    'a ZIP with a part',
    (files) => writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
];

function run(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

function totals(added: number, removed: number, changed: number, unchanged: number): string {
  return [
    `${'Added:'.padEnd(14)}${added}`,
    `${'Removed:'.padEnd(14)}${removed}`,
    `${'Changed:'.padEnd(14)}${changed}`,
    `${'Unchanged:'.padEnd(14)}${unchanged}`,
  ].join('\n');
}

function textResult(lines: readonly string[], counts: readonly [number, number, number, number]) {
  const report =
    lines.length > 0 ? `${lines.join('\n')}\n\n${totals(...counts)}` : totals(...counts);
  return { exitCode: 0, stdout: `${report}\n`, stderr: '' };
}

function jsonResult(databases: readonly object[], unchanged: number) {
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ databases, unchanged }, null, 2)}\n`,
    stderr: '',
  };
}

function compareFolders(oldFiles: Files, newFiles: Files, ...flags: string[]) {
  return run('compare-layout', writeFolder(oldFiles), writeFolder(newFiles), ...flags);
}

function row(className: string, heading: string, value = ''): string {
  return `<tr class="${className}"><th>${heading}</th><td>${value}</td></tr>`;
}

function propertyPage(...entries: [type: string, name: string][]): string {
  const rows = entries.map(([type, name]) => row(`property-row property-row-${type}`, name));
  return `<table class="properties"><tbody>${rows.join('')}</tbody></table><div class="page-body"></div>`;
}

describe('the example', () => {
  for (const [oldCase, writeOld] of SHAPES) {
    for (const [newCase, writeNew] of SHAPES) {
      it(`is printed as text and as JSON for ${oldCase} and ${newCase}`, () => {
        const oldPath = writeOld(OLD_EXAMPLE);
        const newPath = writeNew(NEW_EXAMPLE);
        const json = {
          exitCode: 0,
          stdout: `${JSON.stringify(EXAMPLE_JSON, null, 2)}\n`,
          stderr: '',
        };

        expect(run('compare-layout', oldPath, newPath)).toEqual({
          exitCode: 0,
          stdout: EXAMPLE_TEXT,
          stderr: '',
        });
        expect(run('compare-layout', oldPath, newPath, '--json')).toEqual(json);
        expect(run('compare-layout', '--json', oldPath, newPath, '--json')).toEqual(json);
        expect(run('compare-layout', oldPath, '--json', newPath)).toEqual(json);
      });
    }
  }
});

describe('matching and changes', () => {
  it('matches databases by id in any case and ignores CSV row values and counts', () => {
    const oldFiles = {
      [HOME]: '',
      [`Tasks ${TASKS_ID.toUpperCase()}.csv`]: 'Name\nA\n',
      [`Same ${SAME_ID}.csv`]: 'X\n1\n',
    };
    const newFiles = {
      [HOME]: '',
      [`Tasks ${TASKS_ID}.csv`]: 'Name\nB\nC\nD\n',
      [`Same ${SAME_ID}.csv`]: 'X\n2\n',
    };

    expect(compareFolders(oldFiles, newFiles)).toEqual(textResult([], [0, 0, 0, 2]));
    expect(compareFolders(oldFiles, newFiles, '--json')).toEqual(jsonResult([], 2));
  });

  it('reports the same title with another id as removed and added', () => {
    const oldId = 'aaaa'.repeat(8);
    const newId = 'bbbb'.repeat(8);
    const oldFiles = { [HOME]: '', [`Tasks ${oldId}.csv`]: 'Name\n' };
    const newFiles = { [HOME]: '', [`Tasks ${newId}.csv`]: 'Name\n' };

    expect(compareFolders(oldFiles, newFiles)).toEqual(
      textResult(
        [
          `Added: Tasks -> https://app.notion.com/p/${newId}`,
          `Removed: Tasks -> https://app.notion.com/p/${oldId}`,
        ],
        [1, 1, 0, 0],
      ),
    );
    expect(compareFolders(oldFiles, newFiles, '--json')).toEqual(
      jsonResult(
        [
          {
            change: 'added',
            title: 'Tasks',
            previousTitle: null,
            id: newId,
            properties: [],
            reordered: false,
          },
          {
            change: 'removed',
            title: 'Tasks',
            previousTitle: null,
            id: oldId,
            properties: [],
            reordered: false,
          },
        ],
        0,
      ),
    );
  });

  it('reports a title-only change with the old title and no property lines', () => {
    const oldFiles = { [HOME]: '', [`Old ${TASKS_ID}.csv`]: 'A,B\n' };
    const newFiles = { [HOME]: '', [`New ${TASKS_ID}.csv`]: 'A,B\n' };

    expect(compareFolders(oldFiles, newFiles)).toEqual(
      textResult([`Changed: New -> https://app.notion.com/p/${TASKS_ID} (was: Old)`], [0, 0, 1, 0]),
    );
    expect(compareFolders(oldFiles, newFiles, '--json')).toEqual(
      jsonResult(
        [
          {
            change: 'changed',
            title: 'New',
            previousTitle: 'Old',
            id: TASKS_ID,
            properties: [],
            reordered: false,
          },
        ],
        0,
      ),
    );
  });

  it('reports a property rename as removed plus added, with known types', () => {
    const oldFiles = {
      [HOME]: '',
      [`Tasks ${TASKS_ID}.csv`]: 'Name,Old\n',
      [`Tasks ${TASKS_ID}/Call ${CALL_ID}.html`]: propertyPage(['text', 'Old']),
    };
    const newFiles = {
      [HOME]: '',
      [`Tasks ${TASKS_ID}.csv`]: 'Name,New\n',
      [`Tasks ${TASKS_ID}/Call ${CALL_ID}.html`]: propertyPage(['number', 'New']),
    };
    const prefix = `Tasks ${TASKS_ID}`;

    expect(compareFolders(oldFiles, newFiles)).toEqual(
      textResult(
        [
          `Changed: Tasks -> https://app.notion.com/p/${TASKS_ID}`,
          `Property added: ${prefix} -> New (inferred type: number)`,
          `Property removed: ${prefix} -> Old (was inferred type: text)`,
        ],
        [0, 0, 1, 0],
      ),
    );
    expect(compareFolders(oldFiles, newFiles, '--json')).toEqual(
      jsonResult(
        [
          {
            change: 'changed',
            title: 'Tasks',
            previousTitle: null,
            id: TASKS_ID,
            properties: [
              {
                change: 'added',
                name: 'New',
                inferredType: 'number',
                previousInferredType: null,
              },
              {
                change: 'removed',
                name: 'Old',
                inferredType: null,
                previousInferredType: 'text',
              },
            ],
            reordered: false,
          },
        ],
        0,
      ),
    );
  });

  it('omits the type annotation for an added or removed property without a type', () => {
    const oldFiles = { [HOME]: '', [`Tasks ${TASKS_ID}.csv`]: 'Name,Old\n' };
    const newFiles = { [HOME]: '', [`Tasks ${TASKS_ID}.csv`]: 'Name,New\n' };
    const prefix = `Tasks ${TASKS_ID}`;

    expect(compareFolders(oldFiles, newFiles)).toEqual(
      textResult(
        [
          `Changed: Tasks -> https://app.notion.com/p/${TASKS_ID}`,
          `Property added: ${prefix} -> New`,
          `Property removed: ${prefix} -> Old`,
        ],
        [0, 0, 1, 0],
      ),
    );
  });
});

describe('inferred types', () => {
  it('changes when a row page is added, edited or removed', () => {
    const csv = `Tasks ${TASKS_ID}.csv`;
    const rowPage = `Tasks ${TASKS_ID}/Call ${CALL_ID}.html`;
    const withText = {
      [HOME]: '',
      [csv]: 'Name,Status\n',
      [rowPage]: propertyPage(['text', 'Status']),
    };
    const withNumber = {
      [HOME]: '',
      [csv]: 'Name,Status\n',
      [rowPage]: propertyPage(['number', 'Status']),
    };
    const withoutRowPage = { [HOME]: '', [csv]: 'Name,Status\n' };
    const prefix = `Tasks ${TASKS_ID}`;

    expect(compareFolders(withText, withNumber)).toEqual(
      textResult(
        [
          `Changed: Tasks -> https://app.notion.com/p/${TASKS_ID}`,
          `Property changed: ${prefix} -> Status (was inferred type: text, now: number)`,
        ],
        [0, 0, 1, 0],
      ),
    );
    expect(compareFolders(withText, withoutRowPage)).toEqual(
      textResult(
        [
          `Changed: Tasks -> https://app.notion.com/p/${TASKS_ID}`,
          `Property changed: ${prefix} -> Status (was inferred type: text, now: no type)`,
        ],
        [0, 0, 1, 0],
      ),
    );
    expect(compareFolders(withoutRowPage, withNumber)).toEqual(
      textResult(
        [
          `Changed: Tasks -> https://app.notion.com/p/${TASKS_ID}`,
          `Property changed: ${prefix} -> Status (was inferred type: no type, now: number)`,
        ],
        [0, 0, 1, 0],
      ),
    );
  });

  it('is null when row pages disagree, and ignores property rows outside the header', () => {
    const oldFiles = {
      [HOME]: '',
      [`Tasks ${TASKS_ID}.csv`]: 'Name,Status\n',
      [`Tasks ${TASKS_ID}/One ${CALL_ID}.html`]: propertyPage(['text', 'Status']),
    };
    const newFiles = {
      [HOME]: '',
      [`Tasks ${TASKS_ID}.csv`]: 'Name,Status\n',
      [`Tasks ${TASKS_ID}/One ${CALL_ID}.html`]: propertyPage(['text', 'Status']),
      [`Tasks ${TASKS_ID}/Two ${CALL_ID}.html`]: propertyPage(
        ['number', 'Status'],
        ['formula', 'Outside'],
      ),
    };

    expect(compareFolders(oldFiles, newFiles)).toEqual(
      textResult(
        [
          `Changed: Tasks -> https://app.notion.com/p/${TASKS_ID}`,
          `Property changed: Tasks ${TASKS_ID} -> Status (was inferred type: text, now: no type)`,
        ],
        [0, 0, 1, 0],
      ),
    );
    expect(compareFolders(oldFiles, newFiles, '--json')).toEqual(
      jsonResult(
        [
          {
            change: 'changed',
            title: 'Tasks',
            previousTitle: null,
            id: TASKS_ID,
            properties: [
              {
                change: 'changed',
                name: 'Status',
                inferredType: null,
                previousInferredType: 'text',
              },
            ],
            reordered: false,
          },
        ],
        0,
      ),
    );
  });

  it('does not change for row-page body content or property values', () => {
    const oldFiles = {
      [HOME]: '',
      [`Tasks ${TASKS_ID}.csv`]: 'Name,Status\nA,Open\n',
      [`Tasks ${TASKS_ID}/Call ${CALL_ID}.html`]:
        '<title>Call</title><table class="properties"><tbody>' +
        '<tr class="property-row property-row-select"><th>Status</th><td>Open</td></tr>' +
        '</tbody></table><div class="page-body"><p>old body</p></div>',
    };
    const newFiles = {
      [HOME]: '',
      [`Tasks ${TASKS_ID}.csv`]: 'Name,Status\nB,Closed\nC,Other\n',
      [`Tasks ${TASKS_ID}/Call ${CALL_ID}.html`]:
        '<title>Call</title><table class="properties"><tbody>' +
        '<tr class="property-row property-row-select"><th>Status</th><td>Closed</td></tr>' +
        '</tbody></table><div class="page-body"><p>new body</p></div>',
    };

    expect(compareFolders(oldFiles, newFiles)).toEqual(textResult([], [0, 0, 0, 1]));
    expect(compareFolders(oldFiles, newFiles, '--json')).toEqual(jsonResult([], 1));
  });
});

describe('reordering', () => {
  it('is true when the common property names change their relative order', () => {
    const oldFiles = { [HOME]: '', [`Tasks ${TASKS_ID}.csv`]: 'A,B\n' };
    const newFiles = { [HOME]: '', [`Tasks ${TASKS_ID}.csv`]: 'B,A\n' };

    expect(compareFolders(oldFiles, newFiles)).toEqual(
      textResult(
        [
          `Changed: Tasks -> https://app.notion.com/p/${TASKS_ID}`,
          `Properties reordered: Tasks ${TASKS_ID}`,
        ],
        [0, 0, 1, 0],
      ),
    );
    expect(compareFolders(oldFiles, newFiles, '--json')).toEqual(
      jsonResult(
        [
          {
            change: 'changed',
            title: 'Tasks',
            previousTitle: null,
            id: TASKS_ID,
            properties: [],
            reordered: true,
          },
        ],
        0,
      ),
    );
  });

  it.each<[string, string, string]>([
    ['adding a property at the end', 'A,B', 'A,B,C'],
    ['adding a property at the start', 'A,B', 'C,A,B'],
    ['removing a property', 'A,B,C', 'A,C'],
  ])('is false for %s', (_case, oldHeader, newHeader) => {
    expect(
      compareFolders(
        { [HOME]: '', [`Tasks ${TASKS_ID}.csv`]: `${oldHeader}\n` },
        { [HOME]: '', [`Tasks ${TASKS_ID}.csv`]: `${newHeader}\n` },
      ),
    ).toMatchObject({ exitCode: 0, stderr: '' });
  });

  it.each<[string, string, string]>([
    ['adding a property at the end', 'A,B', 'A,B,C'],
    ['adding a property at the start', 'A,B', 'C,A,B'],
    ['removing a property', 'A,B,C', 'A,C'],
  ])('keeps reordered false in JSON for %s', (_case, oldHeader, newHeader) => {
    const result = compareFolders(
      { [HOME]: '', [`Tasks ${TASKS_ID}.csv`]: `${oldHeader}\n` },
      { [HOME]: '', [`Tasks ${TASKS_ID}.csv`]: `${newHeader}\n` },
      '--json',
    );

    expect(JSON.parse(result.stdout)).toMatchObject({
      databases: [{ change: 'changed', reordered: false }],
    });
  });
});

describe('order', () => {
  it('sorts databases by id in each group and properties by their rules', () => {
    const AAAA = 'aaaa'.repeat(8);
    const BBBB = 'bbbb'.repeat(8);
    const CCCC = 'cccc'.repeat(8);
    const DDDD = 'dddd'.repeat(8);
    const EEEE = 'eeee'.repeat(8);
    const FFFF = 'ffff'.repeat(8);
    const oldFiles = {
      [HOME]: '',
      [`Zeta ${AAAA}.csv`]: 'A,B,C,R1,R2\n',
      [`Zeta ${AAAA}/Call ${CALL_ID}.html`]: propertyPage(['text', 'B'], ['person', 'C']),
      [`Removed B ${BBBB}.csv`]: 'X\n',
      [`Alpha ${CCCC}.csv`]: 'X\n',
      [`Removed D ${DDDD}.csv`]: 'X\n',
    };
    const newFiles = {
      [HOME]: '',
      [`Zeta ${AAAA}.csv`]: 'C,A,B,N1,N2\n',
      [`Zeta ${AAAA}/Call ${CALL_ID}.html`]: propertyPage(['multi_select', 'C'], ['number', 'B']),
      [`Added E ${EEEE}.csv`]: 'X\n',
      [`Added F ${FFFF}.csv`]: 'X\n',
      [`Alpha ${CCCC}.csv`]: 'X,Y\n',
    };
    const zeta = `Zeta ${AAAA}`;
    const alpha = `Alpha ${CCCC}`;

    expect(compareFolders(oldFiles, newFiles)).toEqual(
      textResult(
        [
          `Added: Added E -> https://app.notion.com/p/${EEEE}`,
          `Added: Added F -> https://app.notion.com/p/${FFFF}`,
          `Removed: Removed B -> https://app.notion.com/p/${BBBB}`,
          `Removed: Removed D -> https://app.notion.com/p/${DDDD}`,
          `Changed: Zeta -> https://app.notion.com/p/${AAAA}`,
          `Property added: ${zeta} -> N1`,
          `Property added: ${zeta} -> N2`,
          `Property removed: ${zeta} -> R1`,
          `Property removed: ${zeta} -> R2`,
          `Property changed: ${zeta} -> C (was inferred type: person, now: multi_select)`,
          `Property changed: ${zeta} -> B (was inferred type: text, now: number)`,
          `Properties reordered: ${zeta}`,
          `Changed: Alpha -> https://app.notion.com/p/${CCCC}`,
          `Property added: ${alpha} -> Y`,
        ],
        [2, 2, 2, 0],
      ),
    );
    expect(compareFolders(oldFiles, newFiles, '--json')).toEqual(
      jsonResult(
        [
          {
            change: 'added',
            title: 'Added E',
            previousTitle: null,
            id: EEEE,
            properties: [],
            reordered: false,
          },
          {
            change: 'added',
            title: 'Added F',
            previousTitle: null,
            id: FFFF,
            properties: [],
            reordered: false,
          },
          {
            change: 'removed',
            title: 'Removed B',
            previousTitle: null,
            id: BBBB,
            properties: [],
            reordered: false,
          },
          {
            change: 'removed',
            title: 'Removed D',
            previousTitle: null,
            id: DDDD,
            properties: [],
            reordered: false,
          },
          {
            change: 'changed',
            title: 'Zeta',
            previousTitle: null,
            id: AAAA,
            properties: [
              {
                change: 'added',
                name: 'N1',
                inferredType: null,
                previousInferredType: null,
              },
              {
                change: 'added',
                name: 'N2',
                inferredType: null,
                previousInferredType: null,
              },
              {
                change: 'removed',
                name: 'R1',
                inferredType: null,
                previousInferredType: null,
              },
              {
                change: 'removed',
                name: 'R2',
                inferredType: null,
                previousInferredType: null,
              },
              {
                change: 'changed',
                name: 'C',
                inferredType: 'multi_select',
                previousInferredType: 'person',
              },
              {
                change: 'changed',
                name: 'B',
                inferredType: 'number',
                previousInferredType: 'text',
              },
            ],
            reordered: true,
          },
          {
            change: 'changed',
            title: 'Alpha',
            previousTitle: null,
            id: CCCC,
            properties: [
              {
                change: 'added',
                name: 'Y',
                inferredType: null,
                previousInferredType: null,
              },
            ],
            reordered: false,
          },
        ],
        0,
      ),
    );
  });
});

describe('totals and control characters', () => {
  it('prints only the totals when nothing changed', () => {
    const files = { [HOME]: '', [`Tasks ${TASKS_ID}.csv`]: 'Name\n' };

    expect(compareFolders(files, files)).toEqual(textResult([], [0, 0, 0, 1]));
    expect(compareFolders(files, files, '--json')).toEqual(jsonResult([], 1));
  });

  it('prints zeros when there are no databases', () => {
    const files = { [HOME]: '' };

    expect(compareFolders(files, files)).toEqual(textResult([], [0, 0, 0, 0]));
    expect(compareFolders(files, files, '--json')).toEqual(jsonResult([], 0));
  });

  it('escapes control characters in text and JSON', () => {
    const oldFiles = {
      [HOME]: '',
      [`Tasks ${TASKS_ID}.csv`]: 'Name,Old\n',
      [`Tasks ${TASKS_ID}/Call ${CALL_ID}.html`]: propertyPage(['text', 'Old']),
    };
    const newFiles = {
      [HOME]: '',
      [`a\u001b[31m\nb ${TASKS_ID}.csv`]: 'Name,"New\nName"\n',
      [`a\u001b[31m\nb ${TASKS_ID}/Call ${CALL_ID}.html`]: propertyPage(['number', 'New\nName']),
    };
    const title = 'a\\u001b[31m\\u000ab';
    const prefix = `${title} ${TASKS_ID}`;

    expect(compareFolders(oldFiles, newFiles)).toEqual(
      textResult(
        [
          `Changed: ${title} -> https://app.notion.com/p/${TASKS_ID} (was: Tasks)`,
          `Property added: ${prefix} -> New\\u000aName (inferred type: number)`,
          `Property removed: ${prefix} -> Old (was inferred type: text)`,
        ],
        [0, 0, 1, 0],
      ),
    );
    const json = compareFolders(oldFiles, newFiles, '--json');
    expect(JSON.parse(json.stdout)).toMatchObject({
      databases: [
        {
          change: 'changed',
          title: 'a\u001b[31m\nb',
          previousTitle: 'Tasks',
          properties: [
            {
              change: 'added',
              name: 'New\nName',
              inferredType: 'number',
              previousInferredType: null,
            },
            {
              change: 'removed',
              name: 'Old',
              inferredType: null,
              previousInferredType: 'text',
            },
          ],
        },
      ],
      unchanged: 0,
    });
  });
});

describe('errors', () => {
  it.each<[string, (path: string) => string[]]>([
    ['no path', () => []],
    ['one path', (path) => [path]],
    ['an empty old path', (path) => ['', path]],
    ['an empty new path', (path) => [path, '']],
    ['three paths', (path) => [path, path, path]],
    ['two paths and an empty one', (path) => [path, path, '']],
    ['two paths and an unknown option', (path) => [path, path, '--jsn']],
    ['one path and an unknown option', (path) => [path, '--jsn']],
    ['an unknown option and one path', (path) => ['--jsn', path]],
  ])('print the help text for %s', (_case, prepare) => {
    const args = prepare(writeFolder(OLD_EXAMPLE));
    const result = { exitCode: 1, stdout: '', stderr: `${usage()}\n` };

    expect(run('compare-layout', ...args)).toEqual(result);
    expect(run('compare-layout', ...args, '--json')).toEqual(result);
  });

  const TASKS = `Tasks ${TASKS_ID}.csv`;
  const ROW_PAGE = `Tasks ${TASKS_ID}/Call ${CALL_ID}.html`;

  const PROBLEMS: [string, () => string][] = [
    ['a path that does not exist', () => join(writeFolder({}), 'no\npe')],
    ['an empty folder', () => writeFolder({})],
    ['a Markdown export', () => writeFolder({ [`Home ${HOME_ID}.md`]: '' })],
    [
      'a damaged ZIP',
      () => {
        const path = newPath('export.zip');
        writeFileSync(path, buildZip(entriesOf(OLD_EXAMPLE)).subarray(0, -1));
        return path;
      },
    ],
    [
      'a chosen CSV in a folder that cannot be read',
      () => {
        const folder = writeFolder({ [HOME]: '', [TASKS]: 'Name\n' });
        chmodSync(join(folder, TASKS), 0);
        return folder;
      },
    ],
    [
      'a row page in a folder that cannot be read',
      () => {
        const folder = writeFolder({
          [HOME]: '',
          [TASKS]: 'Name,Status\n',
          [ROW_PAGE]: propertyPage(['text', 'Status']),
        });
        chmodSync(join(folder, ROW_PAGE), 0);
        return folder;
      },
    ],
    [
      'a chosen CSV with an unclosed quote in its header',
      () => writeFolder({ [HOME]: '', [TASKS]: 'Name,"Due\nA,SECRET\n' }),
    ],
    [
      'a chosen CSV with a wrong CRC-32',
      () =>
        writeZip([
          { name: HOME, content: '' },
          { name: TASKS, content: 'Name\nSECRET\n', checksum: 1 },
        ]),
    ],
    [
      'a row page with a wrong CRC-32',
      () =>
        writeZip([
          { name: HOME, content: '' },
          { name: TASKS, content: 'Name,Status\n' },
          { name: ROW_PAGE, content: propertyPage(['text', 'Status']), checksum: 1 },
        ]),
    ],
    [
      'an encrypted chosen CSV',
      () =>
        writeZip([
          { name: HOME, content: '' },
          { name: TASKS, content: 'Name\n', flags: 1 },
        ]),
    ],
    [
      'a chosen CSV with an unsupported compression method',
      () =>
        writeZip([
          { name: HOME, content: '' },
          { name: TASKS, content: 'Name\n', method: 14 },
        ]),
    ],
  ];

  it.each(PROBLEMS)('match properties for %s, with and without --json', (_case, prepare) => {
    const bad = prepare();
    const good = writeFolder(OLD_EXAMPLE);
    const expected = run('properties', bad);

    expect(expected.exitCode).toBe(1);
    expect(expected.stdout).toBe('');
    for (const paths of [
      [bad, good],
      [good, bad],
    ]) {
      expect(run('compare-layout', ...paths)).toEqual(expected);
      expect(run('compare-layout', ...paths, '--json')).toEqual(expected);
    }
  });

  it('reports the old export error first when both exports are bad', () => {
    const missing = join(writeFolder({}), 'missing');
    const empty = writeFolder({});

    expect(run('compare-layout', missing, empty)).toEqual(run('properties', missing));
    expect(run('compare-layout', empty, missing)).toEqual(run('properties', empty));
  });

  it('ignores a damaged entry that it does not read', () => {
    const path = writeZip([
      { name: HOME, content: '<title>Home</title>', checksum: 1 },
      { name: TASKS, content: 'Name\n' },
      { name: 'index.html', content: 'x', checksum: 1 },
      { name: 'Home/picture.png', content: 'x', checksum: 1 },
      { name: `__MACOSX/${HOME}`, content: 'x', checksum: 1 },
    ]);

    expect(run('compare-layout', path, path)).toEqual(textResult([], [0, 0, 0, 1]));
  });
});

describe('usage', () => {
  it('lists compare-layout after compare and names it in both sentences', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import compare <old> <new>\n  notnote-import compare-parents <old> <new>\n' +
        '  notnote-import compare-layout <old> <new>\n' +
        '  notnote-import compare-checksums <old> <new>\n' +
        '  notnote-import compare-manifest <old> <new>\n' +
        '  notnote-import compare-content <old> <new>\n  notnote-import compare-formatting <old> <new>\n' +
        '  notnote-import fidelity <folder>\n' +
        '  notnote-import fidelity <export.zip>\n' +
        '  notnote-import manifest <folder>\n' +
        '  notnote-import manifest <export.zip>\n' +
        '  notnote-import content <folder>\n' +
        '  notnote-import content <export.zip>\n  notnote-import formatting <folder>\n  notnote-import formatting <export.zip>\n  notnote-import compare-block-types <old> <new>\n  notnote-import compare-equations <old> <new>\n  notnote-import broken-anchors <folder>\n  notnote-import broken-anchors <export.zip>\n  notnote-import code-blocks <folder>\n  notnote-import code-blocks <export.zip>\n  notnote-import compare-code-blocks <old> <new>\n' +
        '  notnote-import plan ',
    );
    expect(stdout).toContain(
      '\nFor compare, compare-parents, compare-layout, compare-checksums, compare-content, compare-formatting, compare-block-types, compare-equations and compare-code-blocks, <old> and <new> are each a folder or a ZIP file, and the older export comes first.\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
  });
});
