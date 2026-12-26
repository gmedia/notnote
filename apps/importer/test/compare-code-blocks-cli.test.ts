import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { compareCodeBlocks } from '../src/compare-code-blocks';
import { buildZip, entriesOf, type Files } from './zip-helpers';

const A = '11112222333344445555666677778888';
const B = '99998888777766665555444433332222';
const G = 'abcdefabcdefabcdefabcdefabcdefab';
const C = 'cccccccccccccccccccccccccccccccc';
const D = 'dddddddddddddddddddddddddddddddd';
const E = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const F = 'ffffffffffffffffffffffffffffffff';
const PART = 'Export-1-Part-1.zip';
const CLI_PATH = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

const P = (id: string | null, l: string | null, t: string): string =>
  `<pre${id ? ` id="${id}"` : ''} class="code"><code${l ? ` class="${l}"` : ''}>${t}</code></pre>`;
const pg = (t: string, b: string): string => `<title>${t}</title><div class="page-body">${b}</div>`;

const OLD_WORKED: Files = {
  [`Alpha ${A}.html`]: pg(
    'Alpha',
    P('b1', 'language-Python', 'print(1)<br>x = 2 &amp; 3') +
      P(null, 'language-Plain Text', 'same'),
  ),
  [`Beta ${B}.html`]: pg('Beta', P('old1', 'language-Go', 'fmt.Println("bye")')),
};

const NEW_WORKED: Files = {
  [`Alpha renamed ${A}.html`]: pg(
    'Alpha renamed',
    P('b1', 'language-Python', 'print(2)<br>x = 2 &amp; 3') +
      P(null, 'language-Plain Text', 'same'),
  ),
  [`Sub/Gamma ${G}.html`]: pg('Gamma', P(null, null, 'line1\nline2')),
};

const WORKED_COMPARE_TEXT =
  `Added: Gamma -> https://app.notion.com/p/${G}\n` +
  '  + unknown: line1\\u000aline2\n' +
  `Removed: Beta -> https://app.notion.com/p/${B}\n` +
  '  - go: fmt.Println("bye")\n' +
  `Changed: Alpha renamed -> https://app.notion.com/p/${A}\n` +
  '  - python: print(1)\\u000ax = 2 & 3\n' +
  '  + python: print(2)\\u000ax = 2 & 3\n' +
  '\n' +
  'Added:        1\n' +
  'Removed:      1\n' +
  'Changed:      1\n' +
  'Unchanged:    0\n';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-code-blocks-cli-'));
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
  return join(parent, name);
}

