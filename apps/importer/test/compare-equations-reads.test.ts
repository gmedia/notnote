import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import { compareEquations } from '../src/compare-equations';
import { buildZip, entriesOf, type Files } from './zip-helpers';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync), statSync: vi.fn(fs.statSync) };
});

const HOME_ID = '0123456789abcdef0123456789abcdef';
const DUP_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CALL_ID = '11112222333344445555666677778888';
const ROW_ID = '99998888777766665555444433332222';
const UPPER_ID = '0000111122223333444455556666777f';
const EMPTY_ID = 'bbbbbbbbccccdddd0000111122223333';
const MAC_ID = 'bbbbccccddddeeeeffffaaaabbbbcccc';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const PART = 'Export-1-Part-1.zip';

const HOME = `Home ${HOME_ID}.html`;
const A_NOTE = `A-note ${DUP_ID}.html`;
const B_NOTE = `B-note ${DUP_ID}.html`;
const CALL = `Home/Tasks/Call ${CALL_ID}.html`;
const ROW = `Tasks/Row ${ROW_ID}.html`;
const UPPER = `Upper ${UPPER_ID}.HTML`;
const EMPTY = `Empty ${EMPTY_ID}.html`;
const TASKS_CSV = `Tasks ${TASKS_ID}.csv`;
const TASKS_HTML = `Tasks ${TASKS_ID}.html`;

const PAGE_FILES = [A_NOTE, B_NOTE, HOME, CALL, ROW, UPPER, EMPTY];
const DECOY = '<figure class="equation"><annotation>DECOY</annotation></figure>';
const blockEq = (latex: string) =>
  `<figure class="equation"><annotation>${latex}</annotation></figure>`;

const OTHER_FILES = [
  'index.html',
  'data.csv',
  TASKS_CSV,
  TASKS_HTML,
  'Home/picture.png',
  `Home/${PART}`,
  `__MACOSX/${HOME}`,
  `__MACOSX/OnlyMac ${MAC_ID}.html`,
  '.DS_Store',
  'Thumbs.db',
  'Home/NotAPage.html',
];

function makeFiles(callLatex: string): Files {
  const pageContent: Record<string, string> = {
    [A_NOTE]: `<title>A note</title>${blockEq('a')}`,
    [B_NOTE]: `<title>B note</title>${blockEq('b')}`,
    [HOME]: `<title>Home</title>${blockEq('h')}`,
    [CALL]: `<title>Call</title><span class="notion-text-equation-token"><annotation>${callLatex}</annotation></span>`,
    [ROW]: `<title>Row</title>${blockEq('r')}`,
    [UPPER]: `<title>Upper</title>${blockEq('u')}`,
    [EMPTY]: '<title>Empty</title><p>no equations</p>',
  };
  return Object.fromEntries(
    [...PAGE_FILES, ...OTHER_FILES].map((name) => [
      name,
      name in pageContent
        ? (pageContent[name] ?? '')
        : name === TASKS_CSV || name === 'data.csv'
          ? 'Name\n'
          : DECOY,
    ]),
  );
}

