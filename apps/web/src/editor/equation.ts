import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { NodeView } from '@tiptap/pm/view';
import katex from 'katex';
import { createBlockActions } from './block-actions.js';
import { textOf } from './file-blocks.js';
import { createLeafView } from './file-box.js';

/** What KaTeX gives a command that it does not know, or does not allow. */
const ERROR_COLOR = '#cc0000';

const OPTIONS = {
  displayMode: true,
  throwOnError: false,
  strict: 'ignore',
  errorColor: ERROR_COLOR,
  // Without a limit one equation could cover the whole window.
  maxSize: 50,
} as const;

export type RenderedEquation =
  | { readonly kind: 'empty' }
  | { readonly kind: 'math'; readonly html: string }
  | { readonly kind: 'invalid'; readonly reason: string };

/** Turns TeX into the HTML of KaTeX, which has no script and no address in it. It never throws. */
export function renderEquation(expression: string): RenderedEquation {
  if (expression.trim() === '') return { kind: 'empty' };
  try {
    const html = katex.renderToString(expression, OPTIONS);
    // KaTeX shows what it cannot read in this color, but does not say why. Asked again, it does.
    if (html.includes(ERROR_COLOR)) {
      katex.renderToString(expression, { ...OPTIONS, throwOnError: true });
    }
    return { kind: 'math', html };
  } catch (error) {
    const reason = error instanceof katex.ParseError ? error.rawMessage : 'KaTeX cannot read it';
    return { kind: 'invalid', reason };
  }
}

function part(tag: 'span' | 'code', className: string, text: string): HTMLElement {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

/** Shows an equation in an element. One that is not valid stays readable, with the reason below. */
export function showEquation(element: HTMLElement, expression: string): void {
  const rendered = renderEquation(expression);
  element.dataset['state'] = rendered.kind;
  switch (rendered.kind) {
    case 'empty':
      element.replaceChildren(part('span', 'nn-equation-empty', 'Empty equation'));
      return;
    case 'math': {
      const { body } = new DOMParser().parseFromString(rendered.html, 'text/html');
      element.replaceChildren(...body.childNodes);
      return;
    }
    case 'invalid':
      element.replaceChildren(
        part('code', 'nn-equation-source', expression),
        part('span', 'nn-equation-error', `This equation is not valid: ${rendered.reason}`),
      );
  }
}

export function createEquationView(
  editor: Editor,
  initial: ProseMirrorNode,
  getPos: () => number | undefined,
): NodeView {
  const dom = document.createElement('div');
  dom.className = 'nn-equation';
  dom.dataset['type'] = 'equation';
  const body = document.createElement('div');
  body.className = 'nn-equation-body';
  const actions = createBlockActions(editor, getPos);
  dom.append(body, actions.dom);

  const render = ({ attrs }: ProseMirrorNode): void => {
    const expression = textOf(attrs, 'expression');
    showEquation(body, expression);
    actions.nameBlock(`equation ${expression}`.trim());
  };
  render(initial);
  return createLeafView(dom, render, () => undefined, initial).view;
}
