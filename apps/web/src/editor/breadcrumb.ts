import { Extension } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import type { NodeView } from '@tiptap/pm/view';
import { ancestorPages } from '../destinations.js';
import type { MentionState } from '../page-mentions.js';
import { pageDisplayTitle } from '../tree-model.js';
import type { PageDto } from '../types.js';
import { createLeafView } from './file-box.js';

export const BREADCRUMB_LABEL = 'Breadcrumb';

interface Crumb {
  readonly id: string;
  readonly title: string;
  readonly icon: string | null;
}

export type BreadcrumbDisplay =
  | {
      readonly kind: 'path';
      readonly ancestors: readonly Crumb[];
      readonly current: Crumb;
    }
  /** There is no path, or nobody knows it yet. */
  | { readonly kind: 'label'; readonly text: string };

const crumbOf = ({ id, title, icon }: PageDto): Crumb => ({
  id,
  title: pageDisplayTitle(title),
  icon: icon ?? null,
});

/**
 * The path of the page with the block, from the list of pages that the user can read. That list has
 * the new titles at once, and it is also right for a row that is open beside its table.
 */
export function breadcrumbDisplay({ pages, surface }: MentionState): BreadcrumbDisplay {
  const current = pages.find(({ id }) => id === surface.pageId);
  const ancestors = ancestorPages(pages, surface.pageId).map(crumbOf);
  if (current !== undefined && ancestors.length > 0) {
    return { kind: 'path', ancestors, current: crumbOf(current) };
  }
  const isTop = current?.kind === 'page' && current.parentId === null;
  return { kind: 'label', text: isTop ? 'This page is at the top level' : BREADCRUMB_LABEL };
}

function crumbContent({ title, icon }: Crumb): (Node | string)[] {
  if (icon === null) return [title];
  const emoji = document.createElement('span');
  emoji.className = 'nn-page-emoji';
  emoji.setAttribute('aria-hidden', 'true');
  emoji.textContent = icon;
  return [emoji, title];
}

function createBreadcrumbView(initial: ProseMirrorNode, pages: MentionState): NodeView {
  const dom = document.createElement('nav');
  dom.className = 'nn-breadcrumb';
  dom.dataset['type'] = 'breadcrumb';
  dom.setAttribute('aria-label', 'Path of this page');
  let shown = '';

  const createItem = (...content: readonly (Node | string)[]): HTMLElement => {
    const item = document.createElement('li');
    item.append(...content);
    return item;
  };
  const render = (): void => {
    const display = breadcrumbDisplay(pages);
    // A button that is replaced between pressing and releasing the mouse gets no click.
    const key = JSON.stringify(display);
    if (key === shown) return;
    shown = key;
    dom.dataset['state'] = display.kind;
    if (display.kind === 'label') {
      dom.textContent = display.text;
      return;
    }
    const focused = dom.contains(document.activeElement)
      ? document.activeElement?.getAttribute('data-page-id')
      : null;
    const list = document.createElement('ol');
    for (const crumb of display.ancestors) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset['pageId'] = crumb.id;
      button.append(...crumbContent(crumb));
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', () => pages.openPage(crumb.id));
      list.append(createItem(button));
    }
    const current = createItem(...crumbContent(display.current));
    current.setAttribute('aria-current', 'page');
    list.append(current);
    dom.replaceChildren(list);
    for (const button of list.querySelectorAll('button')) {
      if (button.dataset['pageId'] === focused) button.focus();
    }
  };

  render();
  const unsubscribe = pages.subscribe(render);
  return createLeafView(dom, render, unsubscribe, initial).view;
}

export interface BreadcrumbViewsOptions {
  /** The pages and how to open them, the same as for mentions. */
  readonly pages: MentionState | null;
}

/** Shows the path of the page in its breadcrumb blocks, also when the page is read-only. */
export const BreadcrumbViews = Extension.create<BreadcrumbViewsOptions>({
  name: 'breadcrumbViews',
  addOptions: () => ({ pages: null }),
  addProseMirrorPlugins() {
    const { pages } = this.options;
    if (pages === null) return [];
    return [
      new Plugin({
        props: { nodeViews: { breadcrumb: (node) => createBreadcrumbView(node, pages) } },
      }),
    ];
  },
});
