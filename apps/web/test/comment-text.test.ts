import { describe, expect, it, vi } from 'vitest';
import { CommentDrafts, draftKey, strandedDrafts } from '../src/comments/drafts.js';
import type { DraftScope, DraftTarget } from '../src/comments/drafts.js';
import type { CommentThread } from '../src/comments/types.js';
import {
  EMPTY_TEXT,
  changeText,
  fromParts,
  insertMention,
  mentionQueryAt,
  sendProblem,
  toParts,
} from '../src/comments/mention-text.js';
import type { MentionText } from '../src/comments/mention-text.js';
import { stubUserId } from '../src/comments/stub-user.js';
import { formatWhen } from '../src/comments/when.js';

const budi = { userId: 'b', displayName: 'Budi Santoso' };

const typed = (text: string): MentionText => changeText(EMPTY_TEXT, text);

function mentioned(before: string, after = ''): MentionText {
  const start = typed(`${before}@bu${after}`);
  const query = mentionQueryAt(start, before.length + 3);
  if (query === null) throw new Error('No query');
  return insertMention(start, query, budi).value;
}

describe('mentions in a comment field', () => {
  it('finds the query only after a space, at the start or after a bracket', () => {
    expect(mentionQueryAt(typed('hi @bu'), 6)).toEqual({ start: 3, query: 'bu' });
    expect(mentionQueryAt(typed('@'), 1)).toEqual({ start: 0, query: '' });
    expect(mentionQueryAt(typed('(@Budi S'), 8)).toEqual({ start: 1, query: 'Budi S' });
    expect(mentionQueryAt(typed('mail@example'), 12)).toBeNull();
    expect(mentionQueryAt(typed('@ nobody'), 8)).toBeNull();
    expect(mentionQueryAt(mentioned('hi '), 8)).toBeNull();
  });

  it('sends a picked name as a mention and the rest as text', () => {
    const value = mentioned('see ', ' today');
    expect(value.text).toBe('see @Budi Santoso  today');
    expect(toParts(value)).toEqual([
      { type: 'text', text: 'see ' },
      { type: 'mention', userId: 'b' },
      { type: 'text', text: '  today' },
    ]);
  });

  it('keeps a mention when text around it changes and drops it when its name is edited', () => {
    const value = mentioned('a ');
    const before = changeText(value, `Hello ${value.text}`);
    expect(toParts(before)[1]).toEqual({ type: 'mention', userId: 'b' });
    const edited = changeText(value, value.text.replace('Santoso', 'Santos'));
    expect(toParts(edited)).toEqual([{ type: 'text', text: 'a @Budi Santos' }]);
  });

  it('turns the parts of a comment back into the same parts, with HTML as plain text', () => {
    const parts = [
      { type: 'text' as const, text: '<img src=x onerror=alert(1)> ' },
      { type: 'mention' as const, userId: 'b', displayName: null },
    ];
    const value = fromParts(parts);
    expect(value.text).toBe('<img src=x onerror=alert(1)> @Unknown person');
    expect(toParts(value)).toEqual([parts[0], { type: 'mention', userId: 'b' }]);
  });

  it('refuses white space and more text than the API takes', () => {
    expect(sendProblem(typed('  \n '))).toBe('Write something first.');
    expect(sendProblem(typed('x'.repeat(5_001)))).toContain('5,000');
    expect(sendProblem(typed('x'.repeat(5_000)))).toBeNull();
  });
});

