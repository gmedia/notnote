import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

type CommandName =
  | 'compare'
  | 'compare-parents'
  | 'compare-layout'
  | 'compare-checksums'
  | 'compare-manifest'
  | 'compare-content'
  | 'compare-block-types';

interface CommandSpec {
  readonly name: CommandName;
  readonly clean: Files;
  readonly differing: Files;
  readonly unreadableRelFile: string;
}

type Shape = 'folder' | 'ZIP';
type ContainerKind = Shape | 'json';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const PLAN_ID = '11112222333344445555666677778888';
const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const PART = 'Export-1-Part-1.zip';
const HOME_FILE = `Home ${HOME_ID}.html`;
const PLAN_FILE = `Plan ${PLAN_ID}.html`;
const TASKS_FILE = `Tasks ${TASKS_ID}.csv`;
const PHOTO_FILE = 'Home/photo.png';
const SHAPES: readonly Shape[] = ['folder', 'ZIP'];

function pageHtml(title: string, inner: string): string {
  return `<html><head><title>${title}</title></head><body><div class="page-body">${inner}</div></body></html>`;
}

const BASE_PAGE = pageHtml('Home', `<p id="${U1}">alpha</p><p id="${U2}">beta</p>`);
const BASE_FILES: Files = {
  [HOME_FILE]: BASE_PAGE,
  [TASKS_FILE]: 'Name,Status\nOne,Open\n',
  [PHOTO_FILE]: 'photo-bytes-v1',
};

const MOVE_OLD: Files = {
  [HOME_FILE]: pageHtml('Home', ''),
  [PLAN_FILE]: pageHtml('Plan', ''),
};

const MOVE_NEW: Files = {
  [HOME_FILE]: pageHtml('Home', ''),
  [`Home ${HOME_ID}/${PLAN_FILE}`]: pageHtml('Plan', ''),
};

const COMMAND_SPECS: CommandSpec[] = [
  {
    name: 'compare',
    clean: BASE_FILES,
    differing: {
      ...BASE_FILES,
      [HOME_FILE]: pageHtml('Home', `<p id="${U1}">gamma</p><p id="${U2}">beta</p>`),
    },
    unreadableRelFile: HOME_FILE,
  },
  {
    name: 'compare-parents',
    clean: MOVE_OLD,
    differing: MOVE_NEW,
    unreadableRelFile: HOME_FILE,
  },
  {
    name: 'compare-layout',
    clean: BASE_FILES,
    differing: { ...BASE_FILES, [TASKS_FILE]: 'Name,Priority\nOne,High\n' },
    unreadableRelFile: TASKS_FILE,
  },
  {
    name: 'compare-checksums',
    clean: BASE_FILES,
    differing: { ...BASE_FILES, [PHOTO_FILE]: 'photo-bytes-v2' },
    unreadableRelFile: PHOTO_FILE,
  },
  {
    name: 'compare-manifest',
    clean: BASE_FILES,
    differing: {
      ...BASE_FILES,
      [HOME_FILE]: pageHtml('Home', `<p id="${U1}">changed</p><p id="${U2}">beta</p>`),
    },
    unreadableRelFile: HOME_FILE,
  },
  {
    name: 'compare-content',
    clean: BASE_FILES,
    differing: {
      ...BASE_FILES,
      [HOME_FILE]: pageHtml('Home', `<p id="${U1}">rewritten</p><p id="${U2}">beta</p>`),
    },
    unreadableRelFile: HOME_FILE,
  },
  {
    name: 'compare-block-types',
    clean: BASE_FILES,
    differing: {
      ...BASE_FILES,
      [HOME_FILE]: pageHtml('Home', `<h1 id="${U1}">alpha</h1><p id="${U2}">beta</p>`),
    },
    unreadableRelFile: HOME_FILE,
  },
];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-check-'));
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

function writeZipFiles(files: Files): string {
  const file = newPath('export.zip');
  writeFileSync(file, buildZip(entriesOf(files)));
  return file;
}