let parent = '';
let folderOld = '';
let folderNew = '';
let zipOld = '';
let zipNew = '';
let partOld = '';
let partNew = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-compare-equations-reads-'));
  folderOld = join(parent, 'old');
  folderNew = join(parent, 'new');
  zipOld = join(parent, 'old.zip');
  zipNew = join(parent, 'new.zip');
  partOld = join(parent, 'old-part.zip');
  partNew = join(parent, 'new-part.zip');

  const oldFiles = makeFiles('c-old');
  const newFiles = makeFiles('c-new');
  for (const [folder, files] of [
    [folderOld, oldFiles],
    [folderNew, newFiles],
  ] as const) {
    for (const [name, content] of Object.entries(files)) {
      const file = join(folder, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
  writeFileSync(zipOld, buildZip(entriesOf(oldFiles)));
  writeFileSync(zipNew, buildZip(entriesOf(newFiles)));
  writeFileSync(
    partOld,
    buildZip([{ name: PART, content: buildZip(entriesOf(oldFiles)), stored: true }]),
  );
  writeFileSync(
    partNew,
    buildZip([{ name: PART, content: buildZip(entriesOf(newFiles)), stored: true }]),
  );
  vi.mocked(readFileSync).mockClear();
  vi.mocked(statSync).mockClear();
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

function collect(action: () => void) {
  vi.mocked(readFileSync).mockClear();
  vi.mocked(statSync).mockClear();
  action();
  return {
    readPaths: vi.mocked(readFileSync).mock.calls.map(([path]) => relative(parent, String(path))),
    statPaths: vi.mocked(statSync).mock.calls.map(([path]) => String(path)),
  };
}

function runCliCapture(...args: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(['compare-equations', ...args], {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

function expectCleanResult(
  stdout: string,
  stderr: string,
  exitCode: number,
  isJson: boolean,
): void {
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  expect(stdout).not.toContain('DECOY');
  expect(stdout).not.toContain('container-eq');
  if (isJson) {
    const parsed = JSON.parse(stdout);
    expect(Array.isArray(parsed.pages)).toBe(true);
    expect(typeof parsed.unchanged).toBe('number');
  } else {
    expect(stdout).toContain('Unchanged:');
  }
}

describe('read budgets', () => {
  it.each([[], ['--json']])(
    'reads each page file once and root stat once for folder/folder %j',
    (...flags: string[]) => {
      let result: ReturnType<typeof compareEquations> | undefined;
      const direct = collect(() => {
        result = compareEquations(folderOld, folderNew);
      });
      const expectedReads = [
        ...PAGE_FILES.map((name) => `old/${name}`).sort(),
        ...PAGE_FILES.map((name) => `new/${name}`).sort(),
      ];
      expect(direct.readPaths).toEqual(expectedReads);
      expect(new Set(direct.readPaths).size).toBe(PAGE_FILES.length * 2);
      expect(direct.statPaths.filter((p) => p === folderOld || p === folderNew)).toEqual([
        folderOld,
        folderNew,
      ]);
      expect(result?.pages.length).toBeGreaterThan(0);
      expect(JSON.stringify(result)).not.toContain('DECOY');

      let cliResult: ReturnType<typeof runCliCapture> | undefined;
      const cli = collect(() => {
        cliResult = runCliCapture(folderOld, folderNew, ...flags);
      });
      expect(cli.readPaths).toEqual(expectedReads);
      expect(cli.statPaths.filter((p) => p === folderOld || p === folderNew)).toEqual([
        folderOld,
        folderNew,
      ]);
      if (cliResult !== undefined) {
        expectCleanResult(
          cliResult.stdout,
          cliResult.stderr,
          cliResult.exitCode,
          flags.includes('--json'),
        );
      }
    },
  );

  it('reads each ZIP once per side and stats each root once for ZIP/ZIP', () => {
    for (const flags of [[], ['--json']]) {
      let cliResult: ReturnType<typeof runCliCapture> | undefined;
      const calls = collect(() => {
        cliResult = runCliCapture(zipOld, zipNew, ...flags);
      });
      expect(calls.readPaths).toEqual(['old.zip', 'new.zip']);
      expect(calls.statPaths.filter((p) => p === zipOld || p === zipNew)).toEqual([zipOld, zipNew]);
      if (cliResult !== undefined) {
        expectCleanResult(
          cliResult.stdout,
          cliResult.stderr,
          cliResult.exitCode,
          flags.includes('--json'),
        );
      }
    }
  });

  it('reads each part-ZIP once per side and stats each root once for part-ZIP/part-ZIP', () => {
    for (const flags of [[], ['--json']]) {
      let cliResult: ReturnType<typeof runCliCapture> | undefined;
      const calls = collect(() => {
        cliResult = runCliCapture(partOld, partNew, ...flags);
      });
      expect(calls.readPaths).toEqual(['old-part.zip', 'new-part.zip']);
      expect(calls.statPaths.filter((p) => p === partOld || p === partNew)).toEqual([
        partOld,
        partNew,
      ]);
      if (cliResult !== undefined) {
        expectCleanResult(
          cliResult.stdout,
          cliResult.stderr,
          cliResult.exitCode,
          flags.includes('--json'),
        );
      }
    }
  });

  it('respects exact mixed folder/ZIP and ZIP/folder read budgets in both directions', () => {
    const oldFromFolder = PAGE_FILES.map((name) => `old/${name}`).sort();
    const newFromFolder = PAGE_FILES.map((name) => `new/${name}`).sort();
    const cases = [
      { args: [folderOld, zipNew], reads: [...oldFromFolder, 'new.zip'] },
      { args: [zipOld, folderNew], reads: ['old.zip', ...newFromFolder] },
      { args: [folderOld, partNew], reads: [...oldFromFolder, 'new-part.zip'] },
      { args: [partOld, folderNew], reads: ['old-part.zip', ...newFromFolder] },
    ];
    for (const { args, reads } of cases) {
      let cliResult: ReturnType<typeof runCliCapture> | undefined;
      const calls = collect(() => {
        cliResult = runCliCapture(...args);
      });
      expect(calls.readPaths).toEqual(reads);
      expect(new Set(calls.readPaths).size).toBe(reads.length);
      if (cliResult !== undefined) {
        expectCleanResult(cliResult.stdout, cliResult.stderr, cliResult.exitCode, false);
      }
    }
  });

  it('still reads duplicate-ID non-canonical page files once per side', () => {
    const calls = collect(() => {
      compareEquations(folderOld, folderNew);
    });
    expect(calls.readPaths.filter((p) => p.endsWith(A_NOTE))).toEqual([
      `old/${A_NOTE}`,
      `new/${A_NOTE}`,
    ]);
    expect(calls.readPaths.filter((p) => p.endsWith(B_NOTE))).toEqual([
      `old/${B_NOTE}`,
      `new/${B_NOTE}`,
    ]);
    expect(
      calls.readPaths.some(
        (p) => p.includes('OnlyMac') || p.includes('TASKS') || p.endsWith(TASKS_HTML),
      ),
    ).toBe(false);
    expect(statSync(folderOld).isDirectory()).toBe(true);
  });
});
