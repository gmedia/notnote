import { Fragment, Slice } from '@tiptap/pm/model';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { UploadSource } from '../file-uploads.js';
import type { PageFileAccess } from '../page-file-access.js';
import { fileBlockState, isFileBlock, textOf } from './file-blocks.js';

/**
 * The files of the last copy, cut or drag in this tab. Only these are copied into another page
 * without a question. A block can name any file: somebody who may not open it could otherwise get it
 * from the page of a person who only moved a text. So a block counts only on the page that its file
 * belongs to, and only until the next copy.
 */
const lastCopied = new Set<string>();
const fileKey = (pageId: string, fileId: string): string => `file ${pageId}/${fileId}`;
const uploadKey = (uploadId: string): string => `upload ${uploadId}`;

/** Call it for every copy, cut and drag, also for one without files. */
export function rememberCopied(slice: Slice, files: PageFileAccess): void {
  lastCopied.clear();
  slice.content.descendants((node) => {
    if (!isFileBlock(node)) return;
    const state = fileBlockState(node.attrs, files.pageId);
    if (state.kind === 'stored') lastCopied.add(fileKey(files.pageId, state.fileId));
    if (state.kind === 'waiting' && files.uploadOf(state.uploadId) !== undefined)
      lastCopied.add(uploadKey(state.uploadId));
  });
}

/** Where the bytes of a pasted block come from, if this page has to get its own file for it. */
function sourceOf({ attrs }: ProseMirrorNode, files: PageFileAccess): UploadSource | undefined {
  const state = fileBlockState(attrs, files.pageId);
  if (state.kind === 'waiting') {
    const isOwn = files.uploadOf(state.uploadId) !== undefined;
    if (isOwn || !lastCopied.has(uploadKey(state.uploadId))) return undefined;
    return files.sourceOf(state.uploadId);
  }
  if (state.kind !== 'foreign' || !lastCopied.has(fileKey(state.pageId, state.fileId)))
    return undefined;
  return { kind: 'copy', pageId: state.pageId, fileId: state.fileId };
}

function changeFileBlocks(
  fragment: Fragment,
  change: (node: ProseMirrorNode) => ProseMirrorNode,
): Fragment {
  const nodes: ProseMirrorNode[] = [];
  fragment.forEach((node) => {
    nodes.push(
      isFileBlock(node) ? change(node) : node.copy(changeFileBlocks(node.content, change)),
    );
  });
  return Fragment.from(nodes);
}

/** A file belongs to one page, so a block that comes from another page gets a file of its own. */
export function adoptFiles(slice: Slice, files: PageFileAccess): Slice {
  if (!files.canUpload) return slice;
  const content = changeFileBlocks(slice.content, (node) => {
    const source = sourceOf(node, files);
    if (source === undefined) return node;
    const uploadId = files.upload(textOf(node.attrs, 'name'), source);
    return node.type.create({ ...node.attrs, uploadId });
  });
  return new Slice(content, slice.openStart, slice.openEnd);
}