function writePartZipFiles(files: Files): string {
  const entries: ZipEntry[] = [{ name: PART, content: buildZip(entriesOf(files)), stored: true }];
  const file = newPath('part-export.zip');
  writeFileSync(file, buildZip(entries));
  return file;
}

function writeContainer(files: Files, shape: Shape): string {
  return shape === 'folder' ? writeFolder(files) : writeZipFiles(files);
}

function writeTextFile(content: string, name: string): string {
  const file = newPath(name);
  writeFileSync(file, content);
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

function writeManifestJson(source: Files | string): string {
  const folder = typeof source === 'string' ? source : writeFolder(source);
  const result = run('manifest', folder, '--json');
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe('');
  return writeTextFile(result.stdout, 'manifest.json');
}

describe('--check exit codes and report identity', () => {
  it.each(COMMAND_SPECS)('$name returns 0 clean and 2 differing with identical reports', (spec) => {
    for (const shape of SHAPES) {
      const cleanOld = writeContainer(spec.clean, shape);
      const cleanNew = writeContainer(spec.clean, shape);
      const plainClean = run(spec.name, cleanOld, cleanNew);
      expect(plainClean.exitCode).toBe(0);
      expect(plainClean.stderr).toBe('');

      const checkClean = run(spec.name, cleanOld, cleanNew, '--check');
      expect(checkClean.exitCode).toBe(0);
      expect(checkClean).toEqual({ ...plainClean, exitCode: 0 });

      const plainCleanJson = run(spec.name, cleanOld, cleanNew, '--json');
      const checkCleanJson = run(spec.name, '--check', '--json', cleanOld, cleanNew);
      expect(plainCleanJson.exitCode).toBe(0);
      expect(checkCleanJson).toEqual(plainCleanJson);
      expect(checkCleanJson.exitCode).toBe(0);
      expect(JSON.parse(checkCleanJson.stdout)).toBeTruthy();

      const diffOld = writeContainer(spec.clean, shape);
      const diffNew = writeContainer(spec.differing, shape);
      const defaultText = run(spec.name, diffOld, diffNew);
      expect(defaultText.exitCode).toBe(0);
      expect(defaultText.stderr).toBe('');
      expect(defaultText.stdout).not.toBe('');

      const defaultJson = run(spec.name, diffOld, diffNew, '--json');
      expect(defaultJson.exitCode).toBe(0);
      expect(defaultJson.stderr).toBe('');

      const checkText = run(spec.name, '--check', diffOld, diffNew);
      expect(checkText.exitCode).toBe(2);
      expect(checkText.stderr).toBe('');
      expect(checkText.stdout).toBe(defaultText.stdout);

      const checkJson = run(spec.name, diffOld, '--json', diffNew, '--check');
      expect(checkJson.exitCode).toBe(2);
      expect(checkJson.stderr).toBe('');
      expect(checkJson.stdout).toBe(defaultJson.stdout);
      expect(JSON.parse(checkJson.stdout)).toEqual(JSON.parse(defaultJson.stdout));
    }
  });

  it('works with part ZIP containers too', () => {
    for (const spec of COMMAND_SPECS) {
      expect(
        run(spec.name, writePartZipFiles(spec.clean), writePartZipFiles(spec.clean), '--check')
          .exitCode,
      ).toBe(0);
      expect(
        run(spec.name, writePartZipFiles(spec.clean), writePartZipFiles(spec.differing), '--check')
          .exitCode,
      ).toBe(2);
    }
  });

  it('compare catches added-only, removed-only, and changed-only pages with --check', () => {
    const twoPages: Files = {
      [HOME_FILE]: BASE_PAGE,
      [PLAN_FILE]: pageHtml('Plan', '<p>plan</p>'),
    };
    const onePage: Files = { [HOME_FILE]: BASE_PAGE };
    const cases: [Files, Files][] = [
      [onePage, twoPages],
      [twoPages, onePage],
      [{ ...twoPages, [PLAN_FILE]: pageHtml('Plan', '<p>updated</p>') }, twoPages],
    ];
    for (const [oldFiles, newFiles] of cases) {
      const oldDir = writeFolder(oldFiles);
      const newDir = writeFolder(newFiles);
      const plain = run('compare', oldDir, newDir);
      expect(plain.exitCode).toBe(0);
      expect(run('compare', oldDir, newDir, '--check')).toEqual({ ...plain, exitCode: 2 });
    }
  });

  it('compare-checksums catches added-only, removed-only, and changed-only attachments with --check', () => {
    const oldFiles: Files = { [HOME_FILE]: BASE_PAGE, [PHOTO_FILE]: 'a', 'Home/old.png': 'old' };
    const baseOnly: Files = { [HOME_FILE]: BASE_PAGE, [PHOTO_FILE]: 'a' };
    const addedFiles: Files = { ...baseOnly, 'Home/new.png': 'new' };
    const changedFiles: Files = { ...baseOnly, [PHOTO_FILE]: 'b' };
    const cases: [Files, Files][] = [
      [baseOnly, addedFiles],
      [oldFiles, baseOnly],
      [baseOnly, changedFiles],
    ];
    for (const [oldSide, newSide] of cases) {
      const oldDir = writeFolder(oldSide);
      const newDir = writeFolder(newSide);
      const plain = run('compare-checksums', oldDir, newDir);
      expect(plain.exitCode).toBe(0);
      const checked = run('compare-checksums', oldDir, newDir, '--check');
      expect(checked.exitCode).toBe(2);
      expect(checked.stdout).toBe(plain.stdout);
      expect(checked.stderr).toBe('');
    }
  });

  it('compare-manifest distinguishes pages-only and databases-only changes from .json inputs', () => {
    const pagesOnlyOld = writeManifestJson({ [HOME_FILE]: BASE_PAGE });
    const pagesOnlyNew = writeManifestJson({
      [HOME_FILE]: pageHtml('Home', `<p id="${U1}">other</p>`),
    });
    const pagesCheck = run('compare-manifest', pagesOnlyOld, pagesOnlyNew, '--check', '--json');
    expect(pagesCheck.exitCode).toBe(2);
    const pagesParsed: { pages: unknown[]; databases: unknown[] } = JSON.parse(pagesCheck.stdout);
    expect(pagesParsed.pages.length).toBeGreaterThan(0);
    expect(pagesParsed.databases).toEqual([]);
    expect(run('compare-manifest', pagesOnlyOld, pagesOnlyNew).exitCode).toBe(0);

    const dbOldFiles: Files = { [HOME_FILE]: BASE_PAGE, [TASKS_FILE]: 'Name\n' };
    const dbNewFiles: Files = { [HOME_FILE]: BASE_PAGE, [TASKS_FILE]: 'Name,Status\n' };
    const dbOld = writeManifestJson(dbOldFiles);
    const dbNew = writeManifestJson(dbNewFiles);
    const dbPlain = run('compare-manifest', dbOld, dbNew);
    expect(dbPlain.exitCode).toBe(0);
    const dbCheck = run('compare-manifest', dbOld, dbNew, '--check');
    expect(dbCheck.exitCode).toBe(2);
    expect(dbCheck.stdout).toBe(dbPlain.stdout);
    const dbParsed: { pages: unknown[]; databases: unknown[] } = JSON.parse(
      run('compare-manifest', dbOld, dbNew, '--json').stdout,
    );
    expect(dbParsed.pages).toEqual([]);
    expect(dbParsed.databases).toHaveLength(1);
  });

  it('compare-layout catches a pure property reorder with properties: [] in the report', () => {
    const oldFiles: Files = { [HOME_FILE]: BASE_PAGE, [TASKS_FILE]: 'A,B\n1,2\n' };
    const newFiles: Files = { [HOME_FILE]: BASE_PAGE, [TASKS_FILE]: 'B,A\n2,1\n' };
    const oldDir = writeFolder(oldFiles);
    const newDir = writeFolder(newFiles);
    const plain = run('compare-layout', oldDir, newDir);
    expect(plain.exitCode).toBe(0);
    const checked = run('compare-layout', oldDir, newDir, '--check');
    expect(checked.exitCode).toBe(2);
    expect(checked.stdout).toBe(plain.stdout);
    expect(checked.stdout).toContain('Properties reordered');
    const jsonChecked = run('compare-layout', oldDir, newDir, '--check', '--json');
    expect(jsonChecked.exitCode).toBe(2);
    const parsed: { databases: { properties: unknown[]; reordered: boolean }[] } = JSON.parse(
      jsonChecked.stdout,
    );
    expect(parsed.databases).toHaveLength(1);
    expect(parsed.databases[0]?.reordered).toBe(true);
    expect(parsed.databases[0]?.properties).toEqual([]);
  });

  it('compare-content catches a pure block reorder with Content reordered in the report', () => {
    const oldFiles: Files = {
      [HOME_FILE]: pageHtml('Home', `<p id="${U1}">alpha</p><p id="${U2}">beta</p>`),
    };
    const newFiles: Files = {
      [HOME_FILE]: pageHtml('Home', `<p id="${U2}">beta</p><p id="${U1}">alpha</p>`),
    };
    const oldDir = writeFolder(oldFiles);
    const newDir = writeFolder(newFiles);
    const plain = run('compare-content', oldDir, newDir);
    expect(plain.exitCode).toBe(0);
    const checked = run('compare-content', oldDir, '--check', newDir);
    expect(checked.exitCode).toBe(2);
    expect(checked.stdout).toBe(plain.stdout);
    expect(checked.stdout).toContain('Content reordered');
  });

  it('compare-manifest accepts .json, folder, and ZIP combinations interchangeably', () => {
    const cleanContainers: Record<ContainerKind, string> = {
      folder: writeFolder(BASE_FILES),
      ZIP: writeZipFiles(BASE_FILES),
      json: writeManifestJson(BASE_FILES),
    };
    const diffFiles = COMMAND_SPECS.find((spec) => spec.name === 'compare-manifest')?.differing;
    if (!diffFiles) {
      throw new Error('missing compare-manifest spec');
    }
    const diffContainers: Record<ContainerKind, string> = {
      folder: writeFolder(diffFiles),
      ZIP: writeZipFiles(diffFiles),
      json: writeManifestJson(diffFiles),
    };
    const combinations: [ContainerKind, ContainerKind][] = [
      ['json', 'json'],
      ['folder', 'json'],
      ['json', 'ZIP'],
      ['ZIP', 'json'],
      ['folder', 'ZIP'],
    ];
    for (const [oldKind, newKind] of combinations) {
      const cleanOld = cleanContainers[oldKind];
      const cleanNew = cleanContainers[newKind];
      const cleanPlain = run('compare-manifest', cleanOld, cleanNew);
      expect(cleanPlain.exitCode).toBe(0);
      expect(run('compare-manifest', cleanOld, cleanNew, '--check')).toEqual(cleanPlain);

      const diffOld = cleanContainers[oldKind];
      const diffNew = diffContainers[newKind];
      const diffPlain = run('compare-manifest', diffOld, diffNew);
      expect(diffPlain.exitCode).toBe(0);
      const diffChecked = run('compare-manifest', '--check', diffOld, diffNew);
      expect(diffChecked).toEqual({ ...diffPlain, exitCode: 2 });

      const diffJsonPlain = run('compare-manifest', diffOld, diffNew, '--json');
      const diffJsonChecked = run('compare-manifest', '--json', diffOld, diffNew, '--check');
      expect(diffJsonPlain.exitCode).toBe(0);
      expect(diffJsonChecked).toEqual({ ...diffJsonPlain, exitCode: 2 });
    }
  });
});

describe('flag positions, repetitions, and --json combinations', () => {
  it.each(COMMAND_SPECS)('$name accepts --check and --json anywhere and repeatedly', (spec) => {
    for (const shape of SHAPES) {
      for (const newFiles of [spec.clean, spec.differing]) {
        const oldPath = writeContainer(spec.clean, shape);
        const newPathValue = writeContainer(newFiles, shape);
        const baselineText = run(spec.name, oldPath, newPathValue);
        const baselineJson = run(spec.name, oldPath, newPathValue, '--json');
        expect(baselineText.exitCode).toBe(0);
        expect(baselineJson.exitCode).toBe(0);
        const expectedExit = newFiles === spec.differing ? 2 : 0;

        const textArgv: string[][] = [
          ['--check', oldPath, newPathValue],
          [oldPath, '--check', newPathValue],
          [oldPath, newPathValue, '--check'],
          ['--check', '--check', oldPath, '--check', newPathValue, '--check'],
          [oldPath, '--check', newPathValue, '--check', '--check'],
        ];
        for (const argv of textArgv) {
          expect(run(spec.name, ...argv)).toEqual({
            exitCode: expectedExit,
            stdout: baselineText.stdout,
            stderr: '',
          });
        }

        const jsonArgv: string[][] = [
          ['--json', '--check', oldPath, newPathValue],
          ['--check', '--json', oldPath, newPathValue],
          [oldPath, '--check', '--json', newPathValue],
          [oldPath, '--json', newPathValue, '--check'],
          [oldPath, newPathValue, '--json', '--check', '--json', '--check'],
          ['--check', oldPath, '--json', newPathValue, '--check'],
        ];
        for (const argv of jsonArgv) {
          expect(run(spec.name, ...argv)).toEqual({
            exitCode: expectedExit,
            stdout: baselineJson.stdout,
            stderr: '',
          });
        }

        const frozen = Object.freeze([spec.name, '--check', oldPath, newPathValue]);
        let stdout = '';
        let stderr = '';
        const exitCode = runCli(frozen, {
          stdout: { write: (text) => (stdout += text) },
          stderr: { write: (text) => (stderr += text) },
        });
        expect({ exitCode, stdout, stderr }).toEqual({
          exitCode: expectedExit,
          stdout: baselineText.stdout,
          stderr: '',
        });
        expect(frozen).toEqual([spec.name, '--check', oldPath, newPathValue]);
      }
    }
  });
});

describe('argument errors with --check', () => {
  const BAD_ARGUMENTS: string[][] = [
    [],
    ['--check'],
    ['--json', '--check'],
    ['a', '--check'],
    ['--check', 'a'],
    ['a', 'b', 'c'],
    ['a', 'b', '--check', 'c'],
    ['a', 'b', 'c', '--check'],
    ['', 'b'],
    ['a', ''],
    ['', 'b', '--check'],
    ['a', '', '--check'],
    ['--exit-code', 'a', 'b'],
    ['a', '--exit-code', 'b'],
    ['a', 'b', '--exit-code'],
    ['--check', 'a', 'b', '--exit-code'],
    ['--check=true', 'a', 'b'],
    ['a', '--check=true', 'b'],
    ['a', 'b', '--check=true'],
    ['a', 'b', '--check', '--check=true'],
    ['--jsn', 'a', 'b'],
    ['--jsn', 'a', 'b', '--check'],
    ['--', 'a', 'b'],
    ['a', 'b', '--'],
    ['--help', 'a', 'b'],
    ['a', 'b', '--help'],
  ];

  it.each(COMMAND_SPECS)('$name exits 1 with empty stdout and usage on bad arguments', (spec) => {
    const expected = { exitCode: 1, stdout: '', stderr: `${usage()}\n` };
    for (const args of BAD_ARGUMENTS) {
      expect(run(spec.name, ...args)).toEqual(expected);
      expect(run(spec.name, '--json', ...args, '--json')).toEqual(expected);
    }
  });

  it('--check before the subcommand is an unknown command error', () => {
    for (const spec of COMMAND_SPECS) {
      expect(run('--check', spec.name, 'a', 'b')).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `Unknown command: --check\n\n${usage()}\n`,
      });
    }
  });
});

