import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { NodeView } from '@tiptap/pm/view';
import { createBlockActions } from './block-actions.js';
import { LINK_ATTRIBUTES } from './bookmark.js';
import { createLeafView } from './file-box.js';
import { createLineIcon } from './line-icon.js';
import { MEDIA_LABELS, mediaDisplay } from './media.js';
import type { MediaType } from './media.js';

/**
 * Creating the element starts the request, so there is none before the block is on the page. The
 * address must be one that `mediaDisplay` allows.
 */
function createPlayer(type: MediaType, src: string): HTMLElement {
  if (type === 'pdf') {
    const frame = document.createElement('iframe');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.setAttribute('loading', 'lazy');
    frame.src = src;
    return frame;
  }
  const player = document.createElement(type);
  player.controls = true;
  player.preload = 'metadata';
  player.setAttribute('referrerpolicy', 'no-referrer');
  player.setAttribute('playsinline', '');
  player.src = src;
  return player;
}

/**
 * Chromium shows no PDF in a frame with `sandbox` ("This page has been blocked by Chromium"), and
 * without it a page of this app could read the editor. So a PDF of this origin is not framed; the
 * block keeps its link to it.
 */
function frameable(type: MediaType, src: string): boolean {
  return type !== 'pdf' || new URL(src).origin !== location.origin;
}

function part(className: string, text: string): HTMLElement {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = text;
  return element;
}

function createLink(type: MediaType, href: string): HTMLAnchorElement {
  const link = document.createElement('a');
  link.className = 'nn-media-link';
  for (const [name, value] of Object.entries({ href, ...LINK_ATTRIBUTES })) {
    link.setAttribute(name, value);
  }
  link.draggable = false;
  const label = type === 'pdf' ? MEDIA_LABELS.pdf : type;
  link.append(createLineIcon('external'), `Open ${label}`);
  return link;
}

export function createMediaView(
  editor: Editor,
  type: MediaType,
  initial: ProseMirrorNode,
  getPos: () => number | undefined,
): NodeView {
  const dom = document.createElement('figure');
  dom.className = 'nn-media';
  dom.dataset['type'] = type;
  const line = document.createElement('figcaption');
  line.className = 'nn-media-line';
  const actions = createBlockActions(editor, getPos);
  dom.append(line);
  let player: HTMLElement | null = null;
  let loaded: string | null = null;
  let hasFailed = false;

  const load = (src: string | null): void => {
    player?.remove();
    player = src === null ? null : createPlayer(type, src);
    loaded = src;
    hasFailed = false;
    if (player === null) return;
    dom.prepend(player);
    const current = player;
    current.addEventListener('error', () => {
      if (player !== current) return;
      hasFailed = true;
      renderAgain();
    });
  };
  const render = ({ attrs }: ProseMirrorNode): void => {
    const { src, title, problem } = mediaDisplay(type, attrs);
    const frameSrc = src !== null && frameable(type, src) ? src : null;
    const refused = src !== null && frameSrc === null;
    // A new text must not stop what is playing.
    if (frameSrc !== loaded) load(frameSrc);
    dom.dataset['state'] = src === null ? 'broken' : hasFailed || refused ? 'failed' : 'shown';
    player?.setAttribute(type === 'pdf' ? 'title' : 'aria-label', title);
    const note = hasFailed
      ? `This ${type} cannot be played here.`
      : refused
        ? 'This PDF cannot be shown here.'
        : problem;
    line.replaceChildren(
      part('nn-media-title', title),
      ...(note === '' ? [] : [part('nn-media-problem', note)]),
      // A frame does not say that it shows nothing, and phones often show no PDF in it.
      ...(src !== null && (type === 'pdf' || hasFailed) ? [createLink(type, src)] : []),
      actions.dom,
    );
    actions.nameBlock(`${type === 'pdf' ? MEDIA_LABELS.pdf : type} ${title}`);
  };
  const { view, renderAgain } = createLeafView(dom, render, () => undefined, initial);
  render(initial);
  return view;
}
