import * as Y from 'yjs';
import { Editor } from '@tiptap/core';
import { Collaboration } from '@tiptap/extension-collaboration';
import { compareDocuments } from '@notnote/editor';
import type {
  BlockState,
  ComparedBlock,
  DocumentComparison,
  EditorDocument,
  EditorNode,
} from '@notnote/editor';
import { inspectDocument, storeSchemaVersion } from './editor/schema-guard.js';
import { documentExtensions } from './editor/schema.js';
import { CONTENT_FIELD, decodeBase64, encodeStateUpdate } from './page-content-sync.js';
import type { PageVersionsClient } from './page-versions-client.js';
import { createDoc, encodeVisibleState, tryApplyUpdate } from './safe-update.js';

/**
 * The origin of a restored version. It is neither the one of live sync nor the one of loading, so the
 * open page treats it like an edit of this user: it is saved, sent to others and searched.
 */
export const RESTORE_ORIGIN: symbol = Symbol('notnote-restore-origin');

export const SNAPSHOT_INTERVAL_MS = 5 * 60_000;

const editorDocs = new WeakMap<Editor, Y.Doc>();

/** Remembers the shared document of an editor, which the editor itself does not show. */
export function rememberEditorDoc(editor: Editor, doc: Y.Doc): void {
  editorDocs.set(editor, doc);
}

export function editorDocOf(editor: Editor): Y.Doc | null {
  return editorDocs.get(editor) ?? null;
}

/** The whole state of the page in base64, as a version stores it. */
export function snapshotOfDoc(doc: Y.Doc): string {
  return encodeStateUpdate(doc);
}

/** An editor outside of the page that only translates between Yjs and the JSON of a document. */
function withHeadlessEditor<T>(doc: Y.Doc, run: (editor: Editor) => T): T {
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: [
      Collaboration.configure({ document: doc, field: CONTENT_FIELD }),
      ...documentExtensions,
    ],
  });
  try {
    return run(editor);
  } finally {
    editor.destroy();
  }
}

/** Reads a stored version. Throws if it is damaged or has content that only a newer app knows. */
export function documentFromSnapshot(snapshotBase64: string): EditorDocument {
  const doc = createDoc();
  try {
    // Declared before the update, like in the editor of a page.
    doc.getXmlFragment(CONTENT_FIELD);
    let update: Uint8Array;
    try {
      update = decodeBase64(snapshotBase64);
    } catch {
      throw new Error('This version cannot be read');
    }
    if (!tryApplyUpdate(doc, update)) throw new Error('This version cannot be read');
    // The editor drops what its schema does not know, so a restore would lose it without a word.
    if (inspectDocument(doc) !== null) {
      throw new Error('This version was written by a newer NotNote. Reload the app to open it.');
    }
    return withHeadlessEditor(doc, (editor) => editor.getJSON() as EditorDocument);
  } finally {
    doc.destroy();
  }
}

/** What the page would gain (`added`) and lose (`removed`) if the version came back. */
export function diffDocuments(current: unknown, version: unknown): DocumentComparison {
  return compareDocuments(current, version);
}

function isInside(path: readonly number[], around: readonly number[] | null): boolean {
  return around !== null && around.every((position, index) => path[index] === position);
}

/**
 * The blocks to show for a comparison. An added or removed list, table or toggle is one entry with
 * all that is in it, where the comparison has one more for each block inside.
 */
export function changedBlocks(comparison: DocumentComparison): readonly ComparedBlock[] {
  let added: readonly number[] | null = null;
  let removed: readonly number[] | null = null;
  return comparison.blocks.filter(({ state, before, after }) => {
    if (state === 'same') return false;
    if (state === 'added' && after !== null) {
      if (isInside(after.path, added)) return false;
      added = after.path;
    }
    if (state === 'removed' && before !== null) {
      if (isInside(before.path, removed)) return false;
      removed = before.path;
    }
    return true;
  });
}

