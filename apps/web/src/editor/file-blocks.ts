import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { StoredFile } from '../file-client.js';

/*
 * Images and files share these attributes. They hold only IDs: which file it is, which page it
 * belongs to, and which upload it waits for. There is no address, because a file has none that works
 * without the token of a reader.
 */
export const FILE_ATTRIBUTES = ['fileId', 'pageId', 'uploadId'] as const;

type Attributes = Readonly<Record<string, unknown>>;

export type FileBlockState =
  | { readonly kind: 'stored'; readonly fileId: string }
  /** The block was copied from another page. Its file still belongs there. */
  | { readonly kind: 'foreign'; readonly pageId: string; readonly fileId: string }
  /** The file is not stored yet. Only the tab that uploads it knows more. */
  | { readonly kind: 'waiting'; readonly uploadId: string }
  | { readonly kind: 'address'; readonly address: string }
  | { readonly kind: 'empty' };

export const isFileBlock = ({ type }: ProseMirrorNode): boolean =>
  type.name === 'image' || type.name === 'file';

export function textOf(attributes: Attributes, name: string): string {
  const value = attributes[name];
  return typeof value === 'string' ? value : '';
}

/** What a block shows on the page with this ID. An image has its address in `src`, a file in `url`. */
export function fileBlockState(attributes: Attributes, currentPageId: string): FileBlockState {
  const fileId = textOf(attributes, 'fileId');
  const pageId = textOf(attributes, 'pageId');
  const uploadId = textOf(attributes, 'uploadId');
  if (fileId !== '') {
    if (pageId === currentPageId) return { kind: 'stored', fileId };
    return { kind: 'foreign', pageId, fileId };
  }
  if (uploadId !== '') return { kind: 'waiting', uploadId };
  const address = textOf(attributes, 'src') || textOf(attributes, 'url');
  return address === '' ? { kind: 'empty' } : { kind: 'address', address };
}

/** What changes in a block when its file is stored. The description of an image stays. */
export function storedFileAttributes(
  blockType: string,
  file: StoredFile,
): Record<string, string | number | null> {
  const reference = { fileId: file.id, pageId: file.pageId, uploadId: null, name: file.name };
  if (blockType === 'image') return { ...reference, src: null };
  return { ...reference, url: null, size: file.size };
}
