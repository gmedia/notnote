// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import * as Y from 'yjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageExport } from '../src/components/page-export.js';
import type { ExportControls } from '../src/components/page-export.js';
import type { PageExportSource } from '../src/page-export.js';
import { FORMAT_LABELS, buildPageFile, exportStatusText } from '../src/page-export.js';
import { FULL_DOCUMENT, color, doc, link, other, p, text } from './editor/documents.js';
import { bytesOf, closePages, openPage, pageOf } from './editor/yjs-pages.js';

afterEach(closePages);

const fileNames = (title: string): string[] => {
  const editor = openPage(pageOf(doc(p('a'))));
  return (['markdown', 'html'] as const).map((format) => buildPageFile(editor, title, format).name);
};

describe('file names', () => {
  it.each([
    ['Tasks', 'Tasks'],
    ['Café 🎉', 'Café 🎉'],
    ['a/b "c"', 'a_b _c_'],
    ['../secret', '_secret'],
    ['  v1.2. ', 'v1.2'],
    ['x'.repeat(101), 'x'.repeat(100)],
    ['', 'page'],
    [' .. ', 'page'],
  ])('turns the title %j into %j', (title, name) => {
    expect(fileNames(title)).toEqual([`${name}.md`, `${name}.html`]);
  });
});

describe('buildPageFile', () => {
  it('writes the title and an empty page', () => {
    const editor = openPage(pageOf(doc(p())));
    expect(buildPageFile(editor, 'A *b* & c', 'markdown')).toMatchObject({
      content: '# A \\*b\\* \\& c\n',
      mediaType: 'text/markdown',
      incomplete: new Map(),
    });
    const html = buildPageFile(editor, 'A <b> & c', 'html');
    expect(html.content).toContain('<title>A &lt;b&gt; &amp; c</title>');
    expect(html.content).toContain('<body><p></p></body>');
    expect(html.mediaType).toBe('text/html');
    expect(buildPageFile(editor, '', 'markdown').content).toBe('# Untitled\n');
    expect(buildPageFile(editor, '', 'html').content).toContain('<title>Untitled</title>');
  });

  it.each([true, false])('changes nothing in the page (editable: %s)', (editable) => {
    const page = pageOf(FULL_DOCUMENT);
    const editor = openPage(page, editable);
    editor.commands.setTextSelection(3);
    const before = bytesOf(page);
    const { selection } = editor.state;
    const onTransaction = vi.fn();
    editor.on('transaction', onTransaction);
    buildPageFile(editor, 'Page', 'markdown');
    buildPageFile(editor, 'Page', 'html');
    expect(onTransaction).not.toHaveBeenCalled();
    expect(editor.state.selection).toBe(selection);
    expect(bytesOf(page)).toBe(before);
  });

  it('counts everything that a format cannot show', () => {
    const editor = openPage(pageOf(FULL_DOCUMENT));
    const planned = {
      ...{ mention: 1, columns: 1, column: 2, synced_block: 1, child_page: 1 },
      ...{ table_of_contents: 1, breadcrumb: 1 },
    };
    const countsOf = (format: 'markdown' | 'html') =>
      Object.fromEntries(buildPageFile(editor, 'Page', format).incomplete);
    expect(countsOf('markdown')).toEqual({ ...planned, underline: 1, color: 2 });
    expect(countsOf('html')).toEqual(planned);
  });

  it('writes equations as TeX, and media as links without a player', () => {
    const editor = openPage(pageOf(FULL_DOCUMENT));
    const markdown = buildPageFile(editor, 'Page', 'markdown').content;
    expect(markdown).toContain('$$\nE = mc^2\n$$');
    expect(markdown).toContain('[Tour](https://example.com/a.mp4)');
    expect(markdown).toContain('[Talk](https://example.com/a.mp3)');
    expect(markdown).toContain('[b.pdf](https://example.com/b.pdf)');
    const html = buildPageFile(editor, 'Page', 'html').content;
    expect(html).toContain('<code>E = mc^2</code>');
    expect(html).toContain('<a href="https://example.com/a.mp4">Tour</a>');
    expect(html).toContain('<a href="https://example.com/b.pdf">b.pdf</a>');
    expect(html).not.toMatch(/<(?:video|audio|iframe|object|embed|script)/);
  });

  it('names uploaded files, which are not in the export', () => {
    const page = doc(
      other('image', { name: 'cat.png', fileId: 'f', pageId: 'p' })(),
      other('file', { name: 'a.pdf', fileId: 'g', pageId: 'p' })(),
    );
    const editor = openPage(pageOf(page));
    for (const format of ['markdown', 'html'] as const) {
      const file = buildPageFile(editor, 'Page', format);
      expect(file.content).toContain('that is not in this export: cat.png');
      expect(file.content).toContain('that is not in this export: a.pdf');
      expect(exportStatusText(format, file.incomplete)).toContain('image (1), file (1)');
    }
  });

  it('counts formats that go on over several texts once', () => {
    const page = pageOf(
      doc(
        p(
          text('a', 'underline'),
          text('b', 'underline', 'bold'),
          'c',
          text('d', 'underline'),
          text('e', color('red')),
          text('f', color('blue')),
        ),
        p(text('call', link('tel:123')), ' ', text('web', link('https://example.com/'))),
      ),
    );
    const editor = openPage(page);
    const markdown = buildPageFile(editor, 'Page', 'markdown');
    expect([...markdown.incomplete]).toEqual([
      ['underline', 2],
      ['color', 2],
    ]);
    expect(markdown.content).toContain('[call](tel:123)');
    expect([...buildPageFile(editor, 'Page', 'html').incomplete]).toEqual([['link', 1]]);
  });

  it('exports a page of a newer version and names what it does not know', () => {
    const page = pageOf(
      doc(
        p('known ', text('noted', { type: 'comment', attrs: { id: 1 } })),
        other('kanban', { view: 'x' })(p('card')),
        p('a', other('formula', { tex: 'x' })()),
      ),
    );
    const before = bytesOf(page);
    const file = buildPageFile(page.getXmlFragment('content'), 'Page', 'markdown');
    expect(file.content).toBe('# Page\n\nknown noted\n\ncard\n\na\n');
    expect(Object.fromEntries(file.incomplete)).toEqual({ comment: 1, kanban: 1, formula: 1 });
    expect(bytesOf(page)).toBe(before);
  });
});

