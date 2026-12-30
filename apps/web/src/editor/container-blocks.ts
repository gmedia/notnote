import { Node, mergeAttributes } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import type { NodeView } from '@tiptap/pm/view';
import type { Node as ProseMirrorNode, ResolvedPos } from '@tiptap/pm/model';
import { createEmojiMenu } from './emoji-menu.js';
import { isFromSharedContent } from './remote-changes.js';
import { CONTROL_CLASS, createControl, ignoresMutation, stopsEvent } from './view-controls.js';

export const DEFAULT_CALLOUT_ICON = '💡';

/** How deep the block of this type is whose own text has the cursor, or null. */
function depthOfLead($from: ResolvedPos, name: string): number | null {
  const depth = $from.depth - 1;
  if (depth < 1 || !$from.parent.isTextblock) return null;
  return $from.node(depth).type.name === name && $from.index(depth) === 0 ? depth : null;
}

/** At the start of its own text, Backspace removes the block around the content. */
function unwrapAtStart(editor: Editor, name: string): boolean {
  const { selection, tr } = editor.state;
  const { $from, empty } = selection;
  const depth = depthOfLead($from, name);
  if (!empty || depth === null || $from.parentOffset !== 0) return false;
  const pos = $from.before(depth);
  tr.replaceWith(pos, $from.after(depth), $from.node(depth).content);
  tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
  editor.view.dispatch(tr.scrollIntoView());
  return true;
}

/** Without this, Enter in an empty line between two others would cut the block in two. */
function splitEmptyLine(editor: Editor, name: string): boolean {
  const { $from, empty } = editor.state.selection;
  const depth = $from.depth - 1;
  if (!empty || depth < 1 || $from.node(depth).type.name !== name) return false;
  const index = $from.index(depth);
  if ($from.parent.content.size > 0 || index === 0) return false;
  return index < $from.node(depth).childCount - 1 && editor.commands.splitBlock();
}

/** Whether a toggle is open is a matter of the view: it is not stored and not shared. */
export function toggleElement(editor: Editor, pos: number): HTMLElement | null {
  const dom = editor.view.nodeDOM(pos);
  return dom instanceof HTMLElement && dom.dataset['type'] === 'toggle' ? dom : null;
}

export function isToggleOpen(dom: HTMLElement): boolean {
  return dom.dataset['open'] === 'true';
}

function createToggleView(
  editor: Editor,
  initial: ProseMirrorNode,
  getPos: () => number | undefined,
): NodeView {
  let node = initial;
  const dom = document.createElement('div');
  dom.className = 'nn-toggle';
  dom.dataset['type'] = 'toggle';
  const button = createControl('', 'nn-toggle-button');
  const contentDOM = document.createElement('div');
  contentDOM.className = 'nn-toggle-content';
  dom.append(button, contentDOM);

  const setOpen = (open: boolean): void => {
    dom.dataset['open'] = String(open);
    button.setAttribute('aria-expanded', String(open));
    button.setAttribute('aria-label', open ? 'Collapse toggle' : 'Expand toggle');
  };
  // A new toggle is there to be filled. One in a page that is opened hides its details.
  setOpen(!isFromSharedContent(editor.view.state));

  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', () => {
    const open = !isToggleOpen(dom);
    setOpen(open);
    const pos = getPos();
    if (open || pos === undefined) return;
    const { from } = editor.state.selection;
    const leadEnd = pos + 1 + (node.firstChild?.nodeSize ?? 0);
    if (from <= leadEnd || from >= pos + node.nodeSize) return;
    // The cursor cannot stay in text that is hidden.
    const { tr } = editor.state;
    editor.view.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(leadEnd - 1), -1)));
  });

  return {
    dom,
    contentDOM,
    update: (updated) => {
      if (updated.type !== node.type) return false;
      node = updated;
      return true;
    },
    ignoreMutation: ignoresMutation(contentDOM),
    stopEvent: stopsEvent(button),
  };
}

/**
 * The first block is the title. Every list of blocks is a valid toggle, so whatever two people do
 * to it at the same time, the merged result fits the schema and nothing has to be deleted.
 */
