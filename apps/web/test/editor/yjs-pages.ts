import { Editor, getSchema } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { Collaboration } from '@tiptap/extension-collaboration';
import StarterKit from '@tiptap/starter-kit';
import * as Y from 'yjs';
import { createPageEditor } from '../../src/editor/page-editor.js';
import type { PageFileAccess } from '../../src/page-file-access.js';
import { createDoc } from '../../src/safe-update.js';
import { stubLayout } from './layout-stub.js';

stubLayout();

/** Writes JSON into a document as the collaboration extension does. */
export function writeJson(doc: Y.Doc, json: JSONContent): Y.Doc {
  const element = ({ type = '', attrs = {}, content = [] }: JSONContent): Y.XmlElement => {
    const result = new Y.XmlElement<Record<string, unknown>>(type);
    for (const [name, value] of Object.entries(attrs)) {
      if (value !== null) result.setAttribute(name, value);
    }
    const children: (Y.XmlElement | Y.XmlText)[] = [];
    for (const child of content) {
      if (child.type !== 'text') {
        children.push(element(child) as Y.XmlElement);
        continue;
      }
      const attributes = Object.fromEntries(
        (child.marks ?? []).map((mark) => [mark.type, mark.attrs ?? {}]),
      );
      const last = children.at(-1);
      const text = last instanceof Y.XmlText ? last : new Y.XmlText();
      if (text !== last) children.push(text);
      const delta = [
        ...((text as { delta?: object[] }).delta ?? []),
        { insert: child.text, attributes },
      ];
      (text as { delta?: object[] }).delta = delta;
    }
    for (const child of children) {
      if (child instanceof Y.XmlText) child.applyDelta((child as { delta?: object[] }).delta ?? []);
    }
    result.insert(0, children);
    return result as Y.XmlElement;
  };
  doc.getXmlFragment('content').insert(0, (json.content ?? []).map(element));
  return doc;
}

export function pageOf(json: JSONContent): Y.Doc {
  return writeJson(createDoc(), json);
}

export function copyOf(doc: Y.Doc): Y.Doc {
  const copy = createDoc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

export const bytesOf = (doc: Y.Doc): string =>
  Buffer.from(Y.encodeStateAsUpdate(doc)).toString('hex');
export const xmlOf = (doc: Y.Doc): string => doc.getXmlFragment('content').toString();

const cleanups: (() => void)[] = [];

export function openPage(doc: Y.Doc, editable = true, files?: PageFileAccess): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = createPageEditor({
    element,
    doc,
    editable,
    ...(files === undefined ? {} : { files }),
  });
  cleanups.push(() => {
    editor.destroy();
    element.remove();
  });
  return editor;
}

export const firstSchema = getSchema([StarterKit.configure({ undoRedo: false })]);

/** The editor of the version before this one. */
export function openInFirstVersion(doc: Y.Doc): Editor {
  const element = document.createElement('div');
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({ undoRedo: false }),
      Collaboration.configure({ document: doc, field: 'content' }),
    ],
  });
  cleanups.push(() => editor.destroy());
  return editor;
}

export function closePages(): void {
  for (const cleanup of cleanups.splice(0)) cleanup();
}

/** Sends every change of one document to the other, as live sync does. */
export function connect(a: Y.Doc, b: Y.Doc): () => void {
  const send = (to: Y.Doc) => (update: Uint8Array, origin: unknown) => {
    if (origin !== 'remote') Y.applyUpdate(to, update, 'remote');
  };
  const toB = send(b);
  const toA = send(a);
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)), 'remote');
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)), 'remote');
  a.on('update', toB);
  b.on('update', toA);
  return () => {
    a.off('update', toB);
    b.off('update', toA);
  };
}