describe('exportStatusText', () => {
  it('is empty for a complete file and names the types and counts otherwise', () => {
    expect(exportStatusText('html', new Map())).toBe('');
    const incomplete = new Map([
      ['mention', 2],
      ['child_page', 1],
    ]);
    expect(exportStatusText('markdown', incomplete)).toBe(
      'The Markdown file was created, but it does not have everything. Not exported completely: mention (2), child_page (1)',
    );
    expect(exportStatusText('html', incomplete)).toMatch(/^The HTML file was created/);
  });
});

describe('PageExport', () => {
  let root: Root;
  let host: HTMLElement;
  const create = vi.fn((_blob: Blob) => 'blob:page');
  const revoke = vi.fn();
  const clicked: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(
      this: HTMLAnchorElement,
    ) {
      clicked.push(this.download);
    });
    clicked.length = 0;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    create.mockClear();
    revoke.mockClear();
  });

  /** The page menu shows these two entries; here they are plain buttons. */
  const controls = ({ enabled, exportAs }: ExportControls) =>
    (['markdown', 'html'] as const).map((format) =>
      createElement(
        'button',
        { key: format, disabled: !enabled, onClick: () => exportAs(format) },
        `Export as ${FORMAT_LABELS[format]}`,
      ),
    );
  const render = (source: PageExportSource | null): HTMLButtonElement[] => {
    act(() =>
      root.render(createElement(PageExport, { title: 'Page', source, children: controls })),
    );
    return [...host.querySelectorAll('button')].filter((button) =>
      button.textContent?.startsWith('Export'),
    );
  };
  const statusText = () => host.querySelector('[data-testid="page-export-status"]')?.textContent;

  it('is disabled until there is content', () => {
    const buttons = render(null);
    expect(buttons.map((button) => [button.textContent, button.disabled])).toEqual([
      ['Export as Markdown', true],
      ['Export as HTML', true],
    ]);
    expect(render(openPage(pageOf(doc(p('a'))))).every((button) => !button.disabled)).toBe(true);
  });

  it('downloads the file, shows what is missing and releases the URL', () => {
    const [markdown, html] = render(openPage(pageOf(doc(p(text('a', 'underline'))))));
    act(() => markdown?.click());
    expect(clicked).toEqual(['Page.md']);
    expect(create.mock.calls[0]?.[0].type).toBe('text/markdown;charset=utf-8');
    expect(statusText()).toContain('underline (1)');
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(revoke.mock.calls).toEqual([['blob:page']]);
    act(() => html?.click());
    expect(clicked).toEqual(['Page.md', 'Page.html']);
    expect(statusText()).toBe('');
  });

  it('downloads nothing after the page is gone, but still releases the URL', () => {
    const [markdown] = render(openPage(pageOf(doc(p('a')))));
    act(() => markdown?.click());
    act(() => root.render(null));
    vi.advanceTimersByTime(10_000);
    expect(clicked).toEqual(['Page.md']);
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('shows an error when no file could be created', () => {
    create.mockImplementationOnce(() => {
      throw new Error('No memory');
    });
    const [markdown] = render(new Y.Doc().getXmlFragment('content'));
    act(() => markdown?.click());
    expect(clicked).toEqual([]);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Export failed: No memory');
  });
});
