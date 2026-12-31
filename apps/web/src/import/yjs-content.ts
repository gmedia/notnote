import { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { Collaboration } from '@tiptap/extension-collaboration';
import type { EditorDocument, EditorNode } from '@notnote/editor';
import { documentExtensions } from '../editor/schema.js';
import { storeSchemaVersion } from '../editor/schema-guard.js';
import { MAX_UPDATE_BYTES, MAX_UPDATE_PARTS } from '../content-changes.js';
import { CONTENT_FIELD, encodeBase64 } from '../page-content-sync.js';
import { createDoc, encodeVisibleState } from '../safe-update.js';
import { splitUpdate } from '../split-update.js';

function toJsonContent(node: EditorNode): JSONContent {
  return {
    type: node.type,
    ...(node.text === undefined ? {} : { text: node.text }),
    ...(node.attrs === undefined ? {} : { attrs: { ...node.attrs } }),
    ...(node.marks === undefined || node.marks.length === 0
      ? {}
      : {
          marks: node.marks.map((mark) => ({
            type: mark.type,
            ...(mark.attrs === undefined ? {} : { attrs: { ...mark.attrs } }),
          })),
        }),
    ...(node.content === undefined ? {} : { content: node.content.map(toJsonContent) }),
  };
}

/**
 * Turns an editor JSON document into base64 Yjs updates for `POST .../pages/:pageId/updates`.
 *
 * A detached TipTap editor bound with the collaboration extension to a fresh `Y.Doc` writes the
 * content into `CONTENT_FIELD` (`content`) with the exact node and mark encoding the page editor
 * expects. Returns `null` when the update is larger than the API can store.
 */
export function documentToPageUpdates(doc: EditorDocument): readonly string[] | null {
  const ydoc = createDoc();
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
    editor.commands.setContent({ type: 'doc', content: doc.content.map(toJsonContent) });
    storeSchemaVersion(ydoc);
    const bytes = encodeVisibleState(ydoc);
    if (bytes.byteLength === 0) return null;
    const parts = splitUpdate(bytes, MAX_UPDATE_BYTES, MAX_UPDATE_PARTS);
    return parts === null ? null : parts.map(encodeBase64);
  } finally {
    editor.destroy();
    host.remove();
    ydoc.destroy();
  }
}
