import { Extension } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import { IMAGE_HEAD_BYTES, IMAGE_TYPES, detectImageType } from '@notnote/shared';
import { Fragment, Slice } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { dropPoint } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import type { StoredFile } from '../file-client.js';
import { createUploadId } from '../file-uploads.js';
import type { UploadSource } from '../file-uploads.js';
import type { PageFileAccess } from '../page-file-access.js';
import { adoptFiles, rememberCopied } from './copied-files.js';
import { isFileBlock, storedFileAttributes } from './file-blocks.js';
import { insertBlocks } from './insert-blocks.js';

interface FileHandlingOptions {
  /** Null in an editor that has no files, for example one that only checks a schema. */
  files: PageFileAccess | null;
}

interface FileHandlingStorage extends FileHandlingOptions {
  /** Ends the time in which uploads change the blocks of this editor. Null outside of it. */
  closePage: (() => void) | null;
}

declare module '@tiptap/core' {
  interface Storage {
    fileHandling?: FileHandlingStorage;
  }
}

export function filesOf(editor: Editor): PageFileAccess | null {
  return editor.storage.fileHandling?.files ?? null;
}

/**
 * Finds out from the bytes if a file is an image, as the server does. The preview gets the type that
 * was found: the browser would open an address with the type of the user's file, for example an SVG,
 * as a document of this site and run its scripts.
 */
async function readSource(file: Blob): Promise<Extract<UploadSource, { kind: 'file' }>> {
  const head = await file.slice(0, IMAGE_HEAD_BYTES).arrayBuffer();
  const type = detectImageType(new Uint8Array(head));
  return { kind: 'file', file, preview: type === null ? null : file.slice(0, file.size, type) };
}

/** Inserts a block for each file and uploads them. `at` is a position between blocks. */
export async function insertFiles(
  editor: Editor,
  chosen: readonly File[],
  at?: number,
): Promise<void> {
  const files = filesOf(editor);
  if (files === null || !editor.isEditable) return;
  const accepted = files.accept(chosen);
  if (accepted.length === 0) return;
  let pos = at;
  // The page can change while the files are read.
  const follow = ({ transaction }: { transaction: { mapping: { map(at: number): number } } }) => {
    if (pos !== undefined) pos = transaction.mapping.map(pos);
  };
  editor.on('transaction', follow);
  const sources = await Promise.all(accepted.map(readSource)).finally(() =>
    editor.off('transaction', follow),
  );
  if (editor.isDestroyed || !editor.isEditable) return;
  const { nodes } = editor.schema;
  const blocks = sources.flatMap((source, index) => {
    const type = source.preview === null ? nodes['file'] : nodes['image'];
    const id = createUploadId();
    const name = accepted[index]?.name ?? '';
    const node = type?.create({ name, uploadId: id });
    return node === undefined ? [] : [{ id, name, source, node }];
  });
  const inserted = insertBlocks(
    editor,
    blocks.map(({ node }) => node),
    pos,
  );
  if (!inserted) return;
  for (const { id, name, source } of blocks) files.upload(name, source, id);
}

/** Opens the dialog of the browser. Nothing happens when the user closes it. */
export function chooseFiles(
  onChosen: (files: readonly File[]) => void,
  { imagesOnly = false, multiple = true } = {},
): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = multiple;
  if (imagesOnly) input.accept = IMAGE_TYPES.join(',');
  input.addEventListener('change', () => onChosen([...(input.files ?? [])]));
  input.click();
}

/** Lets a block wait for an upload. This is not a step of undo, because it is not an edit of text. */
function waitFor(editor: Editor, pos: number, uploadId: string): void {
  const { tr } = editor.state;
  tr.setNodeAttribute(pos, 'uploadId', uploadId).setMeta('addToHistory', false);
  editor.view.dispatch(tr);
}

/** Uploads another file for a block that has waited in vain. */
export function chooseFileFor(editor: Editor, getPos: () => number | undefined): void {
  const upload = async (file: File): Promise<void> => {
    const files = filesOf(editor);
    if (files === null || files.accept([file]).length === 0) return;
    const source = await readSource(file);
    const pos = editor.isDestroyed ? undefined : getPos();
    if (pos === undefined || !editor.isEditable) return;
    waitFor(editor, pos, files.upload(file.name, source));
  };
  chooseFiles(
    ([file]) => {
      if (file !== undefined) void upload(file);
    },
    { multiple: false },
  );
}

