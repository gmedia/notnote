// @vitest-environment jsdom
import type { Editor, JSONContent } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { breadcrumbDisplay } from '../../src/editor/breadcrumb.js';
import { renderEquation } from '../../src/editor/equation.js';
import { insertLeaf, updateLeaf } from '../../src/editor/insert-blocks.js';
import { MEDIA_TYPES, mediaDisplay, readMedia } from '../../src/editor/media.js';
import { createPageEditor, createPageReader } from '../../src/editor/page-editor.js';
import { MentionState } from '../../src/page-mentions.js';
import type { MentionSurface } from '../../src/page-mentions.js';
import type { PageDto } from '../../src/types.js';
import { doc, h, other, outline, p, toggle } from './documents.js';
import { bytesOf, closePages, openPage, pageOf } from './yjs-pages.js';

const cleanups: (() => void)[] = [];
beforeEach(() => {
  // One picture is one turn of the event loop here.
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 0));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  closePages();
  vi.unstubAllGlobals();
});

const UNSAFE = [
  'javascript:alert(1)',
  ' JaVaScRiPt:alert(1)',
  'java\nscript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'data:application/pdf;base64,AAAA',
  'blob:https://example.com/a',
  'vbscript:x',
  'file:///etc/passwd',
  'ftp://example.com/',
  'mailto:a@example.com',
  '/relative.mp4',
  '',
];
const URL_A = 'https://example.com/a';
const equation = (expression: string | null): JSONContent => other('equation', { expression })();
const media = (type: string, src: unknown, text: string | null = null): JSONContent =>
  other(type, { src, [type === 'pdf' ? 'name' : 'caption']: text })();
const open = (...content: readonly JSONContent[]): Editor => openPage(pageOf(doc(...content)));
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const PLAYERS = 'video, audio, iframe, object, embed';

function read(content: readonly JSONContent[], pages?: MentionState): HTMLElement {
  const element = document.createElement('div');
  const fragment = pageOf(doc(...content)).getXmlFragment('content');
  const reader = createPageReader(element, fragment, null, pages);
  cleanups.push(() => reader.destroy());
  return element;
}

describe('the address of a video, an audio or a PDF', () => {
  it.each(MEDIA_TYPES.flatMap((type) => UNSAFE.map((url) => [type, url] as const)))(
    '%s: refuses %j, and never shows a stored one',
    (type, url) => {
      expect(readMedia(type, { url, text: 'a' })).toBeNull();
      expect(mediaDisplay(type, { src: url }).src).toBeNull();
      const { dom } = open(media(type, url)).view;
      expect(dom.querySelector(PLAYERS)).toBeNull();
      expect(dom.querySelector('a')).toBeNull();
      expect(dom.textContent).toContain(url.trim());
    },
  );

  it.each([null, 5, {}])('of another kind is no address: %j', (src) => {
    expect(mediaDisplay('pdf', { src }).problem).toBe('No address');
  });

  it('is completed, and comes with a text without the space around it', () => {
    expect(readMedia('video', { url: ' example.com/a.mp4 ', text: ' Tour ' })).toEqual({
      src: 'https://example.com/a.mp4',
      caption: 'Tour',
    });
    expect(readMedia('pdf', { url: 'http://example.com/a.pdf', text: ' ' })).toEqual({
      src: 'http://example.com/a.pdf',
      name: null,
    });
  });
});

