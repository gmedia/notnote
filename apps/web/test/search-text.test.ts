import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { ContentSaveTracker } from '../src/page-content-sync.js';
import {
  MAX_SEARCH_TEXT_LENGTH,
  createSearchTextClient,
  searchTextOf,
} from '../src/search-text-client.js';
import type { SearchTextResult } from '../src/search-text-client.js';
import { SEARCH_TEXT_IDLE_MS, SearchTextSync } from '../src/search-text-sync.js';
import type { SentSearchTexts } from '../src/search-text-sync.js';
import { FakeClock } from './fake-collab.js';

const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const docOf = (...texts: readonly string[]) => ({ type: 'doc', content: texts.map(paragraph) });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('searchTextOf', () => {
  it('has the words of every block, also in lists and across formatting', () => {
    const document = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'zeb' },
            { type: 'text', text: 'ra', marks: [{ type: 'bold' }] },
          ],
        },
        { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph('quokka')] }] },
      ],
    };
    expect(searchTextOf(document)).toBe('zebra\nquokka');
    expect(searchTextOf({ type: 'doc', content: [{ type: 'paragraph' }] })).toBe('');
  });

  it('cuts at the limit of the API without splitting a surrogate pair', () => {
    expect(searchTextOf(docOf('a'.repeat(MAX_SEARCH_TEXT_LENGTH)))).toHaveLength(100_000);
    expect(searchTextOf(docOf('a'.repeat(MAX_SEARCH_TEXT_LENGTH + 1)))).toHaveLength(100_000);
    // The pair would be at 99,999 and 100,000.
    const cut = searchTextOf(docOf(`${'a'.repeat(MAX_SEARCH_TEXT_LENGTH - 1)}😀b`));
    expect(cut).toBe('a'.repeat(MAX_SEARCH_TEXT_LENGTH - 1));
    const fits = searchTextOf(docOf(`${'a'.repeat(MAX_SEARCH_TEXT_LENGTH - 2)}😀b`));
    expect(fits).toBe(`${'a'.repeat(MAX_SEARCH_TEXT_LENGTH - 2)}😀`);
    const lines = searchTextOf(docOf(...Array.from({ length: 30 }, () => '😀'.repeat(2_500))));
    expect(lines.length).toBeLessThanOrEqual(MAX_SEARCH_TEXT_LENGTH);
    expect(lines.isWellFormed()).toBe(true);
  });

  it('has no NUL and no lone surrogate, which the API refuses', () => {
    const text = searchTextOf(docOf('ze\u0000bra \ud83d quokka'));
    expect(text).toBe('zebra \ufffd quokka');
  });
});

describe('createSearchTextClient', () => {
  const answer = (status: number, body: string | null = null) => {
    const calls: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const fetchImpl: typeof fetch = (url, init) => {
      calls.push({ url: String(url), init });
      return Promise.resolve(new Response(body, { status }));
    };
    const client = createSearchTextClient({ workspaceId: 'w 1', subject: 'alice', fetchImpl });
    return { calls, client };
  };

  it('puts the text as the user of the page', async () => {
    const { calls, client } = answer(204);
    expect(await client.send('p/1', 'zebra')).toBe('stored');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/v1/workspaces/w%201/pages/p%2F1/search-text');
    expect(calls[0]?.init?.method).toBe('PUT');
    expect(calls[0]?.init?.body).toBe('{"text":"zebra"}');
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get('authorization')).toBe('Bearer stub:alice');
    expect(headers.get('content-type')).toBe('application/json');
  });

  it('takes a refusal as an answer and throws for other failures', async () => {
    for (const status of [403, 404]) {
      expect(await answer(status).client.send('p', 'zebra')).toBe('refused');
    }
    const body = JSON.stringify({ error: { code: 'internal_error', message: 'Down' } });
    const error = await answer(500, body)
      .client.send('p', 'zebra')
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status: 500, code: 'internal_error', message: 'Down' });
    expect(() => createSearchTextClient({ workspaceId: 'w', subject: 'a b' })).toThrow();
  });

  it('ends the request when the caller aborts and when no answer comes', async () => {
    const signals: AbortSignal[] = [];
    const fetchImpl: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!(signal instanceof AbortSignal)) throw new Error('The request has no signal');
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason));
      });
    const options = { workspaceId: 'w', subject: 'alice', fetchImpl };
    const controller = new AbortController();
    const aborted = createSearchTextClient(options).send('p', 'zebra', controller.signal);
    controller.abort();
    await expect(aborted).rejects.toThrow();
    const late = createSearchTextClient({ ...options, timeoutMs: 5 }).send('p', 'zebra');
    await expect(late).rejects.toThrow('No answer within');
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });
});

interface Sent {
  readonly page: string;
  readonly text: string;
  readonly signal: AbortSignal;
  readonly answer: (result: SearchTextResult) => void;
  readonly fail: (error: Error) => void;
}