describe('comment drafts', () => {
  const scope: DraftScope = { subject: 'alice', workspaceId: 'w', pageId: 'p' };
  const key = draftKey(scope, { kind: 'new' });

  it('keeps the text and says why when sending fails', async () => {
    const drafts = new CommentDrafts();
    drafts.write(scope, { kind: 'new' }, typed('important'));
    const sent = await drafts.send(key, () => Promise.resolve({ ok: false, message: 'Not sent.' }));
    expect(sent).toBe(false);
    expect(drafts.get(key)).toMatchObject({ error: 'Not sent.', isSending: false });
    expect(drafts.get(key)?.value.text).toBe('important');
  });

  it('keeps what was typed while the first text was on its way, and sends once', async () => {
    const drafts = new CommentDrafts();
    drafts.write(scope, { kind: 'new' }, typed('one'));
    let finish = (): void => {};
    const run = vi.fn(
      () => new Promise<{ ok: true }>((resolve) => (finish = () => resolve({ ok: true }))),
    );
    const first = drafts.send(key, run);
    expect(await drafts.send(key, run)).toBe(false);
    drafts.write(scope, { kind: 'new' }, typed('one two'));
    finish();
    expect(await first).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(drafts.get(key)?.value.text).toBe('one two');
  });

  it('keeps a place that was selected while the text was on its way, without that text', async () => {
    const drafts = new CommentDrafts();
    drafts.write(scope, { kind: 'new' }, typed('one'));
    await drafts.send(key, async () => {
      drafts.setAnchor(scope, { id: 'b', quote: 'next' });
      return { ok: true };
    });
    expect(drafts.get(key)).toMatchObject({ value: EMPTY_TEXT, anchor: { id: 'b' } });
  });

  it('names every text whose field is gone, and why', () => {
    const thread = (id: string, resolvedAt: string | null = null): CommentThread => ({
      id,
      anchor: null,
      createdAt: '',
      resolvedAt,
      resolvedBy: null,
      commentCount: 1,
      comments: [
        {
          id: 'c',
          author: null,
          parts: [],
          createdAt: '',
          editedAt: null,
          deleted: id === 'emptied',
        },
      ],
    });
    const threads = [thread('open'), thread('resolved', '2026-05-20'), thread('emptied')];
    const targets: DraftTarget[] = [
      { kind: 'new' },
      { kind: 'reply', threadId: 'open' },
      { kind: 'reply', threadId: 'resolved' },
      { kind: 'reply', threadId: 'gone' },
      { kind: 'edit', threadId: 'open', commentId: 'c' },
      { kind: 'edit', threadId: 'emptied', commentId: 'c' },
      { kind: 'edit', threadId: 'open', commentId: 'gone' },
    ];
    const drafts = new CommentDrafts();
    for (const target of targets) drafts.write(scope, target, typed('mine'));
    const stranded = (canWrite: boolean) =>
      strandedDrafts(drafts.getAll(), threads, canWrite).map(({ draft }) => draft.target);
    expect(stranded(true)).toEqual([targets[2], targets[3], targets[5], targets[6]]);
    expect(stranded(false)).toEqual(targets);
  });

  it('holds the tab open only while there is text, and keeps scopes apart', async () => {
    const held = vi.fn();
    const drafts = new CommentDrafts(held);
    drafts.setAnchor(scope, { id: 'a', quote: 'q' });
    expect(held).toHaveBeenLastCalledWith(false);
    drafts.write(scope, { kind: 'new' }, typed('text'));
    expect(held).toHaveBeenLastCalledWith(true);
    expect(drafts.get(draftKey({ ...scope, subject: 'bob' }, { kind: 'new' }))).toBeUndefined();
    await drafts.send(key, () => Promise.resolve({ ok: true }));
    expect(held).toHaveBeenLastCalledWith(false);
    expect(drafts.getAll()).toEqual([]);
  });
});

describe('the user ID of a stub login', () => {
  // The expected values come from `resolveStubUserId` of the API.
  it.each([
    ['alice', 'fb197f7b-e3bd-8f8a-a050-9efd778686b4'],
    ['shell-0a1b', 'c6b342df-2a82-853f-8bbe-6f88527e955f'],
    [
      'ünïcode-subject-that-is-much-longer-than-one-sha-block-of-64-bytes-for-sure-yes',
      '4f6efd41-68a9-82cc-8bf2-4b50099bc756',
    ],
    ['6BA7B811-9DAD-11D1-80B4-00C04FD430C8', '6ba7b811-9dad-11d1-80b4-00c04fd430c8'],
  ])('is the one of the API for %s', (subject, userId) => {
    expect(stubUserId(subject)).toBe(userId);
  });
});

it('writes the time of a comment as an age, then as a date', () => {
  const now = Date.parse('2026-05-20T12:00:00Z');
  expect(formatWhen('2026-05-20T11:59:30Z', now)).toBe('just now');
  expect(formatWhen('2026-05-20T11:15:00Z', now)).toBe('45 min ago');
  expect(formatWhen('2026-05-20T02:00:00Z', now)).toBe('10 h ago');
  expect(formatWhen('2026-05-02T12:00:00Z', now)).toBe('May 2');
  expect(formatWhen('2025-05-02T12:00:00Z', now)).toBe('May 2, 2025');
});
