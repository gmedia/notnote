import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { listCodeBlocks } from '../src/code-blocks';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const A = '11112222333344445555666677778888';
const B = '99998888777766665555444433332222';
const G = 'abcdefabcdefabcdefabcdefabcdefab';
const C = '0123456789abcdef0123456789abcdef';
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

const WORKED_CODE_TEXT =
  `Page: Alpha renamed -> https://app.notion.com/p/${A}\n` +
  '  python: print(2)\\u000ax = 2 & 3\n' +
  '  plain text: same\n' +
  `Page: Gamma -> https://app.notion.com/p/${G} (in: Sub)\n` +
  '  unknown: line1\\u000aline2\n' +
  '\n' +
  'Blocks:       3\n' +
  'Pages:        2 of 2\n';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-code-blocks-cli-'));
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
  ['a ZIP with a stored part ZIP', (files) => writePartZip(files, true)],
];

function expectSuccess(argv: string[], expectedText: string, pathForJson: string) {
  const text = run(...argv);
  expect(text).toEqual({ exitCode: 0, stdout: expectedText, stderr: '' });

  const library = listCodeBlocks(pathForJson);
  const json = run(...argv, '--json');
  expect(json).toEqual({
    exitCode: 0,
    stdout: `${JSON.stringify(library, null, 2)}\n`,
    stderr: '',
  });
  expect(JSON.parse(json.stdout)).toEqual(library);
}

describe('code-blocks CLI on the worked example', () => {
  it.each(SHAPES)('prints the exact text and JSON for %s', (_case, write) => {
    const path = write(NEW_WORKED);
    expect(run('code-blocks', path)).toEqual({
      exitCode: 0,
      stdout: WORKED_CODE_TEXT,
      stderr: '',
    });
    const library = listCodeBlocks(path);
    expect(run('code-blocks', path, '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify(library, null, 2)}\n`,
      stderr: '',
    });
  });

  it('prints the worked example for a deflated part ZIP and mixed part names', () => {
    const path = writePartZip(NEW_WORKED, false);
    expect(run('code-blocks', path).stdout).toBe(WORKED_CODE_TEXT);
    expect(run('code-blocks', path, '--json').stdout).toBe(
      `${JSON.stringify(listCodeBlocks(path), null, 2)}\n`,
    );
  });

  it('handles an export folder wrapper directory in ZIP part shape', () => {
    const inner = buildZip(
      entriesOf({
        [`Export-01234567-89ab-cdef-0123-456789abcdef/Alpha renamed ${A}.html`]:
          NEW_WORKED[`Alpha renamed ${A}.html`] ?? '',
      }),
    );
    const zipPath = writeZipBytes(
      buildZip([{ name: PART, content: inner, stored: true }]),
      'part-export.zip',
    );
    const result = run('code-blocks', zipPath);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(
      `Page: Alpha renamed -> https://app.notion.com/p/${A}\n` +
        '  python: print(2)\\u000ax = 2 & 3\n' +
        '  plain text: same\n' +
        '\n' +
        'Blocks:       2\n' +
        'Pages:        1 of 1\n',
    );
  });
});

