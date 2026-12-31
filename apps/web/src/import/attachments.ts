import type { EditorNode } from '@notnote/editor';

export const ATTACHMENT_PLACEHOLDER_PREFIX = 'import-attachment:';

export interface PlannedAttachment {
  /** Matches the `uploadId` of the placeholder block in the planned document. */
  readonly uploadId: string;
  /** Path of the binary entry inside the export ZIP. */
  readonly path: string;
  readonly name: string;
  readonly alt: string | null;
  readonly blockType: 'image' | 'file';
}

export interface AttachmentTarget {
  readonly path: string;
  readonly name: string;
  readonly blockType: 'image' | 'file';
}

export type AttachmentLookup =
  | { readonly kind: 'ready'; readonly target: AttachmentTarget }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'other' };

/** Parent node types whose `block*` children can hold split paragraphs and attachment blocks. */
const SPLITTABLE_PARENTS: ReadonlySet<string> = new Set([
  'doc',
  'blockquote',
  'callout',
  'toggle',
  'tableCell',
  'tableHeader',
  'column',
  'syncedBlock',
]);

export function isAttachmentPlaceholder(node: EditorNode): boolean {
  const uploadId = node.attrs?.['uploadId'];
  return (
    (node.type === 'image' || node.type === 'file') &&
    typeof uploadId === 'string' &&
    uploadId.startsWith(ATTACHMENT_PLACEHOLDER_PREFIX)
  );
}

function linkHrefOf(node: EditorNode): string | null {
  if (node.type !== 'text') return null;
  for (const mark of node.marks ?? []) {
    if (mark.type !== 'link') continue;
    const href = mark.attrs?.['href'];
    return typeof href === 'string' ? href : null;
  }
  return null;
}

function withoutLinkMarks(node: EditorNode): EditorNode {
  const marks = (node.marks ?? []).filter(({ type }) => type !== 'link');
  return {
    type: node.type,
    ...(node.text === undefined ? {} : { text: node.text }),
    ...(node.attrs === undefined ? {} : { attrs: node.attrs }),
    ...(marks.length === 0 ? {} : { marks }),
  };
}

function plainTextOf(text: string | undefined, fallback: string, href: string): string {
  return text !== undefined && text !== '' && text !== href ? text : fallback;
}

function imageAlt(attrs: EditorNode['attrs']): string | null {
  const alt = attrs?.['alt'];
  return typeof alt === 'string' && alt !== '' ? alt : null;
}

function readableAddressName(href: string): string {
  const name = href.slice(href.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(name) || href;
  } catch {
    return name || href;
  }
}

function hasContent(inline: readonly EditorNode[]): boolean {
  return inline.some((node) => node.type !== 'text' || (node.text ?? '') !== '');
}

/**
 * Replaces references to uploadable ZIP binaries with block-level `image`/`file` placeholders.
 *
 * Every placeholder sits in a block list, so a runner can later swap it for a stored file block or
 * a plain-text fallback paragraph without ever putting a block inside a paragraph.
 */
export function extractDocumentAttachments(
  root: readonly EditorNode[],
  lookup: (href: string) => AttachmentLookup,
  onAmbiguous: (href: string) => void,
): { readonly content: EditorNode[]; readonly attachments: readonly PlannedAttachment[] } {
  const attachments: PlannedAttachment[] = [];
  let nextId = 0;

  const placeholder = (target: AttachmentTarget, alt: string | null): EditorNode => {
    const uploadId = `${ATTACHMENT_PLACEHOLDER_PREFIX}${nextId}`;
    nextId += 1;
    if (target.blockType === 'image') {
      attachments.push({ uploadId, path: target.path, name: target.name, alt, blockType: 'image' });
      return { type: 'image', attrs: { src: null, alt, name: target.name, uploadId } };
    }
    attachments.push({
      uploadId,
      path: target.path,
      name: target.name,
      alt: null,
      blockType: 'file',
    });
    return { type: 'file', attrs: { url: null, name: target.name, uploadId } };
  };

  const transformInlineBlock = (node: EditorNode, canSplit: boolean): EditorNode[] => {
    const inline = node.content ?? [];
    if (canSplit) {
      const out: EditorNode[] = [];
      let run: EditorNode[] = [];
      let changed = false;
      const flush = (): void => {
        if (hasContent(run)) out.push({ ...node, content: run });
        run = [];
      };
      for (const child of inline) {
        const href = linkHrefOf(child);
        const found = href === null ? null : lookup(href);
        if (href !== null && found?.kind === 'ready') {
          changed = true;
          flush();
          const alt =
            found.target.blockType === 'image'
              ? plainTextOf(child.text, found.target.name, href)
              : null;
          out.push(placeholder(found.target, alt));
          continue;
        }
        if (href !== null && found?.kind === 'ambiguous') {
          changed = true;
          onAmbiguous(href);
          run.push(withoutLinkMarks(child));
          continue;
        }
        run.push(child);
      }
      flush();
      return changed ? out : [node];
    }

    const kept: EditorNode[] = [];
    const after: EditorNode[] = [];
    let changed = false;
    for (const child of inline) {
      const href = linkHrefOf(child);
      const found = href === null ? null : lookup(href);
      if (href !== null && found?.kind === 'ready') {
        changed = true;
        kept.push({
          ...withoutLinkMarks(child),
          text: plainTextOf(child.text, found.target.name, href),
        });
        const alt =
          found.target.blockType === 'image'
            ? plainTextOf(child.text, found.target.name, href)
            : null;
        after.push(placeholder(found.target, alt));
        continue;
      }
      if (href !== null && found?.kind === 'ambiguous') {
        changed = true;
        onAmbiguous(href);
        kept.push(withoutLinkMarks(child));
        continue;
      }
      kept.push(child);
    }
    return changed ? [{ ...node, content: kept }, ...after] : [node];
  };

  const visitBlocks = (nodes: readonly EditorNode[], parentType: string): EditorNode[] =>
    nodes.flatMap((node): EditorNode[] => {
      if (isAttachmentPlaceholder(node)) return [node];
      if (node.type === 'image') {
        const rawSrc = node.attrs?.['src'];
        const src = typeof rawSrc === 'string' ? rawSrc : '';
        const found = src === '' ? null : lookup(src);
        if (found?.kind === 'ready') return [placeholder(found.target, imageAlt(node.attrs))];
        if (found?.kind === 'ambiguous') {
          onAmbiguous(src);
          return [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: imageAlt(node.attrs) ?? readableAddressName(src) }],
            },
          ];
        }
        return [node];
      }
      if (node.type === 'paragraph') {
        return transformInlineBlock(node, SPLITTABLE_PARENTS.has(parentType));
      }
      if (node.type === 'heading') return transformInlineBlock(node, false);
      if (node.content === undefined || node.type === 'codeBlock') return [node];
      return [{ ...node, content: visitBlocks(node.content, node.type) }];
    });

  return { content: visitBlocks(root, 'doc'), attachments };
}
