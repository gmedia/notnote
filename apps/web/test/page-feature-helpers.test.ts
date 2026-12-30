import { afterEach, describe, expect, it, vi } from 'vitest';
// The real rules of the API, so that the two cannot drift apart unnoticed.
import { isPageCover, isPageIcon } from '../../api/src/page-features';
import { ApiClientError } from '../src/api';
import { flushContent, registerContentFlush } from '../src/content-flush';
import { coverUrlProblem } from '../src/cover-url';
import { EMOJI_CATEGORIES, searchEmoji } from '../src/emoji-data';
import { dropIndex, moveItem } from '../src/favorite-order';
import { nextGridIndex } from '../src/grid-keys';
import { trashErrorMessage } from '../src/trash-messages';
import { filterTrash, timeSince, trashedByName } from '../src/trash-view';
import type { TrashedPageDto } from '../src/types';
import { documentTitle } from '../src/use-document-title';

describe('emoji list', () => {
  const all = EMOJI_CATEGORIES.flatMap((group) => group.emoji);

  it('has only emoji that the API accepts, each once and with its own name', () => {
    expect(all.filter((choice) => !isPageIcon(choice.emoji))).toEqual([]);
    expect(new Set(all.map((choice) => choice.emoji)).size).toBe(all.length);
    expect(new Set(all.map((choice) => choice.name)).size).toBe(all.length);
    expect(all.every((choice) => choice.emoji !== '' && choice.name !== '')).toBe(true);
  });

  it('finds by every word of name, keywords and category, and leaves empty groups out', () => {
    const names = (query: string) =>
      searchEmoji(query).flatMap((group) => group.emoji.map((choice) => choice.name));
    expect(names('ROCKET')).toEqual(['rocket']);
    expect(names('green heart')).toEqual(['green heart']);
    expect(names('smileys ghost')).toEqual(['ghost']);
    expect(searchEmoji('no such emoji')).toEqual([]);
    expect(names('')).toHaveLength(all.length);
  });
});

describe('coverUrlProblem', () => {
  it.each([
    'https://example.org/a.png',
    'http://127.0.0.1:8080/a.png?size=2#x',
    'https://example.org/a%20b.png',
    'https://example.org/path/@name.png',
    '',
    'example.org/a.png',
    '//example.org/a.png',
    'ftp://example.org/a.png',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'https://',
    'https:///a.png',
    'https://user@example.org/a.png',
    'https://user:secret@example.org/a.png',
    'https://@example.org/a.png',
    'https://example.org/a b.png',
    'https://example.org/"a".png',
    "https://example.org/'a'.png",
    'https://example.org/<a>.png',
    'https://example.org\\a.png',
    `https://example.org/${'a'.repeat(2_000)}`,
  ])('agrees with the API about %j', (url) => {
    expect(coverUrlProblem(url) === null).toBe(isPageCover(url));
  });
});

describe('favorite order', () => {
  const ids = ['a', 'b', 'c'];

  it('moves within the list and keeps the same list when nothing changes', () => {
    expect(moveItem(ids, 'c', 0)).toEqual(['c', 'a', 'b']);
    expect(moveItem(ids, 'a', 9)).toEqual(['b', 'c', 'a']);
    expect(moveItem(ids, 'a', -1)).toBe(ids);
    expect(moveItem(ids, 'x', 1)).toBe(ids);
  });

  it('places a dragged item before or after another one', () => {
    const dropped = (from: string, over: string, after: boolean) =>
      moveItem(ids, from, dropIndex(ids, from, over, after));
    expect(dropped('c', 'a', false)).toEqual(['c', 'a', 'b']);
    expect(dropped('a', 'b', true)).toEqual(['b', 'a', 'c']);
    expect(dropped('a', 'c', false)).toEqual(['b', 'a', 'c']);
    expect(dropped('b', 'b', true)).toBe(ids);
  });
});