function writeFolder(files: Files): string {
  const folder = newPath('export');
  mkdirSync(folder, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return folder;
}

function writeZipBytes(bytes: Buffer, name = 'export.zip'): string {
  const file = newPath(name);
  writeFileSync(file, bytes);
  return file;
}

function writeZip(files: Files): string {
  return writeZipBytes(buildZip(entriesOf(files)));
}

function writePartZip(files: Files, stored = true): string {
  return writeZipBytes(
    buildZip([
      { name: PART, content: buildZip(entriesOf(files)), ...(stored ? { stored: true } : {}) },
    ]),
    'part-export.zip',
  );
}

function run(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', writeZip],
  ['a ZIP with a part ZIP', (files) => writePartZip(files, true)],
];

describe('compare-code-blocks CLI on the worked example', () => {
  for (const [oldName, writeOld] of SHAPES) {
    for (const [newName, writeNew] of SHAPES) {
      it(`prints the exact text and JSON for ${oldName} -> ${newName}`, () => {
        const oldPath = writeOld(OLD_WORKED);
        const newPath = writeNew(NEW_WORKED);
        expect(run('compare-code-blocks', oldPath, newPath)).toEqual({
          exitCode: 0,
          stdout: WORKED_COMPARE_TEXT,
          stderr: '',
        });
        const library = compareCodeBlocks(oldPath, newPath);
        const json = run('compare-code-blocks', oldPath, newPath, '--json');
        expect(json).toEqual({
          exitCode: 0,
          stdout: `${JSON.stringify(library, null, 2)}\n`,
          stderr: '',
        });
        expect(JSON.parse(json.stdout)).toEqual(library);
      });
    }
  }

  it('works with deflated part ZIPs', () => {
    const oldPath = writePartZip(OLD_WORKED, false);
    const newPath = writePartZip(NEW_WORKED, false);
    expect(run('compare-code-blocks', oldPath, newPath).stdout).toBe(WORKED_COMPARE_TEXT);
  });
});

describe('compare-code-blocks shared CLI rules', () => {
  it('strips exact --json tokens in any position and repeatable', () => {
    const oldPath = writeFolder(OLD_WORKED);
    const newPath = writeZip(NEW_WORKED);
    const expected = run('compare-code-blocks', oldPath, newPath, '--json');
    expect(expected.exitCode).toBe(0);
    for (const argv of [
      ['compare-code-blocks', '--json', oldPath, newPath],
      ['compare-code-blocks', oldPath, '--json', newPath],
      ['compare-code-blocks', oldPath, newPath, '--json'],
      ['compare-code-blocks', '--json', oldPath, '--json', newPath, '--json'],
    ]) {
      expect(run(...argv)).toEqual(expected);
    }
  });

  it('rejects --json before the subcommand as unknown command', () => {
    expect(usage()).toContain('  notnote-import compare-code-blocks <old> <new>');
    expect(run('--json', 'compare-code-blocks', 'a', 'b')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Unknown command: --json\n\n${usage()}\n`,
    });
  });

  it.each<[string, string[]]>([
    ['no operands', []],
    ['only --json', ['--json']],
    ['one operand', ['__OLD__']],
    ['one operand with --json', ['--json', '__OLD__']],
    ['three operands', ['one', 'two', 'three']],
    ['four operands with --json', ['one', '--json', '__OLD__', '__NEW__', 'four']],
    ['empty old operand', ['', '__NEW__']],
    ['empty new operand', ['__OLD__', '']],
    ['--unknown before operands', ['--unknown', '__OLD__', '__NEW__']],
    ['--unknown between operands', ['__OLD__', '--unknown', '__NEW__']],
    ['--unknown after operands', ['__OLD__', '__NEW__', '--unknown']],
    ['--json=true', ['__OLD__', '__NEW__', '--json=true']],
    ['--JSON flag', ['--JSON', '__OLD__', '__NEW__']],
  ])('exits 1 with usage on stderr and empty stdout for %s', (_name, template) => {
    const oldPath = writeFolder(OLD_WORKED);
    const newPath = writeFolder(NEW_WORKED);
    const args = template
      .map((arg) => (arg === '__OLD__' ? oldPath : arg))
      .map((arg) => (arg === '__NEW__' ? newPath : arg));
    for (const argv of [args, [...args, '--json']]) {
      expect(run('compare-code-blocks', ...argv)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `${usage()}\n`,
      });
    }
  });
});

describe('compare-code-blocks JSON and summary formatting', () => {
  it('keeps exact key order, group order, id sorting and page-count totals', () => {
    const oldFiles: Files = {
      [`R1 ${D}.html`]: pg('RemD', P('1', 'language-Go', 'd')),
      [`R2 ${B}.html`]: pg('RemB', P('2', 'language-Go', 'b')),
      [`C1 ${G}.html`]: pg('ChG', P('3', 'language-Go', 'old-g')),
      [`C2 ${A}.html`]: pg('ChA', P('4', 'language-Go', 'old-a')),
      [`Keep ${C}.html`]: pg('Keep', P('5', 'language-Go', 'same')),
      [`Codeless ${F}.html`]: pg('CodelessOld', '<p>none</p>'),
    };
    const newFiles: Files = {
      [`A1 ${F}.html`]: pg('AddF', P('6', 'language-Go', 'one') + P('7', null, 'two')),
      [`A2 ${E}.html`]: pg('AddE', P('8', 'language-Go', 'e')),
      [`N1 ${A}.html`]: pg('ChA', P('4', 'language-Go', 'new-a')),
      [`N2 ${G}.html`]: pg('ChG', P('3', 'language-Go', 'new-g')),
      [`Moved ${C}.html`]: pg('Keep', P('5', 'language-Go', 'same')),
      [`Sub/Codeless ${F}.html`]: pg('CodelessNew', '<p>still none</p>'),
    };
    const oldPath = writeFolder(oldFiles);
    const newPath = writeFolder(newFiles);
    const json = run('compare-code-blocks', oldPath, newPath, '--json');
    const library = compareCodeBlocks(oldPath, newPath);
    expect(json).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify(library, null, 2)}\n`,
      stderr: '',
    });

    const parsed = JSON.parse(json.stdout) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['pages', 'unchanged']);
    const pages = parsed.pages as Record<string, unknown>[];
    expect(pages.map((p) => [p.change, p.id])).toEqual([
      ['added', E],
      ['added', F],
      ['removed', B],
      ['removed', D],
      ['changed', A],
      ['changed', G],
    ]);
    for (const page of pages) {
      expect(Object.keys(page)).toEqual(['change', 'title', 'id', 'previousBlocks', 'blocks']);
      for (const block of (page.previousBlocks as object[]).concat(page.blocks as object[])) {
        expect(Object.keys(block)).toEqual(['id', 'language', 'text']);
      }
    }
    expect(pages[0]).toMatchObject({ change: 'added', previousBlocks: [] });
    expect(pages[2]).toMatchObject({ change: 'removed', blocks: [] });
    expect(parsed.unchanged).toBe(1);
    expect(json.stdout).not.toContain('CodelessOld');
    expect(json.stdout).not.toContain('CodelessNew');

    const text = run('compare-code-blocks', oldPath, newPath);
    expect(text.exitCode).toBe(0);
    expect(text.stderr).toBe('');
    expect(text.stdout).toBe(
      `Added: AddE -> https://app.notion.com/p/${E}\n` +
        '  + go: e\n' +
        `Added: AddF -> https://app.notion.com/p/${F}\n` +
        '  + go: one\n' +
        '  + unknown: two\n' +
        `Removed: RemB -> https://app.notion.com/p/${B}\n` +
        '  - go: b\n' +
        `Removed: RemD -> https://app.notion.com/p/${D}\n` +
        '  - go: d\n' +
        `Changed: ChA -> https://app.notion.com/p/${A}\n` +
        '  - go: old-a\n' +
        '  + go: new-a\n' +
        `Changed: ChG -> https://app.notion.com/p/${G}\n` +
        '  - go: old-g\n' +
        '  + go: new-g\n' +
        '\n' +
        'Added:        2\n' +
        'Removed:      2\n' +
        'Changed:      2\n' +
        'Unchanged:    1\n',
    );
  });

  it('prints only four summary lines with no blank line when pages is empty', () => {
    const codeLessOld = {
      [`Only ${A}.html`]: pg('Only', '<p>none</p>'),
      [`Same ${B}.html`]: pg('Same', P('1', 'language-Go', 'x')),
    };
    const codeLessNew = {
      [`Only ${A}.html`]: pg('Only renamed', '<p>still none</p>'),
      [`Same ${B}.html`]: pg('Same moved', P('1', 'language-Go', 'x')),
    };
    const unchangedOnly = run(
      'compare-code-blocks',
      writeFolder(codeLessOld),
      writeFolder(codeLessNew),
    );
    expect(unchangedOnly).toEqual({
      exitCode: 0,
      stdout: 'Added:        0\nRemoved:      0\nChanged:      0\nUnchanged:    1\n',
      stderr: '',
    });
    expect(
      run('compare-code-blocks', writeFolder(codeLessOld), writeFolder(codeLessNew), '--json')
        .stdout,
    ).toBe(`${JSON.stringify({ pages: [], unchanged: 1 }, null, 2)}\n`);

    const allCodeLessOld = writeFolder({ [`A ${A}.html`]: '<p>a</p>' });
    const allCodeLessNew = writeZip({ [`B ${B}.html`]: '<p>b</p>' });
    expect(run('compare-code-blocks', allCodeLessOld, allCodeLessNew)).toEqual({
      exitCode: 0,
      stdout: 'Added:        0\nRemoved:      0\nChanged:      0\nUnchanged:    0\n',
      stderr: '',
    });
  });

  it('omits (was:) and (in:) suffixes on compare headers and keeps folder moves unchanged', () => {
    const oldPath = writeFolder({
      [`OldName ${A}.html`]: pg('OldTitle', P('1', 'language-Go', 'x')),
    });
    const newPath = writeFolder({
      [`Sub/NewName ${A}.html`]: pg('NewTitle', P('1', 'language-Go', 'y')),
    });
    const text = run('compare-code-blocks', oldPath, newPath);
    expect(text).toEqual({
      exitCode: 0,
      stdout:
        `Changed: NewTitle -> https://app.notion.com/p/${A}\n` +
        '  - go: x\n' +
        '  + go: y\n' +
        '\n' +
        'Added:        0\n' +
        'Removed:      0\n' +
        'Changed:      1\n' +
        'Unchanged:    0\n',
      stderr: '',
    });
  });
});