describe('read and input errors with --check', () => {
  it.each(COMMAND_SPECS)('$name exits 1 on bad export paths regardless of --check', (spec) => {
    const goodFolder = writeFolder(spec.clean);
    const goodZip = writeZipFiles(spec.clean);
    const missingNewline = join(newPath('parent'), 'missing\nexport');
    const emptyFolder = writeFolder({});
    const markdownFolder = writeFolder({ [`Home ${HOME_ID}.md`]: '# Home\n' });
    const textFile = writeTextFile('plain text', 'export.txt');
    const truncatedZip = writeTextFile('', 'broken.zip');
    writeFileSync(truncatedZip, buildZip(entriesOf(spec.clean)).subarray(0, -1));

    const badInputs = [
      { path: missingNewline, pattern: /does not exist\n$/ },
      { path: emptyFolder, pattern: /No Notion page found/ },
      { path: markdownFolder, pattern: /Markdown export/ },
      { path: textFile, pattern: /it is not a folder/ },
      { path: truncatedZip, pattern: /incomplete or damaged/ },
    ];

    for (const { path: bad, pattern } of badInputs) {
      for (const args of [
        [bad, goodFolder],
        [goodFolder, bad],
        [bad, goodZip],
        [goodZip, bad],
      ]) {
        const plain = run(spec.name, ...args);
        expect(plain.exitCode).toBe(1);
        expect(plain.stdout).toBe('');
        expect(plain.stderr).toMatch(pattern);
        expect(plain.stderr).not.toBe(`${usage()}\n`);
        if (bad.includes('\n')) {
          expect(plain.stderr).toContain('\\u000a');
          expect(plain.stderr.slice(0, -1)).not.toContain('\n');
        }
        for (const variant of [
          [...args, '--check'],
          [...args, '--check', '--json'],
          [...args, '--json', '--check'],
          ['--check', ...args],
          ['--check', ...args, '--check'],
        ]) {
          expect(run(spec.name, ...variant)).toEqual(plain);
        }
      }
    }
  });

  it.each(COMMAND_SPECS)('$name exits 1 on unreadable files actually read by it', (spec) => {
    const badDir = writeFolder(spec.clean);
    chmodSync(join(badDir, spec.unreadableRelFile), 0);
    const goodDir = writeFolder(spec.clean);

    for (const args of [
      [badDir, goodDir],
      [goodDir, badDir],
    ]) {
      const plain = run(spec.name, ...args);
      expect(plain.exitCode).toBe(1);
      expect(plain.stdout).toBe('');
      expect(plain.stderr).toMatch(/EACCES\n$/);
      expect(run(spec.name, ...args, '--check')).toEqual(plain);
      expect(run(spec.name, '--check', ...args, '--json')).toEqual(plain);
    }
  });

  it('compare-manifest rejects invalid .json manifests with exit 1 on either side', () => {
    const entry = {
      title: 'Page',
      id: HOME_ID,
      sha256: 'a'.repeat(64),
    };
    const invalidContents = [
      '',
      '{',
      'not json',
      '{}',
      JSON.stringify({ pages: [{ ...entry, id: 'short', sha256: 'bad' }], databases: [] }),
      JSON.stringify({ pages: [entry, entry], databases: [] }),
    ];
    const validJson = writeManifestJson(BASE_FILES);
    const goodFolder = writeFolder(BASE_FILES);

    for (const content of invalidContents) {
      const badJson = writeTextFile(content, 'invalid.json');
      for (const args of [
        [badJson, validJson],
        [validJson, badJson],
        [badJson, goodFolder],
        [goodFolder, badJson],
      ]) {
        for (const flags of [[], ['--check'], ['--json'], ['--check', '--json']]) {
          const result = run('compare-manifest', ...flags, ...args);
          expect(result.exitCode).toBe(1);
          expect(result.stdout).toBe('');
          expect(
            result.stderr.endsWith('it is not a manifest, save one with manifest --json\n'),
          ).toBe(true);
        }
      }
    }
  });

  it('compare-manifest handles missing and unreadable .json files and empty manifests', () => {
    const missingJson = join(newPath('manifests'), 'missing.json');
    const validJson = writeManifestJson(BASE_FILES);
    const goodFolder = writeFolder(BASE_FILES);
    for (const args of [
      [missingJson, validJson],
      [validJson, missingJson],
      [missingJson, goodFolder],
    ]) {
      for (const flags of [[], ['--check'], ['--check', '--json']]) {
        const result = run('compare-manifest', ...args, ...flags);
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toMatch(/does not exist\n$/);
      }
    }

    const unreadableCopy = writeTextFile(
      run('manifest', goodFolder, '--json').stdout,
      'unreadable.json',
    );
    chmodSync(unreadableCopy, 0);
    for (const args of [
      [unreadableCopy, validJson],
      [validJson, unreadableCopy],
    ]) {
      for (const flags of [[], ['--check'], ['--check', '--json']]) {
        const result = run('compare-manifest', ...args, ...flags);
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toMatch(/EACCES\n$/);
      }
    }

    const emptyJson = writeTextFile(JSON.stringify({ pages: [], databases: [] }), 'empty.json');
    const cleanPlain = run('compare-manifest', emptyJson, emptyJson);
    expect(cleanPlain.exitCode).toBe(0);
    expect(run('compare-manifest', emptyJson, emptyJson, '--check')).toEqual(cleanPlain);

    const nonEmpty = writeManifestJson(BASE_FILES);
    for (const [oldSide, newSide] of [
      [nonEmpty, emptyJson],
      [emptyJson, nonEmpty],
    ]) {
      const plain = run('compare-manifest', oldSide, newSide);
      expect(plain.exitCode).toBe(0);
      const checked = run('compare-manifest', oldSide, newSide, '--check');
      expect(checked).toEqual({ ...plain, exitCode: 2 });
    }
  });

  it('rejects a valid manifest .json on the other six compare commands', () => {
    const manifestJson = writeManifestJson(BASE_FILES);
    const folder = writeFolder(BASE_FILES);
    for (const spec of COMMAND_SPECS) {
      if (spec.name === 'compare-manifest') {
        continue;
      }
      for (const args of [
        [manifestJson, manifestJson],
        [folder, manifestJson],
        [manifestJson, folder],
      ]) {
        for (const flags of [[], ['--check'], ['--check', '--json']]) {
          const result = run(spec.name, ...args, ...flags);
          expect(result.exitCode).toBe(1);
          expect(result.stdout).toBe('');
          expect(result.stderr).not.toBe('');
          expect(result.stderr).not.toBe(`${usage()}\n`);
        }
      }
    }
  });
});

