import { Node, mergeAttributes } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import { CodeBlock } from '@tiptap/extension-code-block';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { NodeView } from '@tiptap/pm/view';
import { languageChoices } from './code-languages.js';
import { imageUrl } from './links.js';
import { CONTROL_CLASS, ignoresMutation, stopsEvent } from './view-controls.js';

function textAttribute(node: ProseMirrorNode, name: string): string | null {
  const value: unknown = node.attrs[name];
  return typeof value === 'string' && value !== '' ? value : null;
}

function createImageView(initial: ProseMirrorNode): NodeView {
  let node = initial;
  const dom = document.createElement('figure');
  dom.className = 'nn-image';
  dom.dataset['type'] = 'image';
  const image = document.createElement('img');
  // Both must be set before the address, because that starts the request.
  image.setAttribute('referrerpolicy', 'no-referrer');
  image.setAttribute('loading', 'lazy');
  image.decoding = 'async';
  image.draggable = false;
  const problem = document.createElement('figcaption');
  problem.className = 'nn-image-problem';
  dom.append(image);

  const showProblem = (): void => {
    const alt = textAttribute(node, 'alt');
    const address = textAttribute(node, 'src') ?? 'no address';
    problem.textContent = `Image not available: ${alt === null ? address : `${alt} (${address})`}`;
    image.hidden = true;
    dom.append(problem);
  };
  const render = (): void => {
    image.alt = textAttribute(node, 'alt') ?? '';
    image.hidden = false;
    problem.remove();
    const url = imageUrl(node.attrs['src']);
    if (url === null) {
      image.removeAttribute('src');
      showProblem();
    } else if (image.getAttribute('src') !== url) image.src = url;
  };
  image.addEventListener('error', showProblem);
  render();

  return {
    dom,
    update: (updated) => {
      if (updated.type !== node.type) return false;
      const changed = !updated.sameMarkup(node);
      node = updated;
      if (changed) render();
      return true;
    },
    ignoreMutation: () => true,
  };
}

/** An image at an address of the web. There is no upload, so nothing is stored but the address. */
export const ImageBlock = Node.create({
  name: 'image',
  group: 'block',
  atom: true,
  addAttributes: () => ({ src: { default: null }, alt: { default: null } }),
  parseHTML: () => [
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
    return ({ node }) => createImageView(node);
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