describe('code-blocks shared CLI rules', () => {
  it('strips exact --json tokens in any position and repeatable', () => {
    const folder = writeFolder(NEW_WORKED);
    const expected = run('code-blocks', folder, '--json');
    expect(expected.exitCode).toBe(0);
    for (const argv of [
      ['code-blocks', '--json', folder],
      ['code-blocks', folder, '--json'],
      ['code-blocks', '--json', folder, '--json'],
      ['code-blocks', '--json', '--json', folder, '--json'],
    ]) {
      expect(run(...argv)).toEqual(expected);
    }
  });

  it('rejects --json before the subcommand as unknown command', () => {
    expect(usage()).toContain('  notnote-import code-blocks <folder>');
    const result = run('--json', 'code-blocks', 'some-folder');
    expect(result).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Unknown command: --json\n\n${usage()}\n`,
    });
  });

  it.each<[string, string[]]>([
    ['no operands', []],
    ['only --json', ['--json']],
    ['two operands', ['__P__', 'extra']],
    ['three operands', ['one', 'two', 'three']],
    ['empty operand', ['']],
    ['empty operand with --json', ['', '--json']],
    ['--unknown before path', ['--unknown', '__P__']],
    ['--unknown after path', ['__P__', '--unknown']],
    ['--json=true', ['__P__', '--json=true']],
    ['--JSON flag', ['--JSON', '__P__']],
    ['two operands plus --unknown', ['__P__', 'other', '--json']],
  ])('exits 1 with usage on stderr and empty stdout for %s', (_name, template) => {
    const folder = writeFolder(NEW_WORKED);
    const args = template.map((arg) => (arg === '__P__' ? folder : arg));
    for (const argv of [args, [...args, '--json']]) {
      expect(run('code-blocks', ...argv)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `${usage()}\n`,
      });
    }
  });

  it('treats a single-dash token as a path operand rather than an option', () => {
    expect(run('code-blocks', '-h')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'Cannot inspect -h: it does not exist\n',
    });
  });

  it('exits 0 with empty stderr for a code-less page and exact summary text', () => {
    for (const write of [writeFolder, writeZip, writePartZip]) {
      const path = write({ [`Empty ${C}.html`]: pg('Empty Page', '<p>nothing</p>') });
      expect(run('code-blocks', path)).toEqual({
        exitCode: 0,
        stdout: 'Blocks:       0\nPages:        0 of 1\n',
        stderr: '',
      });
      expect(run('code-blocks', path, '--json')).toEqual({
        exitCode: 0,
        stdout: `${JSON.stringify(listCodeBlocks(path), null, 2)}\n`,
        stderr: '',
      });
      const parsed = JSON.parse(run('code-blocks', path, '--json').stdout) as {
        pages: unknown[];
        pagesRead: number;
      };
      expect(parsed.pages).toEqual([]);
      expect(parsed.pagesRead).toBe(1);
    }
  });
});

describe('code-blocks JSON and text formatting', () => {
  it('keeps exact key order, null values, pagesRead and never re-sorts pages or blocks', () => {
    const I1 = '11111111111111111111111111111111';
    const I2 = '99999999999999999999999999999999';
    const files: Files = {
      [`Zoo ${I1}.html`]: pg('Zoo', P('z', 'language-Go', 'first') + P('a', null, 'second')),
      [`Alpha ${I2}.html`]: pg(
        'Alpha',
        P('m', 'language-Python', 'z-last-id') + P(null, 'language-Plain Text', 'plain'),
      ),
      [`Empty ${C}.html`]: '<p>code-less</p>',
    };
    const path = writeFolder(files);
    const json = run('code-blocks', path, '--json');
    const library = listCodeBlocks(path);
    expect(json.stdout).toBe(`${JSON.stringify(library, null, 2)}\n`);

    const parsed = JSON.parse(json.stdout) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['pages', 'pagesRead']);
    expect(parsed.pagesRead).toBe(3);

    const pages = parsed.pages as Record<string, unknown>[];
    expect(pages.map((p) => p.title)).toEqual(['Alpha', 'Zoo']);
    for (const page of pages) {
      expect(Object.keys(page)).toEqual(['title', 'id', 'folder', 'blocks']);
    }
    const alphaBlocks = pages[0]?.blocks as Record<string, unknown>[];
    expect(alphaBlocks.map((b) => b.text)).toEqual(['z-last-id', 'plain']);
    expect(Object.keys(alphaBlocks[0] ?? {})).toEqual(['id', 'language', 'text']);
    const zooBlocks = pages[1]?.blocks as Record<string, unknown>[];
    expect(Object.keys(zooBlocks[0] ?? {})).toEqual(['id', 'language', 'text']);
    expect(zooBlocks[1]).toEqual({ id: 'a', language: null, text: 'second' });
    expect(json.stdout).toContain('"language": null');

    const text = run('code-blocks', path);
    expect(text).toEqual({
      exitCode: 0,
      stdout:
        `Page: Alpha -> https://app.notion.com/p/${I2}\n` +
        '  python: z-last-id\n' +
        '  plain text: plain\n' +
        `Page: Zoo -> https://app.notion.com/p/${I1}\n` +
        '  go: first\n' +
        '  unknown: second\n' +
        '\n' +
        'Blocks:       4\n' +
        'Pages:        2 of 3\n',
      stderr: '',
    });
  });

  it('formats nested folders, trailing space on empty text and unknown language', () => {
    const files: Files = {
      [`Root ${A}.html`]: pg('Root', P(null, null, 'x') + P('e', 'language-Python', '')),
      [`Sub/Inner/Nested ${B}.html`]: pg('Nested', P('n', 'language-Rust', 'let x = 1;')),
      [`Codeless ${C}.html`]: pg('InvisibleCodeless', '<p>hi</p>'),
    };
    const expected =
      `Page: Root -> https://app.notion.com/p/${A}\n` +
      '  unknown: x\n' +
      '  python: \n' +
      `Page: Nested -> https://app.notion.com/p/${B} (in: Sub/Inner)\n` +
      '  rust: let x = 1;\n' +
      '\n' +
      'Blocks:       3\n' +
      'Pages:        2 of 3\n';
    for (const path of [writeFolder(files), writeZip(files), writePartZip(files)]) {
      expectSuccess(['code-blocks', path], expected, path);
      expect(run('code-blocks', path).stdout).not.toContain('InvisibleCodeless');
    }
  });

  it('never prints SECRET from non-code tags, attributes, hrefs or attachments', () => {
    const files: Files = {
      [`Safe ${A}.html`]:
        '<title>Safe</title>' +
        '<p>SECRET</p><div data-x="SECRET">ok</div><script>SECRET</script><style>SECRET</style>' +
        '<!-- SECRET --><a href="https://example.com/SECRET">link</a>' +
        '<pre data-note="SECRET" class="other">SECRET</pre>' +
        P('ok1', 'language-Python', 'print("clean")'),
      [`Secret-notes.pdf`]: 'SECRET attachment bytes',
      'index.html': `<title>Index</title><pre class="code"><code>SECRET</code></pre>`,
      [`__MACOSX/Safe ${A}.html`]: `<pre class="code"><code>SECRET</code></pre>`,
    };
    for (const path of [writeFolder(files), writeZip(files), writePartZip(files)]) {
      for (const extra of [[], ['--json']]) {
        const result = run('code-blocks', path, ...extra);
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe('');
        expect(result.stdout).not.toContain('SECRET');
        expect(result.stdout).toContain('clean');
        if (extra.length > 0) {
          const parsed = JSON.parse(result.stdout) as {
            pages: { blocks: { text: string | null }[] }[];
          };
          expect(parsed.pages[0]?.blocks[0]?.text).toBe('print("clean")');
        } else {
          expect(result.stdout).toContain('print("clean")');
        }
      }
    }
  });

  it('escapes control characters in text as uXXXX and round-trips them in --json', () => {
    const html =
      '<title>Tab&#9;Esc&#27;Csi&#155;</title>' +
      P('ctl', 'language-Python', 'a<br>b&#13;c&#9;d&#27;e&#155;');
    for (const path of [
      writeFolder({ [`Ctl ${A}.html`]: html }),
      writeZip({ [`Ctl ${A}.html`]: html }),
    ]) {
      const library = listCodeBlocks(path);
      const text = run('code-blocks', path);
      expect(text.exitCode).toBe(0);
      expect(text.stderr).toBe('');
      expect(text.stdout).toContain('\\u0009');
      expect(text.stdout).toContain('\\u001b');
      expect(text.stdout).toContain('\\u009b');
      expect(text.stdout).toContain('python: a\\u000ab\\u000dc\\u0009d\\u001be\\u009b');
      expect(text.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);

      const json = run('code-blocks', path, '--json');
      expect(json.exitCode).toBe(0);
      expect(json.stderr).toBe('');
      expect(json.stdout).not.toContain('\u001b');
      expect(json.stdout).not.toContain('\u009b');
      expect(JSON.parse(json.stdout)).toEqual(library);
      const parsed = JSON.parse(json.stdout) as {
        pages: { blocks: { text: string | null }[] }[];
      };
      expect(parsed.pages[0]?.blocks[0]?.text).toBe('a\nb\rc\td\u001be\u009b');
    }
  });
});