describe('per-command blind spots and negative controls', () => {
  it('distinguishes tag-only and inline formatting changes by command semantics', () => {
    const oldTag: Files = { [HOME_FILE]: pageHtml('Home', `<p id="${U1}">same</p>`) };
    const newTag: Files = { [HOME_FILE]: pageHtml('Home', `<h1 id="${U1}">same</h1>`) };
    const oldDir = writeFolder(oldTag);
    const newDir = writeFolder(newTag);

    for (const command of ['compare-block-types', 'compare', 'compare-content'] as const) {
      expect(run(command, oldDir, newDir).exitCode).toBe(0);
    }
    expect(run('compare-block-types', oldDir, newDir, '--check').exitCode).toBe(2);
    expect(run('compare', oldDir, newDir, '--check').exitCode).toBe(0);
    expect(run('compare-content', oldDir, newDir, '--check').exitCode).toBe(0);

    const oldInline = writeFolder({ [HOME_FILE]: pageHtml('Home', `<p id="${U1}">same</p>`) });
    const newInline = writeFolder({
      [HOME_FILE]: pageHtml('Home', `<p id="${U1}"><strong>same</strong></p>`),
    });
    for (const command of ['compare', 'compare-content', 'compare-block-types'] as const) {
      expect(run(command, oldInline, newInline, '--check').exitCode).toBe(0);
      expect(run(command, oldInline, newInline).exitCode).toBe(0);
    }
  });

  it('compare-parents catches a pure parent move with Added 0 and Removed 0', () => {
    const oldDir = writeFolder(MOVE_OLD);
    const newDir = writeFolder(MOVE_NEW);
    const plain = run('compare-parents', oldDir, newDir);
    expect(plain.exitCode).toBe(0);
    expect(plain.stdout).toMatch(/Added:\s+0/);
    expect(plain.stdout).toMatch(/Removed:\s+0/);
    const checked = run('compare-parents', oldDir, newDir, '--check');
    expect(checked).toEqual({ ...plain, exitCode: 2 });
  });
});

