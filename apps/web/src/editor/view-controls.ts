import type { EditorView, ViewMutationRecord } from '@tiptap/pm/view';

/** Controls inside the page: the checkbox of a task, and everything with this class. */
export const CONTROL_CLASS = 'nn-control';
const CONTROLS = `.${CONTROL_CLASS}, li[data-type='taskItem'] > label > input`;

/** Blocks do not follow a change to read-only on their own, so this does it for all of them. */
export function syncControls(view: EditorView): void {
  for (const control of view.dom.querySelectorAll(CONTROLS)) {
    control.toggleAttribute('disabled', !view.editable);
  }
}

export function createControl(label: string, className: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.contentEditable = 'false';
  button.setAttribute('aria-label', label);
  return button;
}

/** What a block changes around its text is not an edit of the page. */
export function ignoresMutation(contentDOM: HTMLElement) {
  return (mutation: ViewMutationRecord): boolean =>
    mutation.type !== 'selection' && !contentDOM.contains(mutation.target);
}

/** The editor must not handle clicks and keys on the controls of a block. */
export function stopsEvent(control: HTMLElement) {
  return (event: Event): boolean => event.target instanceof Node && control.contains(event.target);
}
