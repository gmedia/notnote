import type { Editor } from '@tiptap/core';
import { assertNever } from '@notnote/shared';
import { describeFileError, formatFileSize } from '../file-client.js';
import type { StoredFile } from '../file-client.js';
import type { FileBlockState } from './file-blocks.js';
import type { BoxContent } from './file-box.js';
import { copyFileHere, filesOf } from './file-handling.js';

export type ForeignFile = Extract<FileBlockState, { kind: 'foreign' }>;

type Step =
  | { readonly kind: 'closed' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'asking'; readonly file: StoredFile }
  | { readonly kind: 'failed'; readonly message: string; readonly canRetry: boolean };

const CLOSED: Step = { kind: 'closed' };

/**
 * Asks before the file of another page is copied into this one. Everybody who can edit the page can
 * write any name next to the ID of a file. So the question shows the name that the server has, and
 * the copy is of the file in the question, whatever the block says by then.
 */
export class CopyConsent {
  private subject = '';
  private step = CLOSED;

  constructor(
    private readonly editor: Editor,
    private readonly getPos: () => number | undefined,
    private readonly render: () => void,
  ) {}

  content(name: string, source: ForeignFile): BoxContent {
    const subject = `${source.pageId}/${source.fileId}`;
    if (subject !== this.subject) {
      this.subject = subject;
      this.step = CLOSED;
    }
    const base = { state: 'foreign', name, subject };
    const canCopy = this.editor.isEditable && filesOf(this.editor)?.canUpload === true;
    const ask = { label: 'Copy to this page', isEdit: true, run: () => void this.ask(source) };
    const note = 'This file belongs to another page, so it is not shown here.';
    if (!canCopy) return { ...base, note };

    const { step } = this;
    switch (step.kind) {
      case 'closed':
        return { ...base, note, actions: [ask] };
      case 'loading':
        return { ...base, note: 'Looking at the file on the other page' };
      case 'asking': {
        const { file } = step;
        return {
          ...base,
          name: file.name,
          note: `This is the name of the file on the other page (${formatFileSize(file.size)}). If you copy it, everybody who can read this page can open the copy.`,
          actions: [
            { label: 'Copy', isEdit: true, isConfirm: true, run: () => this.copy(file) },
            { label: 'Cancel', isEdit: true, run: () => this.show(CLOSED) },
          ],
        };
      }
      case 'failed':
        return {
          ...base,
          note: `The file cannot be copied. ${step.message}`,
          actions: step.canRetry ? [ask] : [],
        };
      default:
        return assertNever(step, 'copy consent');
    }
  }

  private async ask({ pageId, fileId }: ForeignFile): Promise<void> {
    const files = filesOf(this.editor);
    const { subject } = this;
    if (files === null) return;
    this.show({ kind: 'loading' });
    const answer = await files.detailsOf(pageId, fileId).then(
      (file): Step => ({ kind: 'asking', file }),
      (error: unknown): Step => ({ kind: 'failed', ...describeFileError(error) }),
    );
    // The block can be about another file by now.
    if (!this.editor.isDestroyed && subject === this.subject) this.show(answer);
  }

  private copy(file: StoredFile): void {
    const pos = this.getPos();
    this.step = CLOSED;
    if (pos !== undefined) copyFileHere(this.editor, pos, file);
  }

  private show(step: Step): void {
    this.step = step;
    this.render();
  }
}