describe('boundary guards', () => {
  // Migrated from 'keeps compare-code-blocks unwired' (added by commit 10435e4 while wiring
  // belonged to a follow-up): compare-code-blocks is now a wired command, so its boundary
  // cases assert wired bad-argument and missing-path errors while still rejecting --check.
  it('rejects bad arguments and --check on wired compare-code-blocks', () => {
    const usageExpected = {
      exitCode: 1,
      stdout: '',
      stderr: `${usage()}\n`,
    };
    expect(run('compare-code-blocks')).toEqual(usageExpected);
    expect(run('compare-code-blocks', 'a', 'b')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'Cannot inspect a: it does not exist\n',
    });
    expect(run('compare-code-blocks', '--check', 'a', 'b', '--json')).toEqual(usageExpected);
  });

  it('keeps --check rejected on commands outside the seven compare commands', () => {
    const folder = writeFolder(BASE_FILES);
    expect(run('pages', folder, '--check')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `${usage()}\n`,
    });
    expect(run('manifest', folder, '--json', '--check')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `${usage()}\n`,
    });
    expect(run('inspect', folder, '--check')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `${usage()}\n`,
    });
    expect(run('verify-checksums', folder, 'checksums.txt', '--check')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `${usage()}\n`,
    });
  });

  it.each(COMMAND_SPECS)('$name rejects unknown flags even alongside --check', (spec) => {
    const oldDir = writeFolder(spec.clean);
    const newDir = writeFolder(spec.clean);
    for (const flag of ['--quiet', '--strict', '--exit-code', '--check=true']) {
      for (const args of [
        [oldDir, newDir, flag],
        ['--check', oldDir, newDir, flag],
        ['--json', oldDir, flag, newDir, '--check'],
      ]) {
        expect(run(spec.name, ...args)).toEqual({
          exitCode: 1,
          stdout: '',
          stderr: `${usage()}\n`,
        });
      }
    }
    for (const args of [
      [oldDir, newDir, '-c'],
      ['--check', oldDir, newDir, '-c'],
      ['-c', oldDir, newDir],
    ]) {
      const result = run(spec.name, ...args);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe('');
    }
  });

  it('escapes control characters in text while --check exits 2 and round-trips JSON', () => {
    const weirdTitle = 'Bad\u0007\u000a\u001bTitle';
    const oldDir = writeFolder({ [HOME_FILE]: pageHtml(weirdTitle, `<p id="${U1}">a</p>`) });
    const newDir = writeFolder({ [HOME_FILE]: pageHtml(weirdTitle, `<h1 id="${U1}">a</h1>`) });

    const text = run('compare-block-types', oldDir, newDir, '--check');
    expect(text.exitCode).toBe(2);
    expect(text.stderr).toBe('');
    expect(text.stdout).toContain('Bad\\u0007\\u000a\\u001bTitle');
    expect(text.stdout).not.toContain('\u0007');
    expect(text.stdout).not.toContain('\u001b');
    expect(text.stdout).toBe(run('compare-block-types', oldDir, newDir).stdout);

    const json = run('compare-block-types', '--check', oldDir, newDir, '--json');
    expect(json.exitCode).toBe(2);
    expect(/[\u007f-\u009f]/.test(json.stdout)).toBe(false);
    const parsed: { pages: { title: string }[] } = JSON.parse(json.stdout);
    expect(parsed.pages[0]?.title).toBe(weirdTitle);
    expect(json.stdout).toBe(run('compare-block-types', oldDir, newDir, '--json').stdout);
  });
});
