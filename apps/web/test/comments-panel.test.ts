// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { commentDrafts, draftKey } from '../src/comments/drafts.js';
import type { DraftScope, DraftTarget } from '../src/comments/drafts.js';
import type { PageComments, PageCommentsState } from '../src/comments/page-comments.js';
import type { CommentThread } from '../src/comments/types.js';
import { CommentsPanel } from '../src/components/comments/comments-panel.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const scope: DraftScope = { subject: 's', workspaceId: 'w', pageId: 'p' };
const resolved: CommentThread = {
  id: 'done',
  anchor: null,
  createdAt: '2026-05-20T10:00:00.000Z',
  resolvedAt: '2026-05-21T10:00:00.000Z',
  resolvedBy: null,
  commentCount: 0,
  comments: [],
};
const open: CommentThread = { ...resolved, id: 'live', resolvedAt: null };
const closers: (() => void)[] = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const { scope: of, target } of commentDrafts.getAll()) {
    commentDrafts.discard(draftKey(of, target));
  }
});

function show() {
  const state: PageCommentsState = {
    threads: [open, resolved],
    access: 'write',
    members: null,
    error: null,
  };
  const comments = {
    subscribe: () => () => {},
    getState: () => state,
    loadMembers: async () => {},
  } as unknown as PageComments;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  act(() =>
    root.render(
      createElement(CommentsPanel, {
        comments,
        scope,
        userId: 'u',
        activeThreadId: null,
        goneThreadIds: new Set<string>(),
        focus: { seq: 0, target: 'panel' },
        onActivate: () => {},
        onShowInPage: () => {},
        onClose: () => {},
      }),
    ),
  );
  closers.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  const click = (name: RegExp): void => {
    const button = [...host.querySelectorAll('button')].find((item) =>
      name.test(item.textContent ?? ''),
    );
    if (button === undefined) throw new Error(`No button ${name}`);
    act(() => button.click());
  };
  const report = () => host.querySelector('[data-testid="filtered-draft"]')?.textContent;
  return { host, click, report };
}

const type = (target: DraftTarget, text: string): void =>
  act(() => commentDrafts.write(scope, target, { text, mentions: [] }));

describe('unsent text under the other filter of the panel', () => {
  it('is reported for a new comment while the resolved threads are shown', () => {
    const { host, click, report } = show();
    type({ kind: 'new' }, 'half a thought');
    expect(report()).toBeUndefined();
    click(/^Resolved/);
    expect(host.querySelector('[data-composer="new"]')).toBeNull();
    expect(report()).toContain('Text that is not sent is under Open.');
    click(/^Show it$/);
    expect(report()).toBeUndefined();
    expect(host.querySelector<HTMLTextAreaElement>('[data-composer="new"] textarea')?.value).toBe(
      'half a thought',
    );
  });

  it('is reported for a reply under the filter of its thread only', () => {
    const { click, report } = show();
    type({ kind: 'reply', threadId: 'live' }, 'yes');
    expect(report()).toBeUndefined();
    click(/^Resolved/);
    expect(report()).toContain('under Open');
  });

  it('says nothing without typed text', () => {
    const { click, report } = show();
    type({ kind: 'new' }, '  ');
    click(/^Resolved/);
    expect(report()).toBeUndefined();
  });
});