export function countBlocks(
  blocks: readonly ComparedBlock[],
): Readonly<Record<Exclude<BlockState, 'same'>, number>> {
  const counts = { changed: 0, added: 0, removed: 0, moved: 0 };
  for (const { state } of blocks) if (state !== 'same') counts[state] += 1;
  return counts;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Attributes that a reader sees as the text of a block without content, the best name first. */
const TEXT_ATTRIBUTES = ['label', 'title', 'name', 'caption', 'alt', 'expression', 'url', 'src'];

const INLINE_NODES: ReadonlySet<unknown> = new Set(['text', 'hardBreak', 'mention']);

/** The text of a node and everything in it, with one line for each block. */
export function nodeText(node: unknown): string {
  if (!isRecord(node)) return '';
  const { type, text, attrs, content } = node;
  if (typeof text === 'string') return text;
  if (type === 'hardBreak') return '\n';
  if (Array.isArray(content) && content.length > 0) {
    const isText = content.some((child) => isRecord(child) && INLINE_NODES.has(child['type']));
    const texts = content.map(nodeText);
    return isText ? texts.join('') : texts.filter((line) => line !== '').join('\n');
  }
  if (!isRecord(attrs)) return '';
  for (const name of TEXT_ATTRIBUTES) {
    const value = attrs[name];
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

/** `bulletList` as `bullet list`, for a block that has no text of its own to show. */
export function blockName({ type }: EditorNode): string {
  if (type === 'horizontalRule') return 'divider';
  return type.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`);
}

/**
 * Brings the open page back to `targetDocument` as one more edit of the shared document, so other
 * people who have it open get the change like any other, and what they write meanwhile stays.
 */
export function restoreVersion(
  editor: Editor,
  currentDoc: Y.Doc,
  targetDocument: EditorDocument,
): void {
  if (editor.isDestroyed || !editor.isEditable) throw new Error('This page cannot be edited');
  const tempDoc = createDoc();
  // Two documents that write with one ID would overwrite the changes of each other.
  if (tempDoc.clientID === currentDoc.clientID) tempDoc.clientID = (tempDoc.clientID + 1) >>> 0;
  try {
    tempDoc.getXmlFragment(CONTENT_FIELD);
    Y.applyUpdate(tempDoc, encodeVisibleState(currentDoc));
    withHeadlessEditor(tempDoc, (tempEditor) => {
      storeSchemaVersion(tempDoc);
      // The collaboration extension ignores an empty page until its editor has shown anything else,
      // and it only looks at that after a transaction. Without this an empty version restores nothing.
      tempEditor.view.dispatch(tempEditor.state.tr);
      // An invalid document would otherwise become an empty page.
      tempEditor.commands.setContent(targetDocument, {
        emitUpdate: true,
        errorOnInvalidContent: true,
      });
    });
    const update = Y.encodeStateAsUpdate(tempDoc, Y.encodeStateVector(currentDoc));
    if (!tryApplyUpdate(currentDoc, update, RESTORE_ORIGIN)) {
      throw new Error('This version cannot be restored');
    }
  } finally {
    tempDoc.destroy();
  }
}

export interface VersionSnapshotSchedulerOptions {
  readonly client: PageVersionsClient;
  readonly doc: Y.Doc;
  readonly isEditable: () => boolean;
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly setTimeoutImpl?: (run: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutImpl?: (timer: ReturnType<typeof setTimeout>) => void;
}

/**
 * Stores a version of an open page at most once per interval, and only after a change. A failure is
 * not shown, because the text itself is saved elsewhere; the next interval tries again.
 */
export class VersionSnapshotScheduler {
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly setTimer: NonNullable<VersionSnapshotSchedulerOptions['setTimeoutImpl']>;
  private readonly clearTimer: NonNullable<VersionSnapshotSchedulerOptions['clearTimeoutImpl']>;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private isRunning = false;
  private isDirty = false;
  private isSending = false;
  private lastSnapshotAt: number;

  constructor(private readonly options: VersionSnapshotSchedulerOptions) {
    this.intervalMs = options.intervalMs ?? SNAPSHOT_INTERVAL_MS;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimeoutImpl ?? ((run, delayMs) => setTimeout(run, delayMs));
    this.clearTimer = options.clearTimeoutImpl ?? ((timer) => clearTimeout(timer));
    this.lastSnapshotAt = this.now();
  }

  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.lastSnapshotAt = this.now();
    this.options.doc.on('update', this.onUpdate);
    this.schedule(this.intervalMs);
  }

  stop(): void {
    this.isRunning = false;
    this.options.doc.off('update', this.onUpdate);
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  /** Stores a version now if there is something new. Never rejects. */
  async flushNow(): Promise<void> {
    const { client, doc, isEditable } = this.options;
    if (!this.isRunning || !this.isDirty || this.isSending || !isEditable()) return;
    // Cleared first, so that an edit during the request counts for the next version.
    this.isDirty = false;
    this.isSending = true;
    try {
      await client.create(snapshotOfDoc(doc));
      this.lastSnapshotAt = this.now();
    } catch {
      this.isDirty = true;
    } finally {
      this.isSending = false;
    }
  }

  // Changes of other people count too: their tab may be closed before its interval ends.
  private readonly onUpdate = (): void => {
    this.isDirty = true;
  };

  private schedule(delayMs: number): void {
    this.timer = this.setTimer(() => {
      this.timer = null;
      // `flushNow` may have stored a version since the timer was set.
      const waitMs = this.lastSnapshotAt + this.intervalMs - this.now();
      if (waitMs > 0) {
        this.schedule(waitMs);
        return;
      }
      void this.flushNow();
      this.schedule(this.intervalMs);
    }, delayMs);
  }
}
