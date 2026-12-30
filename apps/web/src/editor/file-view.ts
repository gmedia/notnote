import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { NodeView } from '@tiptap/pm/view';
import { describeFileError, formatFileSize } from '../file-client.js';
import { fileBlockState, textOf } from './file-blocks.js';
import { FileBox, FileContent, createLeafView } from './file-box.js';
import type { BoxContent } from './file-box.js';
import { filesOf } from './file-handling.js';
import { imageUrl } from './links.js';

export function createFileView(
  editor: Editor,
  initial: ProseMirrorNode,
  getPos: () => number | undefined,
): NodeView {
  const dom = document.createElement('div');
  dom.className = 'nn-file';
  dom.dataset['type'] = 'file';
  const box = new FileBox('div');
  dom.append(box.dom);
  const content = new FileContent(editor, getPos, () => again());
  let problem = '';

  const contentOf = ({ attrs }: ProseMirrorNode): BoxContent => {
    const files = filesOf(editor);
    const state = fileBlockState(attrs, files?.pageId ?? '');
    const uploadId = textOf(attrs, 'uploadId');
    const name = textOf(attrs, 'name') || textOf(attrs, 'url') || 'File';
    content.watch(uploadId);
    const upload = content.uploadOf(uploadId);
    if (upload !== undefined) return content.ofUpload(upload);
    switch (state.kind) {
      case 'stored': {
        const size = Number(attrs['size']);
        const download = (): void => {
          problem = '';
          files?.download(state.fileId, name).catch((error: unknown) => {
            problem = describeFileError(error).message;
            again();
          });
          again();
        };
        return {
          state: problem === '' ? 'stored' : 'missing',
          name,
          note: problem === '' ? (size >= 0 ? formatFileSize(size) : '') : problem,
          actions: [{ label: 'Download', isEdit: false, run: download }],
          subject: state.fileId,
        };
      }
      case 'foreign':
        return content.ofForeign(name, state);
      case 'waiting':
        return content.ofWaiting(name);
      case 'address': {
        const url = imageUrl(state.address);
        const open = (): void => void window.open(url ?? '', '_blank', 'noopener,noreferrer');
        return {
          state: 'address',
          name,
          note: url === null ? 'This address cannot be opened.' : new URL(url).host,
          actions: url === null ? [] : [{ label: 'Open', isEdit: false, run: open }],
        };
      }
      case 'empty':
        return { state: 'missing', name, note: 'No file' };
    }
  };

  const render = (node: ProseMirrorNode): void => box.render(contentOf(node), editor.isEditable);
  const { view, renderAgain } = createLeafView(dom, render, () => content.stop(), initial);
  const again = renderAgain;
  render(initial);
  return view;
}
