import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { NodeView } from '@tiptap/pm/view';
import type { UploadView } from '../file-uploads.js';
import { CopyConsent } from './copy-consent.js';
import type { ForeignFile } from './copy-consent.js';
import { chooseFileFor, filesOf } from './file-handling.js';
import { CONTROL_CLASS, createControl } from './view-controls.js';

interface Action {
  readonly label: string;
  /** Actions that change the page are only there for somebody who can edit it. */
  readonly isEdit: boolean;
  /** Answers a question that has just appeared, perhaps under the pointer. */
  readonly isConfirm?: boolean;
  readonly run: () => void;
}

export interface BoxContent {
  readonly state: string;
  readonly name: string;
  readonly note: string;
  /** From 0 to 1. */
  readonly progress?: number;
  readonly actions?: readonly Action[];
  /** What the actions are about. When it changes, the buttons are made again. */
  readonly subject?: string;
}

/** Nobody reads a question faster. A double tap can count as two single ones, and ends before. */
const CONFIRM_DELAY_MS = 500;

/** The name of a file, what is going on with it, and what can be done. */
export class FileBox {
  readonly dom: HTMLElement;
  private readonly name = document.createElement('span');
  private readonly note = document.createElement('span');
  private readonly progress = document.createElement('progress');
  private readonly actions = document.createElement('span');
  private shownActions = '';

  constructor(tag: 'div' | 'figcaption') {
    this.dom = document.createElement(tag);
    this.dom.className = 'nn-file-box';
    this.name.className = 'nn-file-name';
    this.note.className = 'nn-file-note';
    this.note.setAttribute('role', 'status');
    this.actions.className = 'nn-file-actions';
    this.progress.max = 1;
    this.dom.append(this.name, this.note, this.progress, this.actions);
  }

  render(content: BoxContent, isEditable: boolean): void {
    const { state, name, note, progress, actions = [], subject = '' } = content;
    this.dom.dataset['state'] = state;
    this.name.textContent = name;
    if (this.note.textContent !== note) this.note.textContent = note;
    this.progress.hidden = progress === undefined;
    this.progress.value = progress ?? 0;
    this.progress.setAttribute('aria-label', `Upload of ${name}`);
    const possible = actions.filter(({ isEdit }) => isEditable || !isEdit);
    // A button that is replaced between pressing and releasing the mouse gets no click.
    const labels = [state, name, subject, ...possible.map(({ label }) => label)].join('\n');
    if (labels === this.shownActions) return;
    this.shownActions = labels;
    const shownAt = performance.now();
    this.actions.replaceChildren(
      ...possible.map(({ label, isEdit, isConfirm = false, run }) => {
        const button = createControl(`${label} ${name}`, isEdit ? CONTROL_CLASS : '');
        button.textContent = label;
        button.addEventListener('mousedown', (event) => event.preventDefault());
        button.addEventListener('click', ({ detail }) => {
          // The keyboard has the detail 0. The second click of two was meant for the button before.
          const isTooEarly = isConfirm && performance.now() - shownAt < CONFIRM_DELAY_MS;
          if (detail > 1 || (detail === 1 && isTooEarly)) return;
          run();
        });
        // A key that is held presses every button that gets the focus meanwhile. Tab only moves on.
        button.addEventListener('keydown', (event) => {
          if (event.repeat && event.key !== 'Tab') event.preventDefault();
        });
        return button;
      }),
    );
  }
}

/** What an image or a file shows as long as it has no address of the web. */
export class FileContent {
  private stopWatching: (() => void) | undefined;
  private readonly consent: CopyConsent;

  constructor(
    private readonly editor: Editor,
    private readonly getPos: () => number | undefined,
    private readonly render: () => void,
  ) {
    this.consent = new CopyConsent(editor, getPos, render);
  }

  /** Follows the uploads only while the block waits for one. */
  watch(uploadId: string): void {
    if ((uploadId === '') === (this.stopWatching === undefined)) return;
    this.stopWatching?.();
    this.stopWatching =
      uploadId === '' ? undefined : filesOf(this.editor)?.watchUploads(this.render);
  }

  stop(): void {
    this.stopWatching?.();
    this.stopWatching = undefined;
  }

  uploadOf(uploadId: string): UploadView | undefined {
    return uploadId === '' ? undefined : filesOf(this.editor)?.uploadOf(uploadId);
  }

  ofUpload({ id, name, status, progress, message, canRetry }: UploadView): BoxContent {
    const files = filesOf(this.editor);
    const remove = (): void => {
      files?.cancel(id);
      this.removeBlock();
    };
    if (status === 'failed') {
      const retry = { label: 'Try again', isEdit: true, run: () => files?.retry(id) };
      return {
        state: 'failed',
        name,
        note: `Not uploaded. ${message}`,
        actions: [...(canRetry ? [retry] : []), { label: 'Remove', isEdit: true, run: remove }],
      };
    }
    return {
      state: 'uploading',
      name,
      note:
        status === 'waiting' ? 'Waiting to upload' : `Uploading, ${Math.floor(progress * 100)}%`,
      progress,
      actions: [{ label: 'Cancel', isEdit: true, run: remove }],
    };
  }

  /** Another tab or person has the upload, or it ended with its tab. Nobody here can tell which. */
  ofWaiting(name: string): BoxContent {
    return {
      state: 'waiting',
      name,
      note: 'Not uploaded yet. It appears here when the upload ends, unless the tab with the upload was closed.',
      actions: [
        {
          label: 'Choose file',
          isEdit: true,
          run: () => chooseFileFor(this.editor, this.getPos),
        },
        { label: 'Remove', isEdit: true, run: () => this.removeBlock() },
      ],
    };
  }

  ofForeign(name: string, source: ForeignFile): BoxContent {
    const remove = { label: 'Remove', isEdit: true, run: () => this.removeBlock() };
    const { actions = [], ...content } = this.consent.content(name, source);
    return { ...content, actions: [...actions, remove] };
  }

  private removeBlock(): void {
    const { editor } = this;
    const pos = this.getPos();
    if (pos === undefined || !editor.isEditable) return;
    const node = editor.state.doc.nodeAt(pos);
    if (node === null) return;
    // Undo would only bring back a block that waits for nothing.
    editor.view.dispatch(
      editor.state.tr.delete(pos, pos + node.nodeSize).setMeta('addToHistory', false),
    );
    editor.view.focus();
  }
}

type Render = () => void;

/** What handles its own clicks and keys in a block without text. */
const CONTROLS = 'a, button, video, audio';

/** A block without text whose view can also change when its attributes stay the same. */
export function createLeafView(
  dom: HTMLElement,
  render: (node: ProseMirrorNode) => void,
  destroy: () => void,
  initial: ProseMirrorNode,
): { readonly view: NodeView; readonly renderAgain: Render } {
  let node = initial;
  const view: NodeView = {
    dom,
    update: (updated) => {
      if (updated.type !== node.type) return false;
      const changed = !updated.sameMarkup(node);
      node = updated;
      if (changed) render(node);
      return true;
    },
    ignoreMutation: () => true,
    stopEvent: (event) =>
      event.target instanceof Element && event.target.closest(CONTROLS) !== null,
    destroy,
  };
  return { view, renderAgain: () => render(node) };
}