describe('compare-code-blocks changed positional loop', () => {
  const compareBodies = (oldBody: string, newBody: string) =>
    run(
      'compare-code-blocks',
      writeFolder({ [`P ${A}.html`]: pg('P', oldBody) }),
      writeFolder({ [`P ${A}.html`]: pg('P', newBody) }),
    ).stdout;

  const summaryChanged = '\n\nAdded:        0\nRemoved:      0\nChanged:      1\nUnchanged:    0\n';

  it('reports a language-only change as - then +', () => {
    expect(
      compareBodies(P('b1', 'language-Python', 'x = 1'), P('b1', 'language-Go', 'x = 1')),
    ).toBe(
      `Changed: P -> https://app.notion.com/p/${A}\n` +
        '  - python: x = 1\n' +
        '  + go: x = 1' +
        summaryChanged,
    );
  });

  it('reports id-only and case-only block id changes', () => {
    const oldBody = P('b1', 'language-Go', 't0') + P('k', 'language-Go', 't1');
    const newBody = P('b2', 'language-Go', 't0') + P('K', 'language-Go', 't1');
    expect(compareBodies(oldBody, newBody)).toBe(
      `Changed: P -> https://app.notion.com/p/${A}\n` +
        '  - go: t0\n' +
        '  + go: t0\n' +
        '  - go: t1\n' +
        '  + go: t1' +
        summaryChanged,
    );
  });

  it('emits only + for a tail addition and omits identical positions', () => {
    const oldBody = P('a', 'language-Go', 'first');
    const newBody = oldBody + P('b', null, 'second');
    expect(compareBodies(oldBody, newBody)).toBe(
      `Changed: P -> https://app.notion.com/p/${A}\n` + '  + unknown: second' + summaryChanged,
    );
  });

  it('emits only - for a tail removal', () => {
    const newBody = P('a', 'language-Go', 'first');
    const oldBody = newBody + P('b', 'language-Go', 'second');
    expect(compareBodies(oldBody, newBody)).toBe(
      `Changed: P -> https://app.notion.com/p/${A}\n` + '  - go: second' + summaryChanged,
    );
  });

  it('compares an insertion at start positionally with - before + per index', () => {
    const oldBody = P('b1', 'language-Go', 'one') + P('b2', 'language-Go', 'two');
    const newBody = P('b0', 'language-Go', 'zero') + oldBody;
    expect(compareBodies(oldBody, newBody)).toBe(
      `Changed: P -> https://app.notion.com/p/${A}\n` +
        '  - go: one\n' +
        '  + go: zero\n' +
        '  - go: two\n' +
        '  + go: one\n' +
        '  + go: two' +
        summaryChanged,
    );
  });
});