describe('nextGridIndex', () => {
  // Two rows of three and a shorter one.
  const cells = [0, 1, 2, 3, 4, 5, 6].map((i) => ({ x: (i % 3) * 40, y: Math.floor(i / 3) * 40 }));

  it('moves to the nearest cell of the next row and stays at the edges', () => {
    expect(nextGridIndex('ArrowDown', 2, cells)).toBe(5);
    expect(nextGridIndex('ArrowDown', 5, cells)).toBe(6);
    expect(nextGridIndex('ArrowUp', 6, cells)).toBe(3);
    expect(nextGridIndex('ArrowUp', 1, cells)).toBe(1);
    expect(nextGridIndex('ArrowLeft', 0, cells)).toBe(0);
    expect(nextGridIndex('ArrowRight', 6, cells)).toBe(6);
    expect(nextGridIndex('End', 0, cells)).toBe(6);
    expect(nextGridIndex('a', 0, cells)).toBeNull();
  });
});

describe('trash texts', () => {
  const entry = (title: string): TrashedPageDto => ({
    id: title,
    title,
    icon: null,
    trashedAt: '2026-01-01T00:00:00.000Z',
    trashedBy: null,
    parentId: null,
    restoresToRoot: false,
  });

  it('searches the titles as they are shown', () => {
    const entries = [entry('Budget'), entry('')];
    expect(filterTrash(entries, ' budG ')).toEqual([entries[0]]);
    expect(filterTrash(entries, 'untitled')).toEqual([entries[1]]);
  });

  it('names who deleted without showing a whole ID', () => {
    expect(trashedByName(null)).toBe('a deleted user');
    expect(trashedByName({ userId: 'u', displayName: null })).toBe('a former member');
    expect(trashedByName({ userId: 'u', displayName: 'Bob' })).toBe('Bob');
    const id = '9e777c17-80a7-8b22-adae-a4354792f031';
    expect(trashedByName({ userId: id, displayName: id })).toBe('user 9e777c17');
  });

  it('says how long ago, and the date after a week', () => {
    const now = Date.parse('2026-01-10T12:00:00.000Z');
    const ago = (ms: number) => timeSince(new Date(now - ms).toISOString(), now);
    expect(ago(5_000)).toBe('just now');
    expect(ago(5 * 60_000)).toBe('5 minutes ago');
    expect(ago(3 * 3_600_000)).toBe('3 hours ago');
    expect(ago(86_400_000)).toBe('yesterday');
    expect(ago(30 * 86_400_000)).toBe('Dec 11, 2025');
  });

  it('says what did not happen and why, for every kind of refusal', () => {
    const refused = (code: string) => new ApiClientError('From the API', 409, code);
    expect(trashErrorMessage('trash', refused('forbidden'))).toContain(
      'edit access to every database inside it',
    );
    expect(trashErrorMessage('delete', refused('forbidden'))).toContain(
      'edit access to every database inside',
    );
    expect(trashErrorMessage('restore', refused('page_not_in_trash'))).toContain(
      'not in the trash any more',
    );
    expect(trashErrorMessage('delete', refused('something_new'))).toBe(
      'The page was not deleted. From the API',
    );
    expect(trashErrorMessage('trash', new Error('secret detail'))).toBe(
      'The page was not moved to the trash. Request failed',
    );
  });
});

describe('documentTitle', () => {
  it('names the open page with its icon', () => {
    const page = { id: 'p', title: 'Plan', parentId: null, kind: 'page' } as const;
    expect(documentTitle(null)).toBe('NotNote');
    expect(documentTitle(page)).toBe('Plan · NotNote');
    expect(documentTitle({ ...page, title: '', icon: '🚀' })).toBe('🚀 Untitled · NotNote');
  });
});

describe('flushContent', () => {
  afterEach(() => vi.useRealTimers());
  const target = { workspaceId: 'w', pageId: 'p', subject: 's' };

  it('waits for the open editors of the given pages only', async () => {
    const flush = vi.fn(() => Promise.resolve());
    const withdraw = registerContentFlush(target, flush);
    await flushContent([{ ...target, pageId: 'other' }]);
    expect(flush).not.toHaveBeenCalled();
    await flushContent([target]);
    expect(flush).toHaveBeenCalledTimes(1);
    withdraw();
    await flushContent([target]);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('gives up on a save that hangs, and ignores one that fails', async () => {
    vi.useFakeTimers();
    const withdraw = registerContentFlush(target, () => new Promise<void>(() => {}));
    let done = false;
    const waiting = flushContent([target], 1_000).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(done).toBe(true);
    withdraw();
    registerContentFlush(target, () => Promise.reject(new Error('offline')))();
    await expect(flushContent([target])).resolves.toBeUndefined();
  });
});
