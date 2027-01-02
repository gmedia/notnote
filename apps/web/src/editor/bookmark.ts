import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { NodeSelection } from '@tiptap/pm/state';
import type { NodeView } from '@tiptap/pm/view';
import { deleteBlockCommand } from './block-commands.js';
import type { Block } from './block-tree.js';
import { textOf } from './file-blocks.js';
import { createLeafView } from './file-box.js';
import { insertLeafAt } from './insert-blocks.js';
import { createLineIcon } from './line-icon.js';
import { imageUrl, readLinkInput } from './links.js';
import { CONTROL_CLASS, createControl } from './view-controls.js';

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
  const { bookmark } = editor.schema.nodes;
  return bookmark !== undefined && insertLeafAt(editor, pos, bookmark.create({ ...attrs }));
}

/** Changes a bookmark that is still the same as when the user began to edit it. */
export function updateBookmark(editor: Editor, block: Block, attrs: BookmarkAttributes): boolean {
  const { pos, node } = block;
  if (editor.isDestroyed || !editor.isEditable) return false;
  if (editor.state.doc.nodeAt(pos) !== node) return false;
  const { tr } = editor.state;
  tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs });
  editor.view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, pos)));
  editor.view.focus();
  return true;
}

/** Says in a transaction that the user wants to edit the selected bookmark. */
export const EDIT_BOOKMARK = 'editBookmark';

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

  const edit = createControl('', CONTROL_CLASS);
  edit.textContent = 'Edit';
  edit.addEventListener('click', () => {
    const pos = getPos();
    if (pos === undefined || !editor.isEditable) return;
    const { tr } = editor.state;
    tr.setSelection(NodeSelection.create(tr.doc, pos)).setMeta(EDIT_BOOKMARK, true);
    editor.view.dispatch(tr);
  });
  const remove = createControl('', CONTROL_CLASS);
  remove.textContent = 'Remove';
  remove.addEventListener('click', () => {
    const pos = getPos();
    const node = pos === undefined ? null : editor.state.doc.nodeAt(pos);
    if (pos !== undefined && node !== null) deleteBlockCommand(editor, { pos, node });
  });
  const actions = document.createElement('span');
  actions.className = 'nn-bookmark-actions';
  for (const control of [edit, remove]) {
    control.disabled = !editor.options.editable;
    control.addEventListener('mousedown', (event) => event.preventDefault());
    actions.append(control);
  }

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
    edit.setAttribute('aria-label', `Edit bookmark ${title}`);
    remove.setAttribute('aria-label', `Remove bookmark ${title}`);
    dom.replaceChildren(body, actions);
  };

  const { view } = createLeafView(dom, render, () => undefined, initial);
  render(initial);
  return view;
}
