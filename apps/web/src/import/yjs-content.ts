import * as Y from 'yjs';
import { Editor } from '@tiptap/core';
import { Collaboration } from '@tiptap/extension-collaboration';
import type { EditorDocument } from '@notnote/editor';
import { documentExtensions } from '../editor/schema.js';
import { storeSchemaVersion } from '../editor/schema-guard.js';
import { MAX_UPDATE_BYTES, MAX_UPDATE_PARTS } from '../content-changes.js';
import { CONTENT_FIELD, encodeBase64 } from '../page-content-sync.js';
import { createDoc } from '../safe-update.js';
import { buildPageUpdates } from './yjs-content-builder.js';

export interface PageUpdateOptions {
  readonly maxBytes?: number;
  readonly maxParts?: number;
}

/**
 * Turns an editor JSON document into base64 Yjs updates for `POST .../pages/:pageId/updates`.
 *
 * A detached TipTap editor bound with the collaboration extension to a fresh `Y.Doc` writes the
 * content into `CONTENT_FIELD` (`content`) with the exact node and mark encoding the page editor
 * expects. Long text nodes are cut into pieces and large nodes are inserted in batches, so one
 * insert call and one encoded update stay within the API limit. Returns `null` when a single item
 * is larger than the API can store or the document needs more than `maxParts` updates.
 */
export function documentToPageUpdates(
  doc: EditorDocument,
  options: PageUpdateOptions = {},
): readonly string[] | null {
  const maxBytes = options.maxBytes ?? MAX_UPDATE_BYTES;
  const maxParts = options.maxParts ?? MAX_UPDATE_PARTS;
  const ydoc = createDoc();
  const vector = Y.encodeStateVector(ydoc);
  const host = globalThis.document.createElement('div');
  globalThis.document.body.append(host);
  const editor = new Editor({
    element: host,
    editable: true,
    extensions: [
      Collaboration.configure({ document: ydoc, field: CONTENT_FIELD }),
      ...documentExtensions,
    ],
  });
  try {
    storeSchemaVersion(ydoc);
    const parts = buildPageUpdates({
      editor,
      ydoc,
      content: doc.content,
      maxBytes,
      maxParts,
      vector,
    });
    return parts === null ? null : parts.map(encodeBase64);
  } finally {
    editor.destroy();
    host.remove();
    ydoc.destroy();
  }
}
