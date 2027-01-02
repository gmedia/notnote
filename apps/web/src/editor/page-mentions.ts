import { Extension } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode, Slice } from '@tiptap/pm/model';
import { NodeSelection, Plugin, TextSelection } from '@tiptap/pm/state';
import type { NodeView } from '@tiptap/pm/view';
import { INACTIVE_MENTION_TRIGGER, MentionState, parseMentionTrigger } from '../page-mentions.js';
import type { MentionTrigger } from '../page-mentions.js';
import { pageDisplayTitle } from '../tree-model.js';
import { bookmarkText } from './bookmark.js';
import { childPageDisplay } from './child-page.js';
import type { PageDto } from '../types.js';

/** The `@` or `[[` before the cursor with the text after it. */
export function readMentionTrigger({ state, isEditable }: Editor): MentionTrigger {
  const { $from, empty } = state.selection;
  if (!empty || !isEditable || $from.parent.type.spec.code) return INACTIVE_MENTION_TRIGGER;
  const text = state.doc.textBetween($from.start(), $from.pos, undefined, '\ufffc');
  return parseMentionTrigger(text);
}

/** Replaces the typed trigger with the mention node and a space, in one undoable step. */
export function insertPageMention(editor: Editor, trigger: MentionTrigger, page: PageDto): boolean {
  if (editor.isDestroyed || !editor.isEditable || !trigger.active) return false;
  const { selection, schema } = editor.state;
  const mentionType = schema.nodes['mention'];
  if (mentionType === undefined) return false;
  const from = selection.from - trigger.triggerLength;
  if (from < selection.$from.start()) return false;
  const node = mentionType.create({
    id: page.id,
    kind: 'page',
    label: pageDisplayTitle(page.title),
  });
  const space = schema.text(' ');
  const { tr } = editor.state;
  tr.replaceWith(from, selection.from, [node, space]);
  tr.setSelection(TextSelection.near(tr.doc.resolve(from + node.nodeSize + space.nodeSize)));
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
  return true;
}

function mentionText(slice: Slice, state: MentionState): string {
  return slice.content.textBetween(0, slice.content.size, '\n\n', (leaf) => {
    if (leaf.type.name === 'mention') return state.display(leaf.attrs).text;
    if (leaf.type.name === 'childPage') return childPageDisplay(leaf.attrs, state).title;
    if (leaf.type.name === 'bookmark') return bookmarkText(leaf.attrs);
    if (leaf.type.name === 'hardBreak') return '\n';
    return leaf.textContent;
  });
}

function createMentionView(initial: ProseMirrorNode, state: MentionState): NodeView {
  let node = initial;
  let display = state.display(node.attrs);
  const dom = document.createElement('span');
  dom.className = 'nn-mention';
  dom.dataset['type'] = 'mention';
  dom.contentEditable = 'false';

  const render = (): void => {
    display = state.display(node.attrs);
    dom.textContent = display.text;
    dom.dataset['state'] = display.kind;
    dom.dataset['available'] = display.openable ? 'true' : 'false';
    const id = typeof node.attrs['id'] === 'string' ? node.attrs['id'] : '';
    if (display.kind === 'label') dom.dataset['label'] = display.text;
    else delete dom.dataset['label'];
    if (display.openable && id !== '') {
      dom.dataset['pageId'] = display.kind === 'page' ? display.pageId : id;
      dom.setAttribute('role', 'link');
      dom.tabIndex = 0;
      dom.setAttribute('aria-label', `Open page ${display.text}`);
    } else {
      delete dom.dataset['pageId'];
      dom.removeAttribute('role');
      dom.removeAttribute('tabindex');
      dom.removeAttribute('aria-label');
    }
  };

  const open = (): void => {
    const id = typeof node.attrs['id'] === 'string' ? node.attrs['id'] : '';
    if (id === '' || !display.openable) return;
    state.openPage(id);
  };
  const onClick = (event: MouseEvent): void => {
    if (!display.openable) return;
    event.preventDefault();
    event.stopPropagation();
    open();
  };
  const onMouseDown = (event: MouseEvent): void => {
    if (!display.openable) return;
    event.preventDefault();
    event.stopPropagation();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' || !display.openable) return;
    event.preventDefault();
    event.stopPropagation();
    open();
  };

  dom.addEventListener('click', onClick);
  dom.addEventListener('mousedown', onMouseDown);
  dom.addEventListener('keydown', onKeyDown);
  const unsubscribe = state.subscribe(render);
  render();

  return {
    dom,
    update: (updated) => {
      if (updated.type !== node.type) return false;
      node = updated;
      render();
      return true;
    },
    ignoreMutation: () => true,
    stopEvent: (event) => event.target instanceof Node && dom.contains(event.target),
    destroy: () => {
      unsubscribe();
      dom.removeEventListener('click', onClick);
      dom.removeEventListener('mousedown', onMouseDown);
      dom.removeEventListener('keydown', onKeyDown);
    },
  };
}

function emptyMentionState(): MentionState {
  return new MentionState({
    workspaceId: '',
    subject: '',
    pageId: '',
    pages: [],
    pagesStatus: 'idle',
    recentPageIds: [],
    openPage: () => undefined,
    createChildPage: () => Promise.resolve(null),
  });
}

export interface PageMentionViewsOptions {
  readonly state: MentionState;
}

/** Shows mentions with the current title and lets them open their page, also in a read-only page. */
export const PageMentionViews = Extension.create<PageMentionViewsOptions>({
  name: 'pageMentionViews',
  // Before the core text serializer, which would use only the stored label.
  priority: 1000,
  addOptions() {
    return { state: emptyMentionState() };
  },
  addKeyboardShortcuts() {
    const { state } = this.options;
    return {
      Enter: () => {
        const { selection } = this.editor.state;
        if (!(selection instanceof NodeSelection)) return false;
        const node = selection.node;
        if (node.type.name !== 'mention') return false;
        const id = typeof node.attrs['id'] === 'string' ? node.attrs['id'] : '';
        if (id === '' || !state.display(node.attrs).openable) return false;
        state.openPage(id);
        return true;
      },
    };
  },
  addProseMirrorPlugins() {
    const { state } = this.options;
    return [
      new Plugin({
        props: {
          nodeViews: {
            mention: (node) => createMentionView(node, state),
          },
          clipboardTextSerializer: (slice) => mentionText(slice, state),
        },
      }),
    ];
  },
});