describe('the block of a video or an audio', () => {
  it.each(['video', 'audio'] as const)('%s: has controls and does not start alone', (type) => {
    const player = open(media(type, URL_A, 'Tour')).view.dom.querySelector(type);
    expect(player?.getAttribute('src')).toBe(URL_A);
    expect(player?.controls).toBe(true);
    expect(player?.autoplay).toBe(false);
    expect(player?.preload).toBe('metadata');
    expect(player?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(player?.getAttribute('aria-label')).toBe('Tour');
  });

  it('keeps the player when only the caption changes, and replaces it with the address', () => {
    const editor = open(media('video', URL_A, 'Tour'), p('x'));
    const player = editor.view.dom.querySelector('video');
    const first = { pos: 0, node: editor.state.doc.child(0) };
    expect(updateLeaf(editor, first, { caption: 'New' })).toBe(true);
    expect(editor.view.dom.querySelector('video')).toBe(player);
    expect(editor.view.dom.textContent).toContain('New');
    expect(updateLeaf(editor, first, { caption: 'Late' })).toBe(false);
    const second = { pos: 0, node: editor.state.doc.child(0) };
    updateLeaf(editor, second, { src: `${URL_A}/b` });
    expect(editor.view.dom.querySelectorAll('video')).toHaveLength(1);
    expect(editor.view.dom.querySelector('video')?.getAttribute('src')).toBe(`${URL_A}/b`);
  });

  it('offers the address when it cannot be played', () => {
    const { dom } = open(media('video', URL_A)).view;
    expect(dom.querySelector('a')).toBeNull();
    dom.querySelector('video')?.dispatchEvent(new Event('error'));
    expect(dom.querySelector('.nn-media')?.getAttribute('data-state')).toBe('failed');
    expect(dom.textContent).toContain('This video cannot be played here.');
    expect(dom.querySelector('a')?.getAttribute('href')).toBe(URL_A);
  });
});

describe('the block of a PDF', () => {
  it('shows it in a frame that gets no referrer, with a link that opens a new tab', () => {
    const { dom } = open(media('pdf', URL_A, 'Report')).view;
    const frame = dom.querySelector('iframe');
    expect(frame?.getAttribute('src')).toBe(URL_A);
    expect(frame?.title).toBe('Report');
    expect(frame?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame?.getAttribute('loading')).toBe('lazy');
    const link = dom.querySelector('a');
    expect(link?.textContent).toBe('Open PDF');
    expect(link?.getAttribute('href')).toBe(URL_A);
    expect(link?.target).toBe('_blank');
    expect(link?.rel).toBe('noopener noreferrer');
  });

  it('does not frame a PDF of this app, and keeps the link to it', () => {
    const src = `${location.origin}/report.pdf`;
    const { dom } = open(media('pdf', src, 'Report')).view;
    expect(dom.querySelector('iframe')).toBeNull();
    expect(dom.querySelector('.nn-media')?.getAttribute('data-state')).toBe('failed');
    expect(dom.textContent).toContain('This PDF cannot be shown here.');
    const link = dom.querySelector('a');
    expect(link?.textContent).toBe('Open PDF');
    expect(link?.getAttribute('href')).toBe(src);
    expect(link?.target).toBe('_blank');
  });
});

describe('an equation', () => {
  it('is drawn by KaTeX', () => {
    const { dom } = open(equation('x^2')).view;
    expect(dom.querySelector('.katex-display .katex-html')).not.toBeNull();
    expect(dom.querySelector('math')).not.toBeNull();
    expect(dom.querySelector('.nn-equation-error')).toBeNull();
  });

  it.each([
    ['\\frac{a}', 'Unexpected end of input'],
    ['a } b', "Expected 'EOF'"],
    ['x + \\nosuchcommand', 'Undefined control sequence: \\nosuchcommand'],
  ])('that is not valid shows its source and the reason: %s', (expression, reason) => {
    const { dom } = open(equation(expression), p('x')).view;
    expect(dom.querySelector('.katex')).toBeNull();
    expect(dom.querySelector('.nn-equation-source')?.textContent).toBe(expression);
    expect(dom.querySelector('.nn-equation-error')?.textContent).toContain(reason);
  });

  it.each([null, '', '  '])('without a formula says so: %j', (expression) => {
    expect(open(equation(expression)).view.dom.textContent).toContain('Empty equation');
  });

  it('cannot bring in HTML, an address or a size without a limit', () => {
    const attack = [
      '\\text{<img src=x onerror=alert(1)>}',
      '\\href{javascript:alert(1)}{x}',
      '\\includegraphics{https://example.com/a.png}',
      '\\htmlStyle{position:fixed}{x}',
    ].join(' ');
    const { dom } = open(equation(attack)).view;
    expect(dom.querySelector('img, a, script, [href], [src], [onerror]')).toBeNull();
    expect(dom.querySelector('[style*="position"]')).toBeNull();
    // The code is there as text only.
    expect(dom.querySelector('.katex-html')?.textContent).toContain('<img');
    const huge = renderEquation('\\rule{9999em}{9999em}');
    expect(huge.kind === 'math' ? huge.html : '').toContain('50em');
  });
});

describe('the table of contents', () => {
  const entries = (editor: Editor) =>
    [...editor.view.dom.querySelectorAll<HTMLButtonElement>('.nn-toc button')].map(
      (button) => `${button.dataset['depth']} ${button.textContent}`,
    );
  const toc = other('tableOfContents')();

  it('lists the headings in their order, also those in other blocks', () => {
    const editor = open(toc, h(2, 'One'), toggle(p('t'), h(3, 'Two')), h(4, 'Three'), h(2, ''));
    expect(entries(editor)).toEqual(['0 One', '1 Two', '2 Three', '0 Untitled heading']);
  });

  it('follows the page, and keeps the buttons that stay', async () => {
    const editor = open(toc, h(1, 'One'), p('x'));
    const button = editor.view.dom.querySelector('.nn-toc button');
    editor.commands.insertContentAt(5, '!');
    editor.commands.insertContentAt(editor.state.doc.content.size, h(2, 'Two'));
    await settle();
    expect(entries(editor)).toEqual(['0 One!', '1 Two']);
    expect(editor.view.dom.querySelector('.nn-toc button')).toBe(button);
    editor.commands.setContent(doc(toc, p('x')));
    await settle();
    expect(entries(editor)).toEqual([]);
    expect(editor.view.dom.querySelector('.nn-toc')?.textContent).toContain('will be listed here');
  });

  it('puts the cursor into the heading that is chosen, and changes nothing', () => {
    const page = pageOf(doc(toc, h(1, 'Same'), p('x'), h(1, 'Same'), p('y')));
    const before = bytesOf(page);
    const editor = openPage(page);
    editor.view.dom.querySelectorAll<HTMLButtonElement>('.nn-toc button')[1]?.click();
    expect(editor.state.selection.$from.parent).toBe(editor.state.doc.child(3));
    expect(bytesOf(page)).toBe(before);
  });

  it('stops listening with its block', async () => {
    const editor = open(toc, h(1, 'One'), p('x'));
    const dom = editor.view.dom.querySelector('.nn-toc');
    editor.commands.deleteRange({ from: 0, to: 1 });
    editor.commands.insertContentAt(1, 'New ');
    await settle();
    expect(dom?.textContent).toBe('One');
  });
});

describe('the breadcrumb', () => {
  const pg = (id: string, title: string, parentId: string | null, icon?: string): PageDto => ({
    id,
    title,
    parentId,
    kind: 'page',
    ...(icon === undefined ? {} : { icon }),
  });
  const PAGES = [pg('a', 'Home', null, '🏠'), pg('b', 'Plans', 'a'), pg('c', 'Trip', 'b')];
  const surface = (overrides: Partial<MentionSurface> = {}): MentionSurface => ({
    workspaceId: 'w',
    subject: 'alice',
    pageId: 'c',
    pages: PAGES,
    pagesStatus: 'ready',
    recentPageIds: [],
    openPage: () => undefined,
    createChildPage: () => Promise.resolve(null),
    ...overrides,
  });
  const block = other('breadcrumb')();
  const show = (pages: MentionState): Editor => {
    const element = document.createElement('div');
    document.body.append(element);
    const page = pageOf(doc(block, p('x')));
    const editor = createPageEditor({ element, doc: page, editable: true, mentions: pages });
    cleanups.push(() => {
      editor.destroy();
      element.remove();
    });
    return editor;
  };
  const crumbs = (root: ParentNode) =>
    [...root.querySelectorAll('.nn-breadcrumb li')].map((item) => item.textContent);

  it('names the pages around this one, opens them, and follows a new title', () => {
    const openPage = vi.fn();
    const pages = new MentionState(surface({ openPage }));
    const { dom } = show(pages).view;
    expect(crumbs(dom)).toEqual(['🏠Home', 'Plans', 'Trip']);
    expect(dom.querySelector('[aria-current="page"]')?.textContent).toBe('Trip');
    dom.querySelector<HTMLButtonElement>('[data-page-id="a"]')?.click();
    expect(openPage.mock.calls).toEqual([['a']]);
    pages.update(surface({ pages: [pg('a', 'House', null), ...PAGES.slice(1)] }));
    expect(crumbs(dom)).toEqual(['House', 'Plans', 'Trip']);
  });

  it.each([
    ['at the top level', { pageId: 'a' }, 'This page is at the top level'],
    ['that is not loaded yet', { pages: [] }, 'Breadcrumb'],
    ['whose parent cannot be read', { pages: [pg('c', 'Trip', 'secret')] }, 'Breadcrumb'],
    [
      'of a row in a database',
      { pages: [{ ...pg('c', 'Row', null), kind: 'database_row' as const }] },
      'Breadcrumb',
    ],
  ])('has a neutral text for a page %s', (_name, overrides, text) => {
    const pages = new MentionState(surface(overrides));
    expect(breadcrumbDisplay(pages)).toEqual({ kind: 'label', text });
    expect(show(pages).view.dom.querySelector('.nn-breadcrumb')?.textContent).toBe(text);
  });

  it('is the path for a reader, or its name when the pages are not known', () => {
    expect(crumbs(read([block], new MentionState(surface())))).toEqual(['🏠Home', 'Plans', 'Trip']);
    expect(read([block]).textContent).toBe('Breadcrumb');
  });
});

describe('a reader, for a page that this version must not edit', () => {
  it.each([
    ['tableOfContents', other('tableOfContents')(), 'will be listed here'],
    ['breadcrumb', other('breadcrumb')(), 'Breadcrumb'],
    ['equation', equation('\\frac{a}{b}'), '\\frac{a}{b}'],
    ['an invalid equation', equation('\\frac{a}'), '\\frac{a}'],
    ['an empty equation', equation(null), 'Empty equation'],
    ['video', media('video', URL_A, 'Tour'), 'Tour'],
    ['audio', media('audio', URL_A), URL_A],
    ['pdf', media('pdf', URL_A, 'Report'), 'Report'],
    ['a video that is not safe', media('video', 'javascript:alert(1)'), 'javascript:alert(1)'],
  ])('shows %s as text or a link, and loads nothing', (_name, block, text) => {
    const element = read([block, p('end')]);
    expect(element.textContent).toContain(text);
    expect(element.textContent).toContain('end');
    expect(element.querySelector(PLAYERS)).toBeNull();
    expect(element.querySelector('[contenteditable="true"]')).toBeNull();
  });

  it('has a safe link to media, and none to an address that is not safe', () => {
    for (const type of MEDIA_TYPES) {
      const link = read([media(type, URL_A)]).querySelector('a');
      expect(link?.getAttribute('href')).toBe(URL_A);
      expect(link?.rel).toBe('noopener noreferrer');
      expect(read([media(type, 'javascript:x')]).querySelector('a')).toBeNull();
    }
  });

  it('lists the headings', () => {
    const element = read([other('tableOfContents')(), h(1, 'One'), h(2, 'Two')]);
    const entries = [...element.querySelectorAll('.nn-toc li')].map((item) => item.textContent);
    expect(entries).toEqual(['One', 'Two']);
  });
});

describe('copied blocks', () => {
  const BLOCKS = [
    other('tableOfContents')(),
    other('breadcrumb')(),
    equation('a < b & "c"'),
    media('video', URL_A, 'Tour'),
    media('audio', 'javascript:alert(1)', '<b>'),
    media('pdf', URL_A),
  ];

  it('are the same after pasting, and their HTML has no player and no script address', () => {
    const editor = open(...BLOCKS);
    const html = editor.getHTML();
    expect(html).not.toMatch(/<(?:video|audio|iframe|object|embed|script|b)\b/);
    expect(html).not.toMatch(/href="javascript/);
    const copy = open(p());
    copy.commands.setContent(html);
    expect(copy.getJSON().content?.slice(0, BLOCKS.length)).toEqual(editor.getJSON().content);
  });

  it('have a text', () => {
    const text = open(...BLOCKS).getText();
    for (const part of ['a < b & "c"', `Tour\n${URL_A}`]) expect(text).toContain(part);
  });
});

describe('controls of the blocks', () => {
  it('only work where the page can be edited, and removing is one step of undo', () => {
    const editor = open(equation('x'), media('pdf', URL_A, 'Report'), p('y'));
    const button = (name: string) =>
      editor.view.dom.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`);
    editor.setEditable(false);
    for (const name of ['Edit equation x', 'Remove equation x', 'Edit PDF Report'])
      expect(button(name)?.disabled, name).toBe(true);
    editor.setEditable(true);
    button('Remove equation x')?.click();
    expect(outline(editor.state.doc)).toEqual(['pdf', 'paragraph y']);
    editor.commands.undo();
    expect(outline(editor.state.doc)).toEqual(['equation', 'pdf', 'paragraph y']);
    button('Edit PDF Report')?.click();
    const { selection } = editor.state;
    expect(selection instanceof NodeSelection && selection.node.type.name).toBe('pdf');
  });

  it('leave the clicks and keys of a player to the player', () => {
    const editor = open(media('audio', URL_A), p('y'));
    const before = editor.state.selection;
    editor.view.dom
      .querySelector('audio')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    expect(editor.state.selection.eq(before)).toBe(true);
    expect(outline(editor.state.doc)).toEqual(['audio', 'paragraph y']);
  });
});

it('a new block takes the place of an empty line, in one step of undo', () => {
  for (const name of ['tableOfContents', 'breadcrumb', 'equation', 'video', 'audio', 'pdf']) {
    const editor = open(p('a'), p());
    editor.commands.setTextSelection(4);
    expect(insertLeaf(editor, 4, name)).toBe(true);
    expect(outline(editor.state.doc)).toEqual(['paragraph a', name, 'paragraph']);
    editor.commands.undo();
    expect(outline(editor.state.doc)).toEqual(['paragraph a', 'paragraph']);
  }
  expect(insertLeaf(open(p()), 1, 'hologram')).toBe(false);
});