describe('compare-code-blocks library semantics pass-through', () => {
  it('losing the last block gives removed with blocks: [] and - lines; gaining gives added', () => {
    const oldFiles = {
      [`Lose ${A}.html`]: pg('Loser', P('x', 'language-Python', 'gone')),
      [`Gain ${B}.html`]: pg('Gainer', '<p>no code yet</p>'),
    };
    const newFiles = {
      [`Lose ${A}.html`]: pg('Loser new title ignored', '<p>code deleted</p>'),
      [`Gain ${B}.html`]: pg('Gainer new', P('y', 'language-Rust', 'fn main() {}')),
    };
    const oldPath = writeFolder(oldFiles);
    const newPath = writeFolder(newFiles);
    const json = JSON.parse(run('compare-code-blocks', oldPath, newPath, '--json').stdout) as {
      pages: { change: string; title: string; previousBlocks: unknown[]; blocks: unknown[] }[];
    };
    expect(json.pages).toEqual([
      {
        change: 'added',
        title: 'Gainer new',
        id: B,
        previousBlocks: [],
        blocks: [{ id: 'y', language: 'rust', text: 'fn main() {}' }],
      },
      {
        change: 'removed',
        title: 'Loser',
        id: A,
        previousBlocks: [{ id: 'x', language: 'python', text: 'gone' }],
        blocks: [],
      },
    ]);
    expect(run('compare-code-blocks', oldPath, newPath).stdout).toBe(
      `Added: Gainer new -> https://app.notion.com/p/${B}\n` +
        '  + rust: fn main() {}\n' +
        `Removed: Loser -> https://app.notion.com/p/${A}\n` +
        '  - python: gone\n' +
        '\n' +
        'Added:        1\n' +
        'Removed:      1\n' +
        'Changed:      0\n' +
        'Unchanged:    0\n',
    );
  });

  it('merges duplicate page IDs, lowercases page id and preserves block id case', () => {
    const dupId = 'abcdef0123456789abcdef0123456789';
    const oldFiles = {
      [`Z ${dupId.toUpperCase()}.html`]: pg('First', P('BlockA', 'language-Go', 'one')),
    };
    const newFiles = {
      [`A ${dupId.toUpperCase()}.html`]: pg('NewTitle', P('blocka', 'language-Go', 'one')),
      [`Sub/M ${dupId}.html`]: pg('Second', P('BlockB', 'language-Go', 'two')),
    };
    const oldPath = writeFolder(oldFiles);
    const newPath = writeFolder(newFiles);
    const json = run('compare-code-blocks', oldPath, newPath, '--json');
    expect(JSON.parse(json.stdout)).toEqual(compareCodeBlocks(oldPath, newPath));
    const parsed = JSON.parse(json.stdout) as { pages: { id: string; blocks: { id: string }[] }[] };
    expect(parsed.pages).toHaveLength(1);
    expect(parsed.pages[0]?.id).toBe(dupId);
    expect(parsed.pages[0]?.blocks.map((b) => b.id)).toEqual(['blocka', 'BlockB']);
  });

  it('never prints SECRET in text or JSON', () => {
    const oldPath = writeFolder({
      [`S ${A}.html`]: `<p>SECRET</p><a href="https://x/SECRET">l</a>${P('1', 'language-Go', 'old')}`,
      'secret-file.txt': 'SECRET',
    });
    const newPath = writeZip({
      [`S ${A}.html`]: `<p>SECRET</p>${P('1', 'language-Go', 'new')}`,
      [`Secret-doc.pdf`]: 'SECRET',
    });
    for (const extra of [[], ['--json']]) {
      const result = run('compare-code-blocks', oldPath, newPath, ...extra);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).not.toContain('SECRET');
      expect(result.stdout).toContain('new');
    }
  });

  it('escapes control characters in text and round-trips them in --json', () => {
    const oldPath = writeFolder({
      [`C ${A}.html`]: `<title>Old&#27;</title>${P('1', 'language-Python', 'x&#9;1')}`,
    });
    const newPath = writeFolder({
      [`C ${A}.html`]: `<title>New&#27;&#155;</title>${P('1', 'language-Python', 'y<br>2&#13;')}`,
    });
    const text = run('compare-code-blocks', oldPath, newPath);
    expect(text.exitCode).toBe(0);
    expect(text.stderr).toBe('');
    expect(text.stdout).toContain('New\\u001b\\u009b');
    expect(text.stdout).toContain('x\\u00091');
    expect(text.stdout).toContain('y\\u000a2\\u000d');
    expect(text.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);

    const json = run('compare-code-blocks', oldPath, newPath, '--json');
    expect(json.stdout).not.toContain('\u009b');
    expect(JSON.parse(json.stdout)).toEqual(compareCodeBlocks(oldPath, newPath));
  });
});

