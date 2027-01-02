import { Extension } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { NodeSelection, Plugin } from '@tiptap/pm/state';
import type { NodeView } from '@tiptap/pm/view';
import type { MentionState } from '../page-mentions.js';
import { pageDisplayTitle } from '../tree-model.js';
import type { PageDto } from '../types.js';
import { textOf } from './file-blocks.js';
import { createLeafView } from './file-box.js';
import { insertLeafAt } from './insert-blocks.js';
import { createLineIcon } from './line-icon.js';

export const NEW_CHILD_PAGE_TITLE = 'Untitled';
/** Shown until it is known whether the user may read the page. */
const UNCONFIRMED_TITLE = 'Page';

type Attributes = Readonly<Record<string, unknown>>;

export interface ChildPageDisplay {
  readonly title: string;
  /** The emoji of the page, or null for the page symbol. */
  readonly icon: string | null;
  /** The page that a click opens, or null. */
  readonly opens: string | null;
}

/**
 * What the block shows: the current title of a page that the user can read. The stored title is only
 * used when nothing speaks against it, because it can name a page that the user must not know.
 */
export function childPageDisplay(attrs: Attributes, pages: MentionState): ChildPageDisplay {
  const pageId = textOf(attrs, 'pageId');
  const stored = pageDisplayTitle(textOf(attrs, 'title'));
  // An import can name a page that it did not create.
  if (pageId === '') return { title: stored, icon: null, opens: null };
  const display = pages.display({ id: pageId, kind: 'page', label: stored });
  const icon = pages.pages.find(({ id }) => id === pageId)?.icon ?? null;
  if (display.kind === 'unavailable') return { title: display.text, icon, opens: null };
  const isUnconfirmed = display.kind === 'label' && pages.isVerifying(pageId);
  return { title: isUnconfirmed ? UNCONFIRMED_TITLE : display.text, icon, opens: pageId };
}

/** Puts the block of a page that was just created at a place in the text. */
export function insertChildPage(editor: Editor, pos: number, { id, title }: PageDto): boolean {
  const { childPage } = editor.schema.nodes;
  if (childPage === undefined) return false;
  return insertLeafAt(editor, pos, childPage.create({ pageId: id, title }));
}

function glyphOf(icon: string | null): Element {
  if (icon === null) return createLineIcon('page');
  const emoji = document.createElement('span');
  emoji.className = 'nn-page-emoji';
  emoji.setAttribute('aria-hidden', 'true');
  emoji.textContent = icon;
  return emoji;
}

function createChildPageView(initial: ProseMirrorNode, pages: MentionState): NodeView {
  const dom = document.createElement('div');
  dom.className = 'nn-child-page';
  dom.dataset['type'] = 'childPage';
  let shown = '';

  const render = ({ attrs }: ProseMirrorNode): void => {
    const { title, icon, opens } = childPageDisplay(attrs, pages);
    // A button that is replaced between pressing and releasing the mouse gets no click.
    const key = JSON.stringify([title, icon, opens]);
    if (key === shown) return;
    shown = key;
    const hadFocus = dom.contains(document.activeElement);
    const label = document.createElement('span');
    label.className = 'nn-child-page-title';
    label.textContent = title;
    dom.dataset['available'] = String(opens !== null);
    if (opens === null) {
      delete dom.dataset['pageId'];
      dom.replaceChildren(glyphOf(icon), label);
      return;
    }
    dom.dataset['pageId'] = opens;
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-label', `Open page ${title}`);
    button.append(glyphOf(icon), label);
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => pages.openPage(opens));
    dom.replaceChildren(button);
    if (hadFocus) button.focus();
  };

  const { view, renderAgain } = createLeafView(dom, render, () => unsubscribe(), initial);
  const unsubscribe = pages.subscribe(renderAgain);
  render(initial);
  return view;
}

export interface ChildPageViewsOptions {
  /** Titles, access and opening of pages, the same as for mentions. */
  readonly pages: MentionState | null;
}

/** Shows the current titles of the pages in a page, also when it is read-only. */
export const ChildPageViews = Extension.create<ChildPageViewsOptions>({
  name: 'childPageViews',
  addOptions: () => ({ pages: null }),
  addKeyboardShortcuts() {
    const { pages } = this.options;
    return {
      Enter: () => {
        const { selection } = this.editor.state;
        if (pages === null || !(selection instanceof NodeSelection)) return false;
        if (selection.node.type.name !== 'childPage') return false;
        const { opens } = childPageDisplay(selection.node.attrs, pages);
        if (opens === null) return false;
        pages.openPage(opens);
        return true;
      },
    };
  },
  addProseMirrorPlugins() {
    const { pages } = this.options;
    if (pages === null) return [];
    return [
      new Plugin({
        props: { nodeViews: { childPage: (node) => createChildPageView(node, pages) } },
      }),
    ];
  },
});
