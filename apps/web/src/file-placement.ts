import * as Y from 'yjs';
import { ApiClientError } from './api.js';
import { contentSaveOutbox } from './content-save-outbox.js';
import type { ContentSaveTarget } from './content-save-outbox.js';
import { storedFileAttributes } from './editor/file-blocks.js';
import { inspectDocument, storeSchemaVersion } from './editor/schema-guard.js';
import type { StoredFile } from './file-client.js';
import type { PlaceInClosedPage } from './file-uploads.js';
import {
  CONTENT_FIELD,
  createPageUpdatesClient,
  encodeBase64,
  loadPageContent,
} from './page-content-sync.js';
import type { PageUpdatesClient } from './page-content-sync.js';
import { createDoc, encodeVisibleState } from './safe-update.js';

/** The block that waits for the file may itself be in a save that is still on its way. */
function savesDone(target: ContentSaveTarget): Promise<void> {
  const isDone = (): boolean => contentSaveOutbox.getPending(target).length === 0;
  if (isDone()) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = contentSaveOutbox.subscribeEvents(() => {
      if (!isDone()) return;
      unsubscribe();
      resolve();
    });
  });
}

type Block = Y.XmlElement<Record<string, string | number>>;

function fileBlocks(doc: Y.Doc): Block[] {
  const found: Block[] = [];
  const visit = (parent: Y.XmlFragment): void => {
    for (const child of parent.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === 'image' || child.nodeName === 'file') found.push(child);
      visit(child);
    }
  };
  visit(doc.getXmlFragment(CONTENT_FIELD));
  return found;
}

export interface Placement {
  readonly uploadId: string;
  readonly file: StoredFile;
  /** See `PlaceInClosedPage`. */
  readonly claim: () => boolean;
}

/**
 * Writes the file into the stored content of a page. Returns false if no block waits for it or has
 * it. A block can have it already from an earlier try whose answer was lost.
 */
export async function placeInStoredPage(
  client: PageUpdatesClient,
  { uploadId, file, claim }: Placement,
): Promise<boolean> {
  const doc = createDoc();
  try {
    await loadPageContent(doc, (afterSeq, limit) => client.replay(afterSeq, limit));
    const blocks = fileBlocks(doc);
    const waiting = blocks.filter((block) => block.getAttribute('uploadId') === uploadId);
    const isShown = blocks.some((block) => block.getAttribute('fileId') === file.id);
    if (waiting.length === 0 && isShown) return true;
    if (inspectDocument(doc) !== null)
      throw new ApiClientError('A newer version has changed the page', 0, 'newer_page');
    if (waiting.length === 0) return false;
    const before = Y.encodeStateVector(doc);
    doc.transact(() => {
      storeSchemaVersion(doc);
      for (const block of waiting) {
        const attributes = storedFileAttributes(block.nodeName, file);
        for (const [name, value] of Object.entries(attributes)) {
          // The editor stores no attribute that is null.
          if (value === null) block.removeAttribute(name);
          else block.setAttribute(name, value);
        }
      }
    });
    if (!claim()) return false;
    await client.append(encodeBase64(encodeVisibleState(doc, before)));
    return true;
  } finally {
    doc.destroy();
  }
}

/** For an upload that ends after its user has gone to another page. */
export const placeInClosedPage: PlaceInClosedPage = async ({ id, target }, file, claim) => {
  await savesDone(target);
  return placeInStoredPage(createPageUpdatesClient(target), { uploadId: id, file, claim });
};