describe('code-blocks error matrix', () => {
  it('returns exact NotNoteError messages on stderr with empty stdout', () => {
    const missing = join(newPath('parent'), 'no\nsuch-folder');
    const txtFile = newPath('notes.txt');
    writeFileSync(txtFile, 'hello');
    const zipBak = newPath('export.zip.bak');
    writeFileSync(zipBak, buildZip(entriesOf(NEW_WORKED)));

    const mdFolder = writeFolder({ [`Home ${A}.md`]: '# Home' });
    const mdZip = writeZip({ [`Home ${A}.md`]: '# Home' });

    const partFolder = newPath('part-holder');
    mkdirSync(partFolder, { recursive: true });
    writeFileSync(join(partFolder, PART), buildZip(entriesOf(NEW_WORKED)));

    const damagedZip = newPath('damaged.zip');
    writeFileSync(damagedZip, Buffer.from('not a zip at all'));

    const crcEntry = `Bad ${B}.html`;
    const badCrcZip = writeZipBytes(
      buildZip([
        { name: crcEntry, content: NEW_WORKED[`Beta ${B}.html`] ?? 'x', stored: true, checksum: 7 },
      ]),
      'bad-crc.zip',
    );

    const badInnerPartZip = writeZipBytes(
      buildZip([{ name: PART, content: Buffer.from('broken inner zip'), stored: true }]),
      'bad-inner-part.zip',
    );

    const cases: [string, string][] = [
      [missing, `Cannot inspect ${missing.replace('\n', '\\u000a')}: it does not exist`],
      [txtFile, `Cannot inspect ${txtFile}: it is not a folder`],
      [zipBak, `Cannot inspect ${zipBak}: it is not a folder`],
      [
        mdFolder,
        `No Notion page found in ${mdFolder}: this is a Markdown export, export it from Notion as HTML`,
      ],
      [
        mdZip,
        `No Notion page found in ${mdZip}: this is a Markdown export, export it from Notion as HTML`,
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
      [
        badInnerPartZip,
        `Cannot inspect ${badInnerPartZip}: the file is incomplete or damaged (${PART}), download it again`,
      ],
    ];

    for (const [path, message] of cases) {
      for (const argv of [
        ['code-blocks', path],
        ['code-blocks', '--json', path],
        ['code-blocks', path, '--json'],
      ]) {
        const result = run(...argv);
        expect(result).toEqual({ exitCode: 1, stdout: '', stderr: `${message}\n` });
      }
    }
    expect(run('code-blocks', missing).stderr).toContain('\\u000a');
    expect(run('code-blocks', missing).stderr.endsWith('\n')).toBe(true);
  });
});

describe('code-blocks spawnSync parity', () => {
  const runNode = (argv: string[]) => {
    const child = spawnSync(process.execPath, [CLI_PATH, ...argv], { encoding: 'utf8' });
    return { exitCode: child.status, stdout: child.stdout, stderr: child.stderr };
  };

  it('matches runCli for folder, ZIP and part ZIP in text, JSON and failures', () => {
    expect(existsSync(CLI_PATH)).toBe(true);
    const paths = [writeFolder(NEW_WORKED), writeZip(NEW_WORKED), writePartZip(NEW_WORKED)];
    expect(run('code-blocks', paths[0] ?? '')).toEqual({
      exitCode: 0,
      stdout: WORKED_CODE_TEXT,
      stderr: '',
    });
    for (const path of paths) {
      for (const argv of [
        ['code-blocks', path],
        ['code-blocks', path, '--json'],
        ['code-blocks', '--json', path, '--json'],
      ]) {
        expect(runNode(argv)).toEqual(run(...argv));
      }
    }
    for (const argv of [
      ['code-blocks', join(newPath('none'), 'missing')],
      ['code-blocks', paths[0] ?? '', 'extra'],
      ['code-blocks', '--unknown', paths[0] ?? ''],
    ]) {
      expect(runNode(argv)).toEqual(run(...argv));
    }
  });
});

describe('usage', () => {
  it('lists code-blocks and compare-code-blocks after broken-anchors and before plan', () => {
    const text = usage();
    const lines = text.split('\n');
    const blockIndex = lines.indexOf('  notnote-import broken-anchors <export.zip>');
    expect(blockIndex).toBeGreaterThan(-1);
    expect(lines.slice(blockIndex, blockIndex + 5)).toEqual([
      '  notnote-import broken-anchors <export.zip>',
      '  notnote-import code-blocks <folder>',
      '  notnote-import code-blocks <export.zip>',
      '  notnote-import compare-code-blocks <old> <new>',
      '  notnote-import plan   --source notion --workspace <id>',
    ]);

    expect(text).toContain(
      'For compare, compare-parents, compare-layout, compare-checksums, compare-content, compare-block-types and compare-code-blocks, <old> and <new> are each a folder or a ZIP file, and the older export comes first.',
    );
    expect(text).toContain(
      `Add --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, fidelity, manifest, content, formatting, compare-block-types, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.`,
    );
    expect(text).toContain(
      'Only inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, fidelity, manifest, content, formatting, compare-block-types, broken-anchors, equations, code-blocks and compare-code-blocks work so far. The other commands follow in Phase 0/1.',
    );
    expect(text).not.toContain('compare-content and compare-block-types');
    expect(text).not.toContain('broken-anchors or equations');
    expect(text).not.toContain('broken-anchors and equations');
    expect(text).not.toContain('code-blocks is experimental');
    expect(text).not.toContain('compare-code-blocks is experimental');
    expect(text).toContain('compare-content is experimental: its name and output may change.');
    expect(text).toContain('content is experimental: its name and output may change.');

    const jsonSentence = lines.find((line) => line.startsWith('Add --json to ')) ?? '';
    const onlySentence = lines.find((line) => line.startsWith('Only ')) ?? '';
    for (const sentence of [jsonSentence, onlySentence]) {
      expect(sentence).toContain('code-blocks');
      expect(sentence).toContain('compare-code-blocks');
      expect(sentence).not.toContain('plan');
      expect(sentence).not.toContain('extract');
      expect(sentence).not.toContain('verify  --job');
    }

    expect(run('--help')).toEqual({ exitCode: 0, stdout: `${usage()}\n`, stderr: '' });
  });
});
