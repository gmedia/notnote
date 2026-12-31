import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { NodeView } from '@tiptap/pm/view';
import { describeFileError } from '../file-client.js';
import { fileBlockState, textOf } from './file-blocks.js';
import { FileBox, FileContent, createLeafView } from './file-box.js';
import type { BoxContent } from './file-box.js';
import { filesOf } from './file-handling.js';
import { imageUrl } from './links.js';

/** Calls `run` when the element comes near the screen, and at once where a browser cannot tell. */
function whenVisible(element: Element, run: () => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    run();
    return () => undefined;
  }
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some(({ isIntersecting }) => isIntersecting)) return;
      observer.disconnect();
      run();
    },
    { rootMargin: '800px' },
  );
  observer.observe(element);
  return () => observer.disconnect();
}

export function createImageView(
  editor: Editor,
  initial: ProseMirrorNode,
  getPos: () => number | undefined,
): NodeView {
  const dom = document.createElement('figure');
  dom.className = 'nn-image';
  dom.dataset['type'] = 'image';
  const image = document.createElement('img');
  // Both must be set before the address, because that starts the request.
  image.setAttribute('referrerpolicy', 'no-referrer');
  image.setAttribute('loading', 'lazy');
  image.decoding = 'async';
  image.draggable = false;
  const box = new FileBox('figcaption');
  dom.append(image);

  /** Which image is shown or loaded, and how to release it. */
  let shown = { key: '', release: (): void => undefined };
  const content = new FileContent(editor, getPos, () => again());

  const showBox = (value: BoxContent, keepImage = false): void => {
    image.hidden = !keepImage;
    box.render(value, editor.isEditable);
    dom.append(box.dom);
  };
  const showUrl = (url: string): void => {
    image.hidden = false;
    if (image.getAttribute('src') !== url) image.src = url;
  };
  /**
   * Loads another image. The one before stays until `start` calls `ready`, so nothing flickers when
   * an upload ends.
   */
  const load = (key: string, start: (ready: () => void) => () => void): void => {
    if (shown.key === key) return;
    const releaseBefore = shown.release;
    shown = { key, release: releaseBefore };
    const release = start(releaseBefore);
    shown.release = () => {
      releaseBefore();
      release();
    };
  };
  const clear = (): void => {
    shown.release();
    shown = { key: '', release: () => undefined };
    image.removeAttribute('src');
  };

  const render = (node: ProseMirrorNode): void => {
    const { attrs } = node;
    const files = filesOf(editor);
    const state = fileBlockState(attrs, files?.pageId ?? '');
    const uploadId = textOf(attrs, 'uploadId');
    const alt = textOf(attrs, 'alt');
    const name = textOf(attrs, 'name') || alt || 'Image';
    image.alt = alt;
    content.watch(uploadId);
    const upload = content.uploadOf(uploadId);
    if (upload !== undefined) {
      const preview = upload.source.kind === 'file' ? upload.source.preview : null;
      if (preview !== null) {
        load(`upload ${uploadId}`, (ready) => {
          const url = URL.createObjectURL(preview);
          showUrl(url);
          ready();
          return () => URL.revokeObjectURL(url);
        });
      }
      showBox(content.ofUpload(upload), preview !== null);
      return;
    }
    switch (state.kind) {
      case 'stored':
        if (files === null) return;
        if (shown.key !== `file ${state.fileId}` && shown.key === '')
          showBox({ state: 'loading', name, note: 'Loading' });
        else if (shown.key !== `file ${state.fileId}`) box.dom.remove();
        load(`file ${state.fileId}`, (ready) => {
          let release = (): void => undefined;
          const stop = whenVisible(dom, () => {
            release = files.showImage(
              state.fileId,
              (url) => {
                box.dom.remove();
                showUrl(url);
                ready();
              },
              (error) => {
                const { message, canRetry } = describeFileError(error);
                const retry = (): void => {
                  clear();
                  again();
                };
                showBox({
                  state: 'missing',
                  name,
                  note: `Image not available. ${message}`,
                  actions: canRetry ? [{ label: 'Try again', isEdit: false, run: retry }] : [],
                });
              },
            );
          });
          return () => {
            stop();
            release();
          };
        });
        return;
      case 'foreign':
        clear();
        showBox(content.ofForeign(name, state));
        return;
      case 'waiting':
        clear();
        showBox(content.ofWaiting(name));
        return;
      case 'address': {
        const url = imageUrl(state.address);
        shown.release();
        shown = { key: 'address', release: () => undefined };
        box.dom.remove();
        if (url !== null) showUrl(url);
        else {
          clear();
          showBox(missingAddress(state.address, alt));
        }
        return;
      }
      case 'empty':
        clear();
        showBox(missingAddress('no address', alt));
    }
  };
  const missingAddress = (address: string, alt: string): BoxContent => ({
    state: 'missing',
    name: '',
    note: `Image not available: ${alt === '' ? address : `${alt} (${address})`}`,
  });

  const { view, renderAgain } = createLeafView(
    dom,
    render,
    () => {
      content.stop();
      clear();
    },
    initial,
  );
  const again = renderAgain;
  image.addEventListener('error', () => {
    const address = image.getAttribute('src');
    if (address === null) return;
    if (shown.key === 'address') showBox(missingAddress(address, image.alt));
    else if (shown.key.startsWith('file '))
      showBox({ state: 'missing', name: '', note: 'Image not available. The file is damaged.' });
  });
  render(initial);
  return view;
}