/** Pages that are open one after the other in one tab. */
function tab() {
  const clock = new FakeClock();
  const sent: SentSearchTexts = new Map();
  const requests: Sent[] = [];
  const open = (pageId: string, subject = 'alice', workspaceId = 'w') => {
    const page: { text: string | null } = { text: '' };
    const sync = new SearchTextSync({
      target: { workspaceId, pageId, subject },
      read: () => page.text,
      send: (text, signal) =>
        new Promise((answer, fail) => {
          requests.push({
            page: `${workspaceId}/${pageId}/${subject}`,
            text,
            signal,
            answer,
            fail,
          });
        }),
      sent,
      schedule: clock.schedule,
    });
    const change = (text: string | null) => {
      page.text = text;
      sync.changed();
    };
    return { sync, change };
  };
  const answerLast = async (result: SearchTextResult = 'stored') => {
    requests.at(-1)?.answer(result);
    await settle();
  };
  return { clock, requests, open, answerLast };
}

describe('SearchTextSync', () => {
  it('sends the latest text once, after a pause', () => {
    const { clock, requests, open } = tab();
    const page = open('p');
    page.change('z');
    clock.advance(SEARCH_TEXT_IDLE_MS - 1);
    page.change('zebra');
    clock.advance(SEARCH_TEXT_IDLE_MS - 1);
    expect(requests).toHaveLength(0);
    clock.advance(1);
    expect(requests.map(({ text }) => text)).toEqual(['zebra']);
  });

  it('sends a text again only if it differs from the last one of the page', async () => {
    const { clock, requests, open, answerLast } = tab();
    const page = open('p');
    page.change('zebra');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    await answerLast();
    page.change('zebra');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    page.sync.stop();
    const reopened = open('p');
    reopened.change('zebra');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    await settle();
    expect(requests).toHaveLength(1);
    reopened.change('');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    expect(requests.map(({ text }) => text)).toEqual(['zebra', '']);
  });

  it('remembers the sent text for one workspace, page and user only', async () => {
    const { clock, requests, open, answerLast } = tab();
    const scopes = [
      ['p', 'alice', 'w'],
      ['p2', 'alice', 'w'],
      ['p', 'bob', 'w'],
      ['p', 'alice', 'w2'],
    ] as const;
    for (const [pageId, subject, workspaceId] of scopes) {
      const page = open(pageId, subject, workspaceId);
      page.change('zebra');
      clock.advance(SEARCH_TEXT_IDLE_MS);
      await answerLast();
      page.sync.stop();
    }
    expect(requests.map(({ page }) => page)).toEqual([
      'w/p/alice',
      'w/p2/alice',
      'w/p/bob',
      'w2/p/alice',
    ]);
  });

  it('sends nothing from a timer of a page that was closed', () => {
    const { clock, requests, open } = tab();
    const first = open('p');
    first.change('zebra');
    first.sync.stop();
    const second = open('p2');
    second.change('quokka');
    first.change('zebra again');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    expect(requests.map(({ page, text }) => [page, text])).toEqual([['w/p2/alice', 'quokka']]);
  });

  it('aborts a running request when the page is closed and ignores its late answer', async () => {
    const { clock, requests, open, answerLast } = tab();
    const first = open('p');
    first.change('zebra');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    first.change('zebra quokka');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    first.sync.stop();
    expect(requests[0]?.signal.aborted).toBe(true);
    await answerLast();
    expect(requests).toHaveLength(1);
    // It is not known whether the server has the text, so the next visit sends it.
    open('p').change('zebra');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    expect(requests.map(({ text }) => text)).toEqual(['zebra', 'zebra']);
  });

  it('runs one request at a time and ends with the newest text', async () => {
    const { clock, requests, open, answerLast } = tab();
    const page = open('p');
    page.change('one');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    page.change('one two');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    expect(requests).toHaveLength(1);
    page.change('one two three');
    await answerLast();
    expect(requests.map(({ text }) => text)).toEqual(['one', 'one two three']);
  });

  it('does not repeat a failed or refused text until the next change', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { clock, requests, open, answerLast } = tab();
    const page = open('p');
    page.change('zebra');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    requests[0]?.fail(new Error('offline'));
    await settle();
    clock.advance(600_000);
    expect(requests).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);

    page.change('zebra');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    await answerLast('refused');
    clock.advance(600_000);
    expect(requests).toHaveLength(2);

    page.change('zebra');
    clock.advance(SEARCH_TEXT_IDLE_MS);
    await answerLast();
    expect(requests).toHaveLength(3);
  });

  it('sends nothing while the page does not allow it, and nothing of it changes a save', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const clock = new FakeClock();
    const sends: string[] = [];
    const tracker = new ContentSaveTracker<string>({
      getEncoded: () => 'content',
      append: () => Promise.resolve(),
      onChange: (state) => {
        if (state === 'saved') sync.changed();
      },
    });
    const sync = new SearchTextSync({
      target: { workspaceId: 'w', pageId: 'p', subject: 'alice' },
      read: () => (tracker.hasUnsavedEdits ? null : 'zebra'),
      send: (text) => {
        sends.push(text);
        return Promise.reject(new Error('Down'));
      },
      sent: new Map(),
      schedule: clock.schedule,
    });
    tracker.markDirty();
    sync.changed();
    clock.advance(SEARCH_TEXT_IDLE_MS);
    expect(sends).toEqual([]);
    for (const count of [1, 2]) {
      tracker.markDirty();
      await tracker.saveNow();
      clock.advance(SEARCH_TEXT_IDLE_MS);
      await settle();
      expect(sends).toHaveLength(count);
      expect(tracker.state).toBe('saved');
      expect(tracker.hasUnsavedEdits).toBe(false);
    }
  });
});
