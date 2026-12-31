import { isSafeLink } from '@notnote/editor';
import type { EditorDocument, EditorMark, EditorNode } from '@notnote/editor';
import { exportReferenceId } from './plan-markdown-export.js';

export interface RewrittenDocument {
  readonly document: EditorDocument;
  /** Reference IDs whose link target was not imported and became plain text. */
  readonly unresolved: readonly string[];
}

/**
 * Replaces `notnote-export:<ref>` link addresses with the final NotNote URLs of created objects.
 *
 * A link to an object that was not created loses its link mark and keeps its text. Every remaining
 * link address must pass `isSafeLink`, so `javascript:` or another unsafe scheme never survives.
 */
export function rewriteDocumentLinks(
  document: EditorDocument,
  urlByRefId: ReadonlyMap<string, string>,
): RewrittenDocument {
  const unresolved = new Set<string>();

  const rewriteMarks = (marks: readonly EditorMark[]): EditorMark[] => {
    const next: EditorMark[] = [];
    for (const mark of marks) {
      if (mark.type !== 'link') {
        next.push(mark);
        continue;
      }
      const raw = mark.attrs?.['href'];
      const href = typeof raw === 'string' ? raw : '';
      const refId = exportReferenceId(href);
      if (refId !== null) {
        const url = urlByRefId.get(refId);
        if (url !== undefined && isSafeLink(url)) {
          next.push({ ...mark, attrs: { href: url } });
        } else {
          unresolved.add(refId);
        }
        continue;
      }
      if (isSafeLink(href)) next.push(mark);
    }
    return next;
  };

  const visit = (node: EditorNode): EditorNode => {
    const marks = node.marks === undefined ? undefined : rewriteMarks(node.marks);
    return {
      type: node.type,
      ...(node.text === undefined ? {} : { text: node.text }),
      ...(node.attrs === undefined ? {} : { attrs: { ...node.attrs } }),
      ...(marks !== undefined && marks.length > 0 ? { marks } : {}),
      ...(node.content === undefined ? {} : { content: node.content.map(visit) }),
    };
  };

  return {
    document: { type: 'doc', content: document.content.map(visit) },
    unresolved: [...unresolved],
  };
}

/** True when a document has no text or media a reader would notice on a new empty page. */
export function isEmptyDocument(document: EditorDocument): boolean {
  const isEmptyNode = (node: EditorNode): boolean => {
    if (node.text !== undefined && node.text.trim() !== '') return false;
    if (node.type !== 'paragraph' && node.type !== 'heading') return false;
    return (node.content ?? []).every(isEmptyNode);
  };
  return document.content.length === 0 || document.content.every(isEmptyNode);
}
