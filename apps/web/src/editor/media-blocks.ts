import { Node, mergeAttributes } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import { CodeBlock } from '@tiptap/extension-code-block';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { NodeView } from '@tiptap/pm/view';
import { languageChoices } from './code-languages.js';
import { FILE_ATTRIBUTES } from './file-blocks.js';
import { createFileView } from './file-view.js';
import { createImageView } from './image-view.js';
import { imageUrl } from './links.js';
import { storedAttributes } from './planned-blocks.js';
import { CONTROL_CLASS, ignoresMutation, stopsEvent } from './view-controls.js';

function textAttribute(node: ProseMirrorNode, name: string): string | null {
  const value: unknown = node.attrs[name];
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * An image at an address of the web, or an uploaded one. An uploaded image has no address in the
 * page: the browser loads it with the token of the reader.
 */
export const ImageBlock = Node.create({
  name: 'image',
  group: 'block',
  atom: true,
  addAttributes: () => ({
    src: { default: null },
    alt: { default: null },
    ...storedAttributes(['name', ...FILE_ATTRIBUTES]),
  }),
  parseHTML: () => [
    { tag: 'img[data-file-id], img[data-upload-id]' },
    {
      tag: 'img[src]',
      getAttrs: (dom) => (imageUrl(dom.getAttribute('src')) === null ? false : null),
    },
  ],
  renderHTML: ({ HTMLAttributes }) => {
    const { src, ...attributes } = HTMLAttributes;
    const policy = { referrerpolicy: 'no-referrer', loading: 'lazy' };
    return ['img', mergeAttributes(policy, attributes, { src: imageUrl(src) })];
  },
  addNodeView() {
    return ({ editor, node, getPos }) => createImageView(editor, node, getPos);
  },
});

const FILE_BLOCK = {
  name: 'file',
  attributes: ['url', 'name', 'size', ...FILE_ATTRIBUTES],
} as const;

/** An uploaded file, or one at an address of the web, for example from an import. */
export const FileBlock = Node.create({
  name: FILE_BLOCK.name,
  group: 'block',
  atom: true,
  addAttributes: () => storedAttributes(FILE_BLOCK.attributes),
  parseHTML: () => [{ tag: 'div[data-type="file"]' }],
  renderHTML: ({ node, HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'file' }),
    textAttribute(node, 'name') ?? textAttribute(node, 'url') ?? 'File',
  ],
  addNodeView() {
    return ({ editor, node, getPos }) => createFileView(editor, node, getPos);
  },
});

function createCodeView(
  editor: Editor,
  initial: ProseMirrorNode,
  getPos: () => number | undefined,
): NodeView {
  let node = initial;
  const dom = document.createElement('div');
  dom.className = 'nn-code';
  const select = document.createElement('select');
  select.className = `nn-code-language ${CONTROL_CLASS}`;
  select.contentEditable = 'false';
  select.setAttribute('aria-label', 'Code language');
  select.disabled = !editor.options.editable;
  const pre = document.createElement('pre');
  const contentDOM = document.createElement('code');
  contentDOM.spellcheck = false;
  pre.append(contentDOM);
  dom.append(select, pre);

  const render = (): void => {
    const current = textAttribute(node, 'language');
    const choices = [{ id: '', label: 'Plain text' }, ...languageChoices(current)];
    select.replaceChildren(
      ...choices.map(({ id, label }) => new Option(label, id, false, id === (current ?? ''))),
    );
    contentDOM.className = current === null ? '' : `language-${current}`;
  };
  render();
  select.addEventListener('change', () => {
    const pos = getPos();
    if (pos === undefined || !editor.isEditable) return;
    const language = select.value === '' ? null : select.value;
    editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, 'language', language));
    editor.view.focus();
  });

  return {
    dom,
    contentDOM,
    update: (updated) => {
      if (updated.type !== node.type) return false;
      const changed = !updated.sameMarkup(node);
      node = updated;
      if (changed) render();
      return true;
    },
    ignoreMutation: ignoresMutation(contentDOM),
    stopEvent: stopsEvent(select),
  };
}

/** The code block of the starter kit with a choice of the language. The stored form is the same. */
export const CodeBlockWithLanguage = CodeBlock.extend({
  addNodeView() {
    return ({ editor, node, getPos }) => createCodeView(editor, node, getPos);
  },
}).configure({ enableTabIndentation: true, tabSize: 2 });