export const Toggle = Node.create({
  name: 'toggle',
  group: 'block',
  content: 'block+',
  defining: true,
  parseHTML: () => [{ tag: 'div[data-type="toggle"]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'toggle' }),
    0,
  ],
  addNodeView() {
    return ({ editor, node, getPos }) => createToggleView(editor, node, getPos);
  },
  addKeyboardShortcuts() {
    const { editor, name } = this;
    return {
      Backspace: () => unwrapAtStart(editor, name),
      Enter: () => {
        const { $from, empty } = editor.state.selection;
        const depth = depthOfLead($from, name);
        if (depth === null) return splitEmptyLine(editor, name);
        const dom = toggleElement(editor, $from.before(depth));
        if (dom === null || isToggleOpen(dom)) return false;
        if (!empty || $from.parentOffset < $from.parent.content.size) {
          dom.querySelector('button')?.click();
          return false;
        }
        // The title of a closed toggle is one line of the page. The next line comes after it.
        const pos = $from.after(depth);
        const chain = editor.chain().insertContentAt(pos, { type: 'paragraph' });
        return chain.setTextSelection(pos + 1).run();
      },
      'Mod-Enter': () => {
        const { $from } = editor.state.selection;
        for (let depth = $from.depth; depth > 0; depth -= 1) {
          if ($from.node(depth).type.name !== name) continue;
          toggleElement(editor, $from.before(depth))?.querySelector('button')?.click();
          return true;
        }
        return false;
      },
    };
  },
});

function iconOf(node: ProseMirrorNode): string {
  const icon: unknown = node.attrs['icon'];
  return typeof icon === 'string' && icon !== '' ? icon : DEFAULT_CALLOUT_ICON;
}

function createCalloutView(
  editor: Editor,
  initial: ProseMirrorNode,
  getPos: () => number | undefined,
): NodeView {
  let node = initial;
  let menu: HTMLElement | null = null;
  const dom = document.createElement('div');
  dom.className = 'nn-callout';
  dom.dataset['type'] = 'callout';
  const head = document.createElement('div');
  head.className = 'nn-callout-head';
  head.contentEditable = 'false';
  const button = createControl('', `nn-callout-icon ${CONTROL_CLASS}`);
  button.setAttribute('aria-haspopup', 'menu');
  button.disabled = !editor.options.editable;
  head.append(button);
  const contentDOM = document.createElement('div');
  contentDOM.className = 'nn-callout-content';
  dom.append(head, contentDOM);

  const render = (): void => {
    button.textContent = iconOf(node);
    button.setAttribute('aria-label', `Change icon ${iconOf(node)}`);
  };
  render();

  const close = (byKeyboard = false): void => {
    const open = menu;
    menu = null;
    button.setAttribute('aria-expanded', 'false');
    open?.remove();
    if (byKeyboard) button.focus();
  };
  const pick = (icon: string): void => {
    close();
    const pos = getPos();
    if (pos === undefined || !editor.isEditable) return;
    editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, 'icon', icon));
    editor.view.focus();
  };
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', () => {
    if (menu !== null) {
      close();
      return;
    }
    if (!editor.isEditable) return;
    menu = createEmojiMenu(pick, close);
    head.append(menu);
    button.setAttribute('aria-expanded', 'true');
    menu.querySelector('button')?.focus();
  });

  return {
    dom,
    contentDOM,
    update: (updated) => {
      if (updated.type !== node.type) return false;
      node = updated;
      render();
      return true;
    },
    ignoreMutation: ignoresMutation(contentDOM),
    stopEvent: stopsEvent(head),
    destroy: () => close(),
  };
}

export const Callout = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,
  addAttributes: () => ({
    icon: {
      default: DEFAULT_CALLOUT_ICON,
      parseHTML: (element: HTMLElement) => element.dataset['icon'] ?? DEFAULT_CALLOUT_ICON,
      renderHTML: (attributes: Record<string, unknown>) => ({ 'data-icon': attributes['icon'] }),
    },
  }),
  parseHTML: () => [{ tag: 'div[data-type="callout"]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'callout' }),
    0,
  ],
  addNodeView() {
    return ({ editor, node, getPos }) => createCalloutView(editor, node, getPos);
  },
  addKeyboardShortcuts() {
    return {
      Backspace: () => unwrapAtStart(this.editor, this.name),
      Enter: () => splitEmptyLine(this.editor, this.name),
    };
  },
});