/** Copies the file of a block from its own page into this one, with the access of this user. */
export function copyFileHere(editor: Editor, pos: number, file: StoredFile): void {
  const files = filesOf(editor);
  if (files === null || !editor.isEditable) return;
  const source = { kind: 'copy', pageId: file.pageId, fileId: file.id } as const;
  waitFor(editor, pos, files.upload(file.name, source));
}

/**
 * Writes a stored file into every block that waits for it. A block that has the file already counts
 * too: an earlier try can have reached the page although its answer was lost.
 */
function placeFile(editor: Editor, uploadId: string, file: StoredFile): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  const { doc, tr } = editor.state;
  let isShown = false;
  doc.descendants((node, pos) => {
    if (!isFileBlock(node)) return;
    if (node.attrs['fileId'] === file.id) isShown = true;
    if (node.attrs['uploadId'] !== uploadId) return;
    for (const [name, value] of Object.entries(storedFileAttributes(node.type.name, file))) {
      tr.setNodeAttribute(pos, name, value);
    }
  });
  if (!tr.docChanged) return isShown;
  // Undo then removes the whole block, and never brings back one that waits for nothing.
  editor.view.dispatch(tr.setMeta('addToHistory', false));
  return isShown || editor.state.doc !== doc;
}

/**
 * The files in a paste or a drop, or none if it is rather a text. Spreadsheets add a picture of the
 * cells to their text, and a copied image of a web page comes with its HTML but without a text.
 */
function filesIn(data: DataTransfer | null): readonly File[] {
  if (data === null || data.files.length === 0) return [];
  const html = data.getData('text/html');
  const isText = html !== '' && data.getData('text/plain') !== '';
  return isText || html.includes('data-pm-slice') ? [] : [...data.files];
}

/** The browser would open a file that is dropped next to the text, and leave the page. */
function keepPageOnDrop(): () => void {
  const prevent = (event: DragEvent): void => {
    if (event.dataTransfer?.types.includes('Files') === true) event.preventDefault();
  };
  window.addEventListener('dragover', prevent);
  window.addEventListener('drop', prevent);
  return () => {
    window.removeEventListener('dragover', prevent);
    window.removeEventListener('drop', prevent);
  };
}

function positionAt(view: EditorView, event: DragEvent, editor: Editor): number {
  const { doc } = view.state;
  const found = view.posAtCoords({ left: event.clientX, top: event.clientY });
  const pos = found?.pos ?? doc.content.size;
  const block = editor.schema.nodes['file']?.create();
  if (block === undefined) return pos;
  return dropPoint(doc, pos, new Slice(Fragment.from(block), 0, 0)) ?? doc.content.size;
}

/** Files that are pasted or dropped, and the blocks that show them. */
export const FileHandling = Extension.create<FileHandlingOptions, FileHandlingStorage>({
  name: 'fileHandling',
  // Before everything that reads the text or the HTML of a paste.
  priority: 1060,
  addOptions: () => ({ files: null }),
  addStorage() {
    return { files: this.options.files, closePage: null };
  },
  addProseMirrorPlugins() {
    const { editor } = this;
    const { files } = this.options;
    if (files === null) return [];
    return [
      new Plugin({
        props: {
          transformCopied: (slice) => {
            rememberCopied(slice, files);
            return slice;
          },
          transformPasted: (slice) => adoptFiles(slice, files),
          handlePaste: (view, { clipboardData }) => {
            const pasted = filesIn(clipboardData);
            if (pasted.length === 0 || !view.editable) return false;
            void insertFiles(editor, pasted);
            return true;
          },
          handleDrop: (view, event, _slice, isMove) => {
            const dropped = isMove ? [] : filesIn(event.dataTransfer);
            if (dropped.length === 0 || !view.editable) return false;
            void insertFiles(editor, dropped, positionAt(view, event, editor));
            return true;
          },
        },
        view: () => ({ destroy: keepPageOnDrop() }),
      }),
    ];
  },
  onCreate() {
    const { editor, storage } = this;
    // An editor that is read-only cannot place a file. Without it, the upload goes on as for a page
    // that is not open, and says if it fails.
    if (storage.files === null || !editor.isEditable) return;
    storage.closePage = storage.files.openPage((id, file) => placeFile(editor, id, file));
  },
  onDestroy() {
    this.storage.closePage?.();
  },
  onUpdate() {
    const { editor, storage } = this;
    const { files } = storage;
    if (!editor.isEditable) {
      storage.closePage?.();
      storage.closePage = null;
      return;
    }
    // Redo can bring a block back whose file came meanwhile. A change that follows directly on one
    // of the shared page would be refused.
    if (files !== null) setTimeout(() => files.placeWaiting(), 0);
  },
});