describe('compare-code-blocks error matrix and precedence', () => {
  it('returns exact NotNoteError messages for old and new paths with precedence', () => {
    const missingOld = join(newPath('parent'), 'missing\nold');
    const missingNew = newPath('missing-new');
    const txtFile = newPath('file.txt');
    writeFileSync(txtFile, 'not zip');
    const mdFolder = writeFolder({ [`Home ${A}.md`]: '# Home' });
    const partFolder = newPath('parts');
    mkdirSync(partFolder, { recursive: true });
    writeFileSync(join(partFolder, PART), buildZip(entriesOf(OLD_WORKED)));
    const damagedZip = newPath('damaged.zip');
    writeFileSync(damagedZip, Buffer.from('nope'));
    const crcEntry = `Page ${B}.html`;
    const badCrcZip = writeZipBytes(
      buildZip([
        { name: crcEntry, content: pg('B', P('1', null, 'x')), stored: true, checksum: 99 },
      ]),
      'bad-crc.zip',
    );
    const goodOld = writeFolder(OLD_WORKED);

    const cases: [string, string][] = [
      [missingOld, `Cannot inspect ${missingOld.replaceAll('\n', '\\u000a')}: it does not exist`],
      [txtFile, `Cannot inspect ${txtFile}: it is not a folder`],
      [
        mdFolder,
        `No Notion page found in ${mdFolder}: this is a Markdown export, export it from Notion as HTML`,
      ],
      [
        partFolder,
        `No Notion page found in ${partFolder}: unzip the Export-...-Part-....zip files first`,
      ],
      [
        damagedZip,
        `Cannot inspect ${damagedZip}: the file is incomplete or damaged, download it again`,
      ],
      [
        badCrcZip,
        `Cannot inspect ${badCrcZip}: the file is incomplete or damaged (${crcEntry}), download it again`,
      ],
    ];

    for (const [bad, message] of cases) {
      for (const argv of [
        ['compare-code-blocks', bad, goodOld],
        ['compare-code-blocks', goodOld, bad],
        ['compare-code-blocks', '--json', bad, goodOld, '--json'],
        ['compare-code-blocks', goodOld, '--json', bad],
      ]) {
        expect(run(...argv)).toEqual({ exitCode: 1, stdout: '', stderr: `${message}\n` });
      }
      // Both bad: old error wins, and new error never appears.
      const both = run('compare-code-blocks', bad, missingNew);
      expect(both).toEqual({ exitCode: 1, stdout: '', stderr: `${message}\n` });
      expect(both.stderr).not.toContain(missingNew);
    }
    expect(run('compare-code-blocks', missingOld, goodOld).stderr).toBe(
      `Cannot inspect ${missingOld.replaceAll('\n', '\\u000a')}: it does not exist\n`,
    );
  });
});

