import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const CHILD_ID = '99998888777766665555444433332222';
const GONE_ID = 'fedcba9876543210fedcba9876543210';
const GONE_ID_WITH_DASHES = 'fedcba98-7654-3210-fedc-ba9876543210';
const HOME = `Home ${HOME_ID}.html`;
const TIME_LIMIT_MS = 2_000;

type Files = Readonly<Record<string, string>>;

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function writeExport(files: Files): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-inspect-'));
  cleanups.push(() => rmSync(parent, { recursive: true }));
  const folder = join(parent, 'export');
  mkdirSync(folder);
  for (const [name, content] of Object.entries(files)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return folder;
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

function inspect(files: Files) {
  return run('inspect', writeExport(files));
}

function totals(pages: number, databases: number, attachments: number, links: string): string {
  return [
    `Pages:        ${pages} (including database rows)`,
    `Databases:    ${databases}`,
    `Attachments:  ${attachments}`,
    `Local links:  ${links}`,
    '',
  ].join('\n');
}

function found(stdout: string) {
  return { exitCode: 0, stdout, stderr: '' };
}

function missing(lines: readonly string[], stdout: string) {
  return {
    exitCode: 2,
    stdout: [...lines.map((line) => `Missing: ${line}`), '', stdout].join('\n'),
    stderr: '',
  };
}

function expiring(lines: readonly string[], stdout: string) {
  return {
    exitCode: 2,
    stdout: [
      ...lines.map((line) => `Expiring: ${line}`),
      '',
      `${stdout}Expiring:     ${lines.length} (links to Notion's file servers)`,
      '',
    ].join('\n'),
    stderr: '',
  };
}

function outside(lines: readonly string[], stdout: string) {
  return {
    exitCode: 2,
    stdout: [
      ...lines.map((line) => `Outside: ${line}`),
      '',
      `${stdout}Outside:      ${lines.length} (links to Notion pages that are not in this folder)`,
      '',
    ].join('\n'),
    stderr: '',
  };
}

function failure(message: string) {
  return { exitCode: 1, stdout: '', stderr: `${message}\n` };
}

describe('totals', () => {
  it('prints exactly four lines and nothing else when no linked file is missing', () => {
    const result = inspect({
      [HOME]: `<a href="Home/Tasks%20${TASKS_ID}.csv">Tasks</a>
        <a href="Home/Child%20${CHILD_ID}.html">Child</a>
        <img src="Home/1.png"><img src="Home/2.png">`,
      [`Home/Tasks ${TASKS_ID}.csv`]: 'Name\n',
      [`Home/Child ${CHILD_ID}.html`]: '<img src="3.png">',
      'Home/1.png': '',
      'Home/2.png': '',
      'Home/3.png': '',
      'Home/4.pdf': '',
      'Home/5.pdf': '',
    });

    expect(result).toEqual({
      exitCode: 0,
      stdout:
        'Pages:        2 (including database rows)\n' +
        'Databases:    1\n' +
        'Attachments:  5\n' +
        'Local links:  5, 0 missing\n',
      stderr: '',
    });
  });
});

describe('pages, databases and attachments', () => {
  it('counts a database once and its own page not at all', () => {
    const result = inspect({
      [HOME]: '',
      [`Tasks ${TASKS_ID}.csv`]: '',
      [`Tasks ${TASKS_ID}_all.csv`]: '',
      [`Tasks ${TASKS_ID}.html`]: '',
    });

    expect(result).toEqual(found(totals(1, 1, 0, '0, 0 missing')));
  });

  it('recognises a database by its _all.csv alone, and in another folder', () => {
    const result = inspect({
      [HOME]: '',
      [`one/Tasks ${TASKS_ID}_all.csv`]: '',
      [`two/Tasks ${TASKS_ID}.html`]: '',
    });

    expect(result).toEqual(found(totals(1, 1, 0, '0, 0 missing')));
  });

  it('accepts an export whose only page file belongs to a database', () => {
    const result = inspect({
      [`Tasks ${TASKS_ID}.csv`]: '',
      [`Tasks ${TASKS_ID}.html`]: '',
    });

    expect(result).toEqual(found(totals(0, 1, 0, '0, 0 missing')));
  });

  it('matches ids and extensions in any letter case', () => {
    const result = inspect({
      [`Home ${HOME_ID.toUpperCase()}.HTML`]: '',
      [`Tasks ${TASKS_ID.toUpperCase()}.CSV`]: '',
      [`Tasks ${TASKS_ID}_all.Csv`]: '',
      [`Tasks ${TASKS_ID}.Html`]: '',
      'Export-1-Part-1.ZIP': '',
    });

    expect(result).toEqual(found(totals(1, 1, 0, '0, 0 missing')));
  });

  it('counts every other file as an attachment', () => {
    const result = inspect({
      [HOME]: '',
      'upload.html': '<img src="not-read.png">',
      'data.csv': '',
      'old.zip': '',
      'export-1-part-1.zip': '',
      [`${CHILD_ID}.html`]: '',
      [`Short ${CHILD_ID.slice(1)}.html`]: '',
      [`Tasks ${TASKS_ID}_copy.csv`]: '',
    });

    expect(result).toEqual(found(totals(1, 0, 7, '0, 0 missing')));
  });

  it('never counts system files and part files, but finds them when they are linked', () => {
    const result = inspect({
      [HOME]: '<a href="Export-1-Part-2.zip">part</a>',
      '.DS_Store': '',
      'Home/Thumbs.db': '',
      'Export-1-Part-1.zip': '',
      'Export-1-Part-2.zip': '',
      [`__MACOSX/Home/Child ${CHILD_ID}.html`]: '<img src="not-read.png">',
      [`Home/__MACOSX/Tasks ${TASKS_ID}.csv`]: '',
      '__MACOSX/a.png': '',
    });

    expect(result).toEqual(found(totals(1, 0, 0, '1, 0 missing')));
  });

  it('counts an upload that is named like a part, but not the parts at the top level', () => {
    const result = inspect({
      [HOME]: '<a href="Export-1-Part-1.zip">part</a>',
      'Export-1-Part-1.zip': '',
      'Export-1-Part-2.ZIP': '',
      'Home/Export-2-Part-1.zip': '',
    });

    expect(result).toEqual(found(totals(1, 0, 1, '1, 0 missing')));
  });
});

describe('sitemap', () => {
  it('checks the links of index.html next to a topmost page, and does not count it', () => {
    const result = inspect({
      'index.html': `<a href="${HOME}">Home</a><a href="Gone ${CHILD_ID}.html">Gone</a>`,
      [HOME]: '',
    });

    expect(result).toEqual(
      missing([`index.html -> Gone ${CHILD_ID}.html`], totals(1, 0, 0, '2, 1 missing')),
    );
  });

  it('recognises the sitemap next to a topmost database', () => {
    const result = inspect({
      'part/index.html': '<a href="gone.png">Gone</a>',
      [`part/Tasks ${TASKS_ID}.csv`]: '',
      [`part/Tasks/Row ${CHILD_ID}.html`]: '',
    });

    expect(result).toEqual(
      missing(['part/index.html -> part/gone.png'], totals(1, 1, 0, '1, 1 missing')),
    );
  });

  it('counts any other index.html as an attachment and does not read it', () => {
    const upload = '<img src="not-read.png">';
    const result = inspect({
      [HOME]: '',
      'Home/index.html': upload,
      [`Home/Child ${CHILD_ID}.html`]: '',
      'files/index.html': upload,
    });

    expect(result).toEqual(found(totals(2, 0, 2, '0, 0 missing')));
  });

  it('reads the page of a database', () => {
    const result = inspect({
      [`Tasks ${TASKS_ID}.csv`]: '',
      [`Tasks ${TASKS_ID}.html`]: '<img src="gone.png">',
    });

    expect(result).toEqual(
      missing([`Tasks ${TASKS_ID}.html -> gone.png`], totals(0, 1, 0, '1, 1 missing')),
    );
  });
});

describe('local links', () => {
  it.each([
    ['double quotes', '<a href="gone.png">'],
    ['single quotes', "<a href='gone.png'>"],
    ['no quotes', '<img src=gone.png>'],
    ['upper case', '<IMG SRC="gone.png">'],
    ['spaces around the equals sign', '<a href = "gone.png">'],
    ['a tag over several lines', '<a\n  class="x"\n  href\n=\n"gone.png"\n>'],
    ['a > inside an earlier value', '<a title="1 > 0" href="gone.png">'],
    ['attributes without a space between them', '<a class="x"href="gone.png">'],
    ['a self-closing tag', '<img src="gone.png"/>'],
    ['a second href, which is ignored', '<a href="gone.png" href="other.png">'],
    ['a comment before it', '<!-- <a href="other.png"> --><a href="gone.png">'],
    ['a comment that ends with --!> before it', '<!-- <a href="b.png"> --!><a href="gone.png">'],
    ['short comments before it', '<!--><!---><!----><!----!><a href="gone.png">'],
    ['a doctype before it', '<!DOCTYPE html><a href="gone.png">'],
    ['a script before it', '<script>"<a href=other.png>"</SCRIPT ><a href="gone.png">'],
    ['a lone < before it', '1 < 2 <3 <a href="gone.png">'],
  ])('finds a link with %s', (_case, html) => {
    expect(inspect({ [HOME]: html })).toEqual(
      missing([`${HOME} -> gone.png`], totals(1, 0, 0, '1, 1 missing')),
    );
  });

  it('finds href and src in the same tag', () => {
    expect(inspect({ [HOME]: '<x src="b.png" href="a.png">' })).toEqual(
      missing([`${HOME} -> a.png`, `${HOME} -> b.png`], totals(1, 0, 0, '2, 2 missing')),
    );
  });

  it.each([
    ['an empty value', '<a href=""><a href=\'\'><a href=><a href>'],
    ['an anchor', '<a href="#top">'],
    ['an encoded anchor', '<a href="&#35;top">'],
    ['a web address without a scheme', '<img src="//example.com/a.png">'],
    ['a web address', '<a href="https://example.com/a.png">'],
    ['a scheme in upper case', '<a href="HTTPS://example.com/a.png">'],
    ['a data address', '<img src="data:image/png;base64,AAAA">'],
    ['a mail address', '<a href="mailto:a@example.com">'],
    ['other attributes', '<img data-src="a.png" srcset="b.png" xlink:href="c.png">'],
    ['text', 'href="a.png" src="b.png" &lt;a href="c.png"&gt;'],
    ['an end tag', '</a href="a.png">'],
    ['a value that looks like a tag', '<a title="<a href=\'a.png\'>">'],
    ['a comment', '<!-- > <a href="a.png"> -->'],
    ['a comment that starts with !>', '<!--!><a href="a.png"> -->'],
    ['a comment that starts with -!>', '<!---!><a href="a.png"> -->'],
    ['a script', '<script>const a = \'<a href="a.png">\';</script>'],
    ['a style', '<style>/* <a href="a.png"> */</style>'],
    ['a title', '<title><a href="a.png"></title>'],
    ['a text field', '<textarea><a href="a.png"></textarea>'],
    ['a tag that never ends', '<a href="a.png"'],
    ['a value that never ends', '<a href="a.png><a href=b.png>'],
    ['a comment that never ends', '<!-- <a href="a.png">'],
    ['a script that never ends', '<script><a href="a.png">'],
  ])('does not count %s', (_case, html) => {
    const result = inspect({ [HOME]: `<img src="here.png">${html}`, 'here.png': '' });

    expect(result).toEqual(found(totals(1, 0, 1, '1, 0 missing')));
  });
});

describe('resolving a link', () => {
  it.each([
    ['a b.png', 'a b.png'],
    ['a%20b.png', 'a b.png'],
    ['100% done.png', '100% done.png'],
    ['100%25%20done.png', '100% done.png'],
    ['C# notes.png', 'C# notes.png'],
    ['why%3F%20%231.png', 'why? #1.png'],
    ['%25D0%25BA.png', '%D0%BA.png'],
    ['a.png?x=1#y', 'a.png'],
    ['Q&amp;A it&#39;s.png', "Q&A it's.png"],
    ['caf%C3%A9.png', 'cafe\u0301.png'],
    ['cafe\u0301.png', 'caf\u00e9.png'],
    ['&lt;&gt;&quot;&apos;&nbsp;.png', '<>"\'\u00a0.png'],
    ['&#x41;&#X42;&#67;.png', 'ABC.png'],
    ['&amp;lt;.png', '&lt;.png'],
    ['&copy;&amp.png', '&copy;&amp.png'],
    ['&#0;&#xD800;&#x110000;.png', '\ufffd\ufffd\ufffd.png'],
    ['100% done.png?x=1', '100% done.png'],
    ['./x/../a.png', 'a.png'],
    ['?x=1', 'other.png'],
  ])('finds the file for %s', (link, file) => {
    const html = link.includes('"') ? `<img src='${link}'>` : `<img src="${link}">`;

    expect(inspect({ [HOME]: html, [file]: '' })).toEqual(found(totals(1, 0, 1, '1, 0 missing')));
  });

  it('starts from the folder of the page', () => {
    const result = inspect({
      [`Home/Child ${CHILD_ID}.html`]: `<a href="../${HOME}">up</a><img src="a.png">`,
      [HOME]: '',
      'a.png': '',
    });

    expect(result).toEqual(
      missing([`Home/Child ${CHILD_ID}.html -> Home/a.png`], totals(2, 0, 1, '2, 1 missing')),
    );
  });

  it.each([
    ['%2525.png', '%.png', '%25.png'],
    ['A.png', 'a.png', 'A.png'],
    ['Home', 'Home/a.png', 'Home'],
  ])('does not take %s for %s', (link, file, target) => {
    expect(inspect({ [HOME]: `<img src="${link}">`, [file]: '' })).toEqual(
      missing([`${HOME} -> ${target}`], totals(1, 0, 1, '1, 1 missing')),
    );
  });
});

describe('missing files', () => {
  it('sorts by page, then target, in code unit order', () => {
    const page = (title: string) => `${title} ${CHILD_ID}.html`;
    const html = '<img src="\u00e4.png"><img src="b.png"><img src="Z.png"><img src="a.png">';
    const result = inspect({ [page('b')]: html, [page('B')]: html, [page('b/a')]: html });

    expect(result).toEqual(
      missing(
        [
          ...['Z.png', 'a.png', 'b.png', '\u00e4.png'].map((name) => `${page('B')} -> ${name}`),
          ...['Z.png', 'a.png', 'b.png', '\u00e4.png'].map((name) => `${page('b')} -> ${name}`),
          ...['Z.png', 'a.png', 'b.png', '\u00e4.png'].map((name) => `${page('b/a')} -> b/${name}`),
        ],
        totals(3, 0, 0, '12, 12 missing'),
      ),
    );
  });

  it('counts a target once per page in both numbers', () => {
    const html = `<img src="gone.png"><a href="gone.png#x">1</a><a href="./gone.png?y">2</a>
      <img src="here.png"><a href="here.png#x">3</a>`;
    const other = `Other ${CHILD_ID}.html`;
    const result = inspect({ [HOME]: html, [other]: html, 'here.png': '' });

    expect(result).toEqual(
      missing([`${HOME} -> gone.png`, `${other} -> gone.png`], totals(2, 0, 1, '4, 2 missing')),
    );
  });

  it.each([
    ['a%20b.png?x=1', 'a b.png'],
    ['100% gone.png', '100% gone.png'],
    ['caf%C3%A9.png', 'caf\u00e9.png'],
    ['cafe\u0301.png', 'caf\u00e9.png'],
  ])('prints %s as %s', (link, target) => {
    expect(inspect({ [HOME]: `<img src="${link}">` })).toEqual(
      missing([`${HOME} -> ${target}`], totals(1, 0, 0, '1, 1 missing')),
    );
  });
});

describe('expiring links', () => {
  it('prints them after the missing files, and a fifth total', () => {
    const result = inspect({
      [HOME]: `<a href="https://file.notion.so/f/f/a/b/report.pdf?signature=made-up">Report</a>
        <a href="Home/Tasks%20${TASKS_ID}.csv">Tasks</a>
        <a href="Home/Child%20${CHILD_ID}.html">Child</a>
        <img src="Home/1.png"><img src="Home/scan.png">`,
      [`Home/Tasks ${TASKS_ID}.csv`]: 'Name\n',
      [`Home/Child ${CHILD_ID}.html`]: '<img src="3.png">',
      'Home/1.png': '',
      'Home/2.png': '',
      'Home/3.png': '',
      'Home/4.pdf': '',
      'Home/5.pdf': '',
    });

    expect(result).toEqual({
      exitCode: 2,
      stdout:
        `Missing: ${HOME} -> Home/scan.png\n` +
        `Expiring: ${HOME} -> https://file.notion.so/f/f/a/b/report.pdf\n` +
        '\n' +
        'Pages:        2 (including database rows)\n' +
        'Databases:    1\n' +
        'Attachments:  5\n' +
        'Local links:  5, 1 missing\n' +
        "Expiring:     1 (links to Notion's file servers)\n",
      stderr: '',
    });
  });

  it.each([
    ['https://file.notion.so/f/f/a/b/report.pdf'],
    ['https://file.notion.com/f/f/a/b/report.pdf'],
    ['https://prod-files-secure.s3.us-west-2.amazonaws.com/a/b/image.png'],
    ['https://prod-files-secure.s3.amazonaws.com/a/b/image.png'],
    ['https://s3.us-west-2.amazonaws.com/secure.notion-static.com/a/image.png'],
    ['https://s3-us-west-2.amazonaws.com/secure.notion-static.com/a/image.png'],
  ])('names %s with and without a query', (address) => {
    const expected = expiring([`${HOME} -> ${address}`], totals(1, 0, 0, '0, 0 missing'));

    expect(inspect({ [HOME]: `<img src="${address}">` })).toEqual(expected);
    expect(inspect({ [HOME]: `<img src="${address}?signature=made-up&amp;x=1">` })).toEqual(
      expected,
    );
  });

  it('accepts the scheme and the host in any letter case', () => {
    expect(inspect({ [HOME]: '<img src="HTTPS://File.Notion.SO/A.png">' })).toEqual(
      expiring([`${HOME} -> https://file.notion.so/A.png`], totals(1, 0, 0, '0, 0 missing')),
    );
  });

  it('reads pages, database pages and the sitemap, but no comments, scripts or attachments', () => {
    const link = (name: string) => `<a href="https://file.notion.so/${name}">x</a>`;
    const result = inspect({
      'index.html': link('sitemap.pdf'),
      [HOME]: `<!-- ${link('comment.pdf')} --><script>'${link('script.pdf')}'</script>
        <x href="https://file.notion.so/href.pdf" src="https://file.notion.so/src.png">`,
      [`Tasks ${TASKS_ID}.csv`]: link('csv.pdf'),
      [`Tasks ${TASKS_ID}.html`]: link('database.pdf'),
      'upload.html': link('upload.pdf'),
    });

    expect(result).toEqual(
      expiring(
        [
          `${HOME} -> https://file.notion.so/href.pdf`,
          `${HOME} -> https://file.notion.so/src.png`,
          `Tasks ${TASKS_ID}.html -> https://file.notion.so/database.pdf`,
          'index.html -> https://file.notion.so/sitemap.pdf',
        ],
        totals(1, 1, 1, '0, 0 missing'),
      ),
    );
  });

  it('decodes entities before it looks at the address', () => {
    expect(inspect({ [HOME]: '<img src="https&#58;//file.notion.so/a&amp;b.png">' })).toEqual(
      expiring([`${HOME} -> https://file.notion.so/a&b.png`], totals(1, 0, 0, '0, 0 missing')),
    );
  });

  it('prints no user name, password, query or fragment, and each address once per page', () => {
    const html = `<img src="https://me:made-up@file.notion.so/a.png?signature=made-up#x">
      <img src="https://file.notion.so/a.png?signature=made-up-2">
      <a href="https://file.notion.so/a.png#y">1</a><a href="https://file.notion.so/a.png">2</a>`;

    expect(inspect({ [HOME]: html })).toEqual(
      expiring([`${HOME} -> https://file.notion.so/a.png`], totals(1, 0, 0, '0, 0 missing')),
    );
  });

  it('sorts by page, then address, in code unit order, after all missing files', () => {
    const page = (title: string) => `${title} ${CHILD_ID}.html`;
    const html = `<img src="https://file.notion.so/b.png"><img src="https://file.notion.so/a.png">
      <img src="gone.png"><img src="https://file.notion.so/Z.png">
      <img src="https://file.notion.com/c.png">`;
    const result = inspect({ [page('b')]: html, [page('B')]: html });
    const addresses = [
      'https://file.notion.com/c.png',
      'https://file.notion.so/Z.png',
      'https://file.notion.so/a.png',
      'https://file.notion.so/b.png',
    ];

    expect(result).toEqual({
      exitCode: 2,
      stdout: [
        `Missing: ${page('B')} -> gone.png`,
        `Missing: ${page('b')} -> gone.png`,
        ...addresses.map((address) => `Expiring: ${page('B')} -> ${address}`),
        ...addresses.map((address) => `Expiring: ${page('b')} -> ${address}`),
        '',
        `${totals(2, 0, 0, '2, 2 missing')}Expiring:     8 (links to Notion's file servers)`,
        '',
      ].join('\n'),
      stderr: '',
    });
  });

  it('names a link although the folder holds a file with the same name', () => {
    const result = inspect({
      [HOME]: '<img src="https://file.notion.so/a.png">',
      'a.png': '',
      'Home/a.png': '',
    });

    expect(result).toEqual(
      expiring([`${HOME} -> https://file.notion.so/a.png`], totals(1, 0, 2, '0, 0 missing')),
    );
  });

  it('escapes control characters in the name of the page', () => {
    const page = `a\u001b[31m\nb ${CHILD_ID}.html`;

    expect(inspect({ [page]: '<img src="https://file.notion.so/a.png">' })).toEqual(
      expiring(
        [`a\\u001b[31m\\u000ab ${CHILD_ID}.html -> https://file.notion.so/a.png`],
        totals(1, 0, 0, '0, 0 missing'),
      ),
    );
  });
});

describe('guard: links that are not expiring', () => {
  it.each([
    ['https://www.notion.so/icons/info-alternate_green.svg'],
    [`https://www.notion.so/Home-${HOME_ID}`],
    ['https://file.notion.so.example.com/a.png'],
    ['https://my-file.notion.so/a.png'],
    ['https://example.com/?u=https://file.notion.so/a.png'],
    ['//file.notion.so/a.png'],
    ['https://[file.notion.so/a.png'],
    ['http://file.notion.so/a.png'],
    ['https://file.notion.so:8443/a.png'],
    ['https://file.notion.so@example.com/a.png'],
    ['https://prod-files-secure.s3.us-west-2.amazonaws.com.example.com/a.png'],
    ['https://s3.us-west-2.amazonaws.com/other/secure.notion-static.com/a.png'],
  ])('does not name %s', (address) => {
    const result = inspect({
      [HOME]: `<img src="${address}"><img src="here.png">`,
      'here.png': '',
    });

    expect(result).toEqual(found(totals(1, 0, 1, '1, 0 missing')));
  });

  it('counts a link that starts with a space as missing only', () => {
    expect(inspect({ [HOME]: '<img src=" https://file.notion.so/a.png">' })).toEqual(
      missing([`${HOME} ->  https:/file.notion.so/a.png`], totals(1, 0, 0, '1, 1 missing')),
    );
  });

  it('prints exactly four totals for a page with ordinary web links', () => {
    const result = inspect({
      [HOME]: `<a href="https://example.com/">1</a><img src="https://example.com/a.png?x=1">
        <a href="mailto:a@example.com">2</a>`,
    });

    expect(result).toEqual({
      exitCode: 0,
      stdout:
        'Pages:        1 (including database rows)\n' +
        'Databases:    0\n' +
        'Attachments:  0\n' +
        'Local links:  0, 0 missing\n',
      stderr: '',
    });
  });
});

describe('links to Notion pages outside the export', () => {
  it('prints them after the missing files, and a last total', () => {
    const result = inspect({
      [HOME]: `<a href="https://www.notion.so/Roadmap-${GONE_ID}?pvs=21">Roadmap</a>
        <a href="Home/Tasks%20${TASKS_ID}.csv">Tasks</a>
        <a href="Home/Child%20${CHILD_ID}.html">Child</a>
        <img src="Home/1.png"><img src="Home/scan.png">`,
      [`Home/Tasks ${TASKS_ID}.csv`]: 'Name\n',
      [`Home/Child ${CHILD_ID}.html`]: '<img src="3.png">',
      'Home/1.png': '',
      'Home/2.png': '',
      'Home/3.png': '',
      'Home/4.pdf': '',
      'Home/5.pdf': '',
    });

    expect(result).toEqual({
      exitCode: 2,
      stdout:
        `Missing: ${HOME} -> Home/scan.png\n` +
        `Outside: ${HOME} -> https://www.notion.so/Roadmap-${GONE_ID}\n` +
        '\n' +
        'Pages:        2 (including database rows)\n' +
        'Databases:    1\n' +
        'Attachments:  5\n' +
        'Local links:  5, 1 missing\n' +
        'Outside:      1 (links to Notion pages that are not in this folder)\n',
      stderr: '',
    });
  });

  it.each([
    [`/${GONE_ID}`],
    [`/Road-map-${GONE_ID}`],
    [`/my-team/Roadmap-${GONE_ID}`],
    [`/p/${GONE_ID}`],
    [`/${GONE_ID_WITH_DASHES}`],
    [`/${GONE_ID.toUpperCase()}`],
    [`/${GONE_ID}/`],
  ])('names %s with and without a query and a fragment', (path) => {
    const address = `https://www.notion.so${path}`;

    for (const end of ['', '?pvs=21&amp;x=1', '#x', '?pvs=21#x']) {
      expect(inspect({ [HOME]: `<a href="${address}${end}">Gone</a>` })).toEqual(
        outside([`${HOME} -> ${address}`], totals(1, 0, 0, '0, 0 missing')),
      );
    }
  });

  it.each([
    ['https://www.notion.so', 'https://www.notion.so'],
    ['https://notion.so', 'https://notion.so'],
    ['https://app.notion.com', 'https://app.notion.com'],
    ['HTTPS://App.Notion.COM', 'https://app.notion.com'],
  ])('accepts %s', (start, printed) => {
    expect(inspect({ [HOME]: `<a href="${start}/p/${GONE_ID}">Gone</a>` })).toEqual(
      outside([`${HOME} -> ${printed}/p/${GONE_ID}`], totals(1, 0, 0, '0, 0 missing')),
    );
  });

  it.each([
    ['a file whose name goes on after the id', `Gone ${GONE_ID} copy.html`, 1],
    ['a file in a __MACOSX folder', `__MACOSX/Gone ${GONE_ID}.html`, 0],
    ['a folder in a __MACOSX folder', `Home/__MACOSX/Gone ${GONE_ID}/a.png`, 0],
  ])('does not take %s for the page', (_case, file, attachments) => {
    const address = `https://www.notion.so/${GONE_ID}`;

    expect(inspect({ [HOME]: `<a href="${address}">Gone</a>`, [file]: '' })).toEqual(
      outside([`${HOME} -> ${address}`], totals(1, 0, attachments, '0, 0 missing')),
    );
  });

  it('reads pages and database pages only, and no text, comments or scripts', () => {
    const address = (title: string) => `https://www.notion.so/${title}-${GONE_ID}`;
    const link = (title: string) => `<a href="${address(title)}">x</a>`;
    const result = inspect({
      'index.html': link('sitemap'),
      [HOME]: `${address('text')}<!-- ${link('comment')} --><script>'${link('script')}'</script>
        <x href="${address('href')}" src="${address('src')}">`,
      [`Tasks ${TASKS_ID}.csv`]: link('csv'),
      [`Tasks ${TASKS_ID}.html`]: link('database'),
      'upload.html': link('upload'),
    });

    expect(result).toEqual(
      outside(
        [
          `${HOME} -> ${address('href')}`,
          `${HOME} -> ${address('src')}`,
          `Tasks ${TASKS_ID}.html -> ${address('database')}`,
        ],
        totals(1, 1, 1, '0, 0 missing'),
      ),
    );
  });

  it('decodes entities before it looks at the address', () => {
    const html = `<a href="https&#58;//www.notion.so/Q&amp;A&#45;${GONE_ID}">Gone</a>`;

    expect(inspect({ [HOME]: html })).toEqual(
      outside([`${HOME} -> https://www.notion.so/Q&A-${GONE_ID}`], totals(1, 0, 0, '0, 0 missing')),
    );
  });

  it('prints no user name, password, query or fragment, and each address once per page', () => {
    const html = `<a href="https://me:made-up@www.notion.so/${GONE_ID}?pvs=21#x">1</a>
      <a href="https://www.notion.so/${GONE_ID}?pvs=4">2</a>
      <a href="https://www.notion.so/${GONE_ID}#y">3</a>
      <a href="https://notion.so/${GONE_ID}">4</a><a href="https://www.notion.so/${GONE_ID}">5</a>`;

    expect(inspect({ [HOME]: html })).toEqual(
      outside(
        [`${HOME} -> https://notion.so/${GONE_ID}`, `${HOME} -> https://www.notion.so/${GONE_ID}`],
        totals(1, 0, 0, '0, 0 missing'),
      ),
    );
  });

  it('sorts by page, then address, in code unit order, after all other links', () => {
    const page = (title: string) => `${title} ${CHILD_ID}.html`;
    const html = `<a href="https://www.notion.so/b-${GONE_ID}">1</a>
      <a href="https://www.notion.so/a-${GONE_ID}">2</a><img src="https://file.notion.so/a.png">
      <a href="https://www.notion.so/Z-${GONE_ID}">3</a><img src="gone.png">
      <a href="https://app.notion.com/p/${GONE_ID}">4</a>`;
    const result = inspect({ [page('b')]: html, [page('B')]: html });
    const addresses = [
      `https://app.notion.com/p/${GONE_ID}`,
      `https://www.notion.so/Z-${GONE_ID}`,
      `https://www.notion.so/a-${GONE_ID}`,
      `https://www.notion.so/b-${GONE_ID}`,
    ];

    expect(result).toEqual({
      exitCode: 2,
      stdout: [
        `Missing: ${page('B')} -> gone.png`,
        `Missing: ${page('b')} -> gone.png`,
        `Expiring: ${page('B')} -> https://file.notion.so/a.png`,
        `Expiring: ${page('b')} -> https://file.notion.so/a.png`,
        ...addresses.map((address) => `Outside: ${page('B')} -> ${address}`),
        ...addresses.map((address) => `Outside: ${page('b')} -> ${address}`),
        '',
        `${totals(2, 0, 0, '2, 2 missing')}Expiring:     2 (links to Notion's file servers)`,
        'Outside:      8 (links to Notion pages that are not in this folder)',
        '',
      ].join('\n'),
      stderr: '',
    });
  });

  it('still names a link after an address that cannot be parsed', () => {
    const html = `<a href="https://[www.notion.so/${GONE_ID}">1</a>
      <a href="https://www.notion.so/${GONE_ID}">2</a>`;

    expect(inspect({ [HOME]: html })).toEqual(
      outside([`${HOME} -> https://www.notion.so/${GONE_ID}`], totals(1, 0, 0, '0, 0 missing')),
    );
  });

  it('escapes control characters in the name of the page', () => {
    const page = `a\u001b[31m\nb ${CHILD_ID}.html`;

    expect(inspect({ [page]: `<a href="https://www.notion.so/${GONE_ID}">Gone</a>` })).toEqual(
      outside(
        [`a\\u001b[31m\\u000ab ${CHILD_ID}.html -> https://www.notion.so/${GONE_ID}`],
        totals(1, 0, 0, '0, 0 missing'),
      ),
    );
  });
});

describe('guard: links that are not outside the export', () => {
  it.each([
    ['https://www.notion.so/icons/info-alternate_green.svg'],
    ['https://www.notion.so/help/export-your-content'],
    [`https://www.notion.so/?p=${GONE_ID}`],
    [`https://www.notion.so/Roadmap?p=/${GONE_ID}`],
    [`https://www.notion.so/Roadmap#${GONE_ID}`],
    [`https://www.notion.so/Roadmap#/${GONE_ID}`],
    [`https://www.notion.so/0${GONE_ID}`],
    [`https://www.notion.so/Roadmap-0${GONE_ID}`],
    [`https://www.notion.so/${GONE_ID}0`],
    [`https://www.notion.so/0${GONE_ID_WITH_DASHES}`],
    [`https://www.notion.so/${GONE_ID}/settings`],
    [`https://www.notion.so.example.com/${GONE_ID}`],
    [`https://my-www.notion.so/${GONE_ID}`],
    [`https://my-team.notion.site/${GONE_ID}`],
    [`https://www.notion.so:8443/${GONE_ID}`],
    [`https://www.notion.so@example.com/${GONE_ID}`],
    [`https://example.com/?u=https://www.notion.so/${GONE_ID}`],
    [`//www.notion.so/${GONE_ID}`],
    [`http://www.notion.so/${GONE_ID}`],
    [`https://[www.notion.so/${GONE_ID}`],
  ])('does not name %s', (address) => {
    const result = inspect({
      [HOME]: `<a href="${address}">Gone</a><img src="here.png">`,
      'here.png': '',
    });

    expect(result).toEqual(found(totals(1, 0, 1, '1, 0 missing')));
  });

  it.each([
    [`Gone ${GONE_ID}.html`, totals(2, 0, 0, '0, 0 missing')],
    [`Home/Gone ${GONE_ID.toUpperCase()}.html`, totals(2, 0, 0, '0, 0 missing')],
    [`Gone ${GONE_ID}.csv`, totals(1, 1, 0, '0, 0 missing')],
    [`Gone ${GONE_ID}_all.csv`, totals(1, 1, 0, '0, 0 missing')],
    [`Gone ${GONE_ID}.md`, totals(1, 0, 1, '0, 0 missing')],
    [`Gone ${GONE_ID_WITH_DASHES}.md`, totals(1, 0, 1, '0, 0 missing')],
    [`Gone ${GONE_ID}/a.png`, totals(1, 0, 1, '0, 0 missing')],
    [`Gone ${GONE_ID}/more/a.png`, totals(1, 0, 1, '0, 0 missing')],
    [`v1.2 Gone ${GONE_ID}/a.png`, totals(1, 0, 1, '0, 0 missing')],
  ])('does not name a link to the page of %s', (file, stdout) => {
    const html = [GONE_ID, GONE_ID.toUpperCase(), GONE_ID_WITH_DASHES]
      .map((id) => `<a href="https://www.notion.so/Old-title-${id}?pvs=21">Gone</a>`)
      .join('');

    expect(inspect({ [HOME]: html, [file]: '' })).toEqual(found(stdout));
  });

  it('counts a link that starts with a space as missing only', () => {
    expect(inspect({ [HOME]: `<a href=" https://www.notion.so/${GONE_ID}">Gone</a>` })).toEqual(
      missing([`${HOME} ->  https:/www.notion.so/${GONE_ID}`], totals(1, 0, 0, '1, 1 missing')),
    );
  });
});

describe('staying inside the folder', () => {
  function snapshot(folder: string) {
    return readdirSync(folder, { recursive: true, withFileTypes: true })
      .map((entry) => {
        const file = join(entry.parentPath, entry.name);
        const content = entry.isFile() ? readFileSync(file, 'utf8') : '';
        return { file, content, mtimeMs: lstatSync(file).mtimeMs };
      })
      .sort((a, b) => (a.file < b.file ? -1 : 1));
  }

  it('changes nothing in the folder or next to it', () => {
    const folder = writeExport({ [HOME]: '<img src="gone.png">', 'Home/a.png': 'a' });
    const before = snapshot(dirname(folder));

    expect(run('inspect', folder).exitCode).toBe(2);
    expect(snapshot(dirname(folder))).toEqual(before);
  });

  it.each([
    ['../outside.png', '../outside.png'],
    ['%2e%2e%2foutside.png', '../outside.png'],
    ['x/../../outside.png', '../outside.png'],
    ['../export/a.png', '../export/a.png'],
    ['/a.png', '/a.png'],
    ['%2Fa.png', '/a.png'],
  ])('counts %s as missing', (link, target) => {
    const folder = writeExport({ [HOME]: `<img src="${link}">`, 'a.png': '' });
    writeFileSync(join(folder, '../outside.png'), '');

    expect(run('inspect', folder)).toEqual(
      missing([`${HOME} -> ${target}`], totals(1, 0, 1, '1, 1 missing')),
    );
  });

  it('neither follows nor counts symbolic links', () => {
    const folder = writeExport({
      [HOME]: '<img src="link.png"><img src="linked/a.png">',
      'a.png': '',
    });
    const outside = join(folder, '../outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'a.png'), '');
    writeFileSync(join(outside, `Child ${CHILD_ID}.html`), '<img src="not-read.png">');
    symlinkSync(join(folder, 'a.png'), join(folder, 'link.png'));
    symlinkSync(outside, join(folder, 'linked'));
    symlinkSync(join(outside, `Child ${CHILD_ID}.html`), join(folder, `Child ${CHILD_ID}.html`));

    expect(run('inspect', folder)).toEqual(
      missing([`${HOME} -> link.png`, `${HOME} -> linked/a.png`], totals(1, 0, 1, '2, 2 missing')),
    );
  });

  it('escapes control characters in printed names', () => {
    const page = `a\u001b[31m\nb ${CHILD_ID}.html`;

    expect(inspect({ [page]: '<img src="x%1B%0A%7F&#x9b;.png">' })).toEqual(
      missing(
        [`a\\u001b[31m\\u000ab ${CHILD_ID}.html -> x\\u001b\\u000a\\u007f\\u009b.png`],
        totals(1, 0, 0, '1, 1 missing'),
      ),
    );
  });
});

describe('errors', () => {
  it('says that a path does not exist', () => {
    const folder = writeExport({ 'file.txt': '' });

    for (const path of [join(folder, 'nope'), join(folder, 'no\npe'), join(folder, 'file.txt/x')]) {
      expect(run('inspect', path)).toEqual(
        failure(`Cannot inspect ${path.replaceAll('\n', '\\u000a')}: it does not exist`),
      );
    }
  });

  it('says that a path is not a folder', () => {
    const file = join(writeExport({ [HOME]: '' }), HOME);

    expect(run('inspect', file)).toEqual(failure(`Cannot inspect ${file}: it is not a folder`));
  });

  it.each(['export.zip', 'export.ZIP'])('says that an empty %s is damaged', (name) => {
    const file = join(writeExport({ [name]: '' }), name);

    expect(run('inspect', file)).toEqual(
      failure(`Cannot inspect ${file}: the file is incomplete or damaged, download it again`),
    );
  });

  it('inspects a folder whose name ends in .zip', () => {
    const folder = join(writeExport({ [`x.zip/${HOME}`]: '' }), 'x.zip');

    expect(run('inspect', folder)).toEqual(found(totals(1, 0, 0, '0, 0 missing')));
  });

  it.each([
    ['page', HOME],
    ['folder', 'Home'],
  ])('names a %s that cannot be read', (_case, name) => {
    const folder = writeExport({ [HOME]: '<img src="gone.png">', 'Home/a.png': '' });
    const path = join(folder, name);
    const { mode } = lstatSync(path);
    chmodSync(path, 0);
    cleanups.push(() => chmodSync(path, mode));

    expect(run('inspect', folder)).toEqual(failure(`Cannot read ${name}: EACCES`));
  });

  it.each([
    [
      'asks for an HTML export when it finds Markdown',
      { [`Home ${HOME_ID}.md`]: '', 'Export-1-Part-1.zip': '' },
      'this is a Markdown export, export it from Notion as HTML',
    ],
    [
      'says to unzip the part files',
      { 'Export-1-Part-1.zip': '', 'Export-1-Part-2.zip': '' },
      'unzip the Export-...-Part-....zip files first',
    ],
    [
      'says which file is missing otherwise',
      { 'index.html': '', 'Export-1-Part-2.zip': '', [`__MACOSX/${HOME}`]: '' },
      'no file is named "<title> <id>.html"',
    ],
    ['refuses an empty folder', {}, 'no file is named "<title> <id>.html"'],
  ])('%s', (_case, files: Files, reason) => {
    const folder = writeExport(files);

    expect(run('inspect', folder)).toEqual(failure(`No Notion page found in ${folder}: ${reason}`));
  });

  it.each([
    ['no argument', []],
    ['an empty argument', ['']],
    ['two arguments', ['a', 'b']],
  ])('prints the usage for %s', (_case, args: string[]) => {
    expect(run('inspect', ...args)).toEqual(failure(usage()));
  });
});

describe('limits', () => {
  it('inspects a page that ends in a million unfinished tags in under two seconds', () => {
    const folder = writeExport({ [HOME]: `<img src="gone.png">${'<a '.repeat(1_000_000)}` });
    const startedAt = performance.now();
    const result = run('inspect', folder);

    expect(performance.now() - startedAt).toBeLessThan(TIME_LIMIT_MS);
    expect(result).toEqual(missing([`${HOME} -> gone.png`], totals(1, 0, 0, '1, 1 missing')));
  });
});

describe('usage', () => {
  it('lists inspect and no longer says that the CLI prints usage only', () => {
    expect(usage()).toContain('\n  notnote-import inspect <folder>\n');
    expect(usage()).not.toContain('prints usage only');
  });
});
