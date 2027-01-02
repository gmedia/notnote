import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { NodeView } from '@tiptap/pm/view';
import { createBlockActions } from './block-actions.js';
import type { Block } from './block-tree.js';
import { textOf } from './file-blocks.js';
import { createLeafView } from './file-box.js';
import { insertLeaf, updateLeaf } from './insert-blocks.js';
import { createLineIcon } from './line-icon.js';
import { imageUrl, readLinkInput } from './links.js';

type Attributes = Readonly<Record<string, unknown>>;

export interface BookmarkAttributes {
  readonly url: string;
  readonly title: string | null;
  readonly description: string | null;
}

/** What a user typed. */
export interface BookmarkInput {
  readonly url: string;
  readonly title: string;
  readonly description: string;
}

/** Everything around a link that leaves the app: a new tab that learns nothing about this one. */
export const LINK_ATTRIBUTES = {
  target: '_blank',
  rel: 'noopener noreferrer',
  referrerpolicy: 'no-referrer',
} as const;

/** Reads the form of a bookmark. Null if the address is not one of the web. */
export function readBookmark({
  url,
  title,
  description,
}: BookmarkInput): BookmarkAttributes | null {
  const address = imageUrl(readLinkInput(url));
  if (address === null) return null;
  return { url: address, title: title.trim() || null, description: description.trim() || null };
}

export interface BookmarkDisplay {
  /** The address that a click opens. Null if the stored one is missing or not one of the web. */
  readonly href: string | null;
  readonly title: string;
  readonly description: string;
  /** The line below: where the link leads, or what is wrong with it. */
  readonly place: string;
}

export function bookmarkDisplay(attrs: Attributes): BookmarkDisplay {
  const stored = textOf(attrs, 'url').trim();
  const title = textOf(attrs, 'title').trim();
  const description = textOf(attrs, 'description').trim();
  const href = imageUrl(stored);
  if (href === null) {
    const place = stored === '' ? 'No address' : `This address cannot be opened: ${stored}`;
    return { href, title: title || 'Bookmark', description, place };
  }
  const { host, hostname } = new URL(href);
  return { href, title: title || hostname, description, place: host };
}

/** The bookmark in a text without formats. */
export function bookmarkText(attrs: Attributes): string {
  return [textOf(attrs, 'title'), textOf(attrs, 'url')].filter((text) => text !== '').join('\n');
}

export function insertBookmark(editor: Editor, pos: number, attrs: BookmarkAttributes): boolean {
  return insertLeaf(editor, pos, 'bookmark', { ...attrs });
}

export function updateBookmark(editor: Editor, block: Block, attrs: BookmarkAttributes): boolean {
  return updateLeaf(editor, block, { ...attrs });
}

function part(className: string, text: string): HTMLElement {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = text;
  return element;
}

export function createBookmarkView(
  editor: Editor,
  initial: ProseMirrorNode,
  getPos: () => number | undefined,
): NodeView {
  const dom = document.createElement('div');
  dom.className = 'nn-bookmark';
  dom.dataset['type'] = 'bookmark';

  const actions = createBlockActions(editor, getPos);
  const render = ({ attrs }: ProseMirrorNode): void => {
    const { href, title, description, place } = bookmarkDisplay(attrs);
    const body = document.createElement(href === null ? 'div' : 'a');
    body.className = 'nn-bookmark-body';
    if (href !== null) {
      for (const [name, value] of Object.entries({ href, ...LINK_ATTRIBUTES })) {
        body.setAttribute(name, value);
      }
      body.draggable = false;
    }
    const line = part('nn-bookmark-place', '');
    if (href !== null) line.append(createLineIcon('external'));
    line.append(part('nn-bookmark-address', place));
    body.append(
      part('nn-bookmark-title', title),
      ...(description === '' ? [] : [part('nn-bookmark-description', description)]),
      line,
    );
    dom.dataset['state'] = href === null ? 'broken' : 'link';
    actions.nameBlock(`bookmark ${title}`);
    dom.replaceChildren(body, actions.dom);
  };

  const { view } = createLeafView(dom, render, () => undefined, initial);
  render(initial);
  return view;
}