describe('compare-code-blocks spawnSync parity', () => {
  it('matches runCli on folder, ZIP, part ZIP for text, JSON and failures', () => {
    expect(existsSync(CLI_PATH)).toBe(true);
    const runNode = (argv: string[]) => {
      const child = spawnSync(process.execPath, [CLI_PATH, ...argv], { encoding: 'utf8' });
      return { exitCode: child.status, stdout: child.stdout, stderr: child.stderr };
    };
    const olds = [writeFolder(OLD_WORKED), writeZip(OLD_WORKED), writePartZip(OLD_WORKED)];
    const news = [writeZip(NEW_WORKED), writeFolder(NEW_WORKED), writePartZip(NEW_WORKED)];
    expect(run('compare-code-blocks', olds[0] ?? '', news[0] ?? '')).toEqual({
      exitCode: 0,
      stdout: WORKED_COMPARE_TEXT,
      stderr: '',
    });
    for (let i = 0; i < olds.length; i += 1) {
      const oldPath = olds[i] ?? '';
      const newPath = news[i] ?? '';
      for (const argv of [
        ['compare-code-blocks', oldPath, newPath],
        ['compare-code-blocks', oldPath, newPath, '--json'],
        ['compare-code-blocks', '--json', oldPath, '--json', newPath],
      ]) {
        expect(runNode(argv)).toEqual(run(...argv));
      }
    }
    for (const argv of [
      ['compare-code-blocks', olds[0] ?? '', newPathMissing()],
      ['compare-code-blocks', olds[0] ?? ''],
      ['compare-code-blocks', '--bad', olds[0] ?? '', news[0] ?? ''],
    ]) {
      expect(runNode(argv)).toEqual(run(...argv));
    }
  });

  function newPathMissing(): string {
    return join(newPath('none'), 'missing');
  }
});
