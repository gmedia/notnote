import { expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { ApiClientError } from '../src/api';
import * as S from '../src/page-content-sync.js';
import { HONEST, brokenUpdate, honestUpdates, textOf } from './broken-updates.js';
const srcDoc = new Y.Doc();
srcDoc.getText('t').insert(0, 'hi');
const U = S.encodeStateUpdate(srcDoc);
const item = (seq: number) => ({ seq: String(seq), update: U, createdAt: 't' });
const b = (n: number, next: string, f = 1): S.ReplayPage => {
  return { updates: Array.from({ length: n }, (_, i) => item(f + i)), nextAfterSeq: next };
};
const LARGE = { timeout: 60_000 };
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}
const baseOpts = { workspaceId: 'w', pageId: 'p', subject: 'alice' };
function deferred<T>() {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
function fakeFetch(...queue: Array<[number, unknown]>) {
  const calls: Array<[string | undefined, string, string | null, string | null]> = [];
  const bodies: unknown[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const [status, body] = queue.shift() ?? [200, {}];
    const h = new Headers(init?.headers);
    bodies.push(typeof init?.body === 'string' ? JSON.parse(init.body) : undefined);
    calls.push([init?.method, String(input), h.get('authorization'), h.get('content-type')]);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  return { fetchImpl, calls, bodies };
}
const makeClient = (fetchImpl: typeof fetch, extra = {}) =>
  S.createPageUpdatesClient({ ...baseOpts, fetchImpl, ...extra });
it('base64 round-trips bytes 0..255, UTF-8 non-ASCII, large and empty arrays', () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  expect(Array.from(S.decodeBase64(S.encodeBase64(all)))).toEqual(Array.from(all));
  const utf8 = new TextEncoder().encode('café 🌍');
  expect(new TextDecoder().decode(S.decodeBase64(S.encodeBase64(utf8)))).toBe('café 🌍');
  const big = Uint8Array.from({ length: 300_123 }, (_, i) => (i * 31) % 256);
  expect(S.encodeBase64(S.decodeBase64(S.encodeBase64(big)))).toBe(S.encodeBase64(big));
  expect(S.encodeBase64(new Uint8Array(0))).toBe('');
  expect(S.decodeBase64('')).toHaveLength(0);
});
it.each([
  [['10', '2'], '10'],
  [['9007199254740993', '9007199254740992'], '9007199254740993'],
])('applyLogToDoc BigInt-sorts %j -> %s', (seqs, want) => {
  const d = new Y.Doc();
  const entries = seqs.map((seq) => ({ seq, update: U }));
  expect(S.applyLogToDoc(d, Object.freeze(entries))).toBe(want);
  S.applyLogToDoc(d, entries);
  expect(d.getText('t').toString()).toBe('hi');
  expect(S.applyLogToDoc(new Y.Doc(), [])).toBe('0');
});
it.each([
  ['limit 2 partial', 2, [b(2, '2'), b(2, '4', 3), b(1, '5', 5)], ['0:2', '2:2', '4:2'], '5'],
  ['default 500 partial', undefined, [b(499, '499')], ['0:500'], '499'],
  ['empty page', undefined, [b(0, '0')], ['0:500'], '0'],
])('loadPageContent %s', async (_name, limit, pages, wantSeen, wantMax) => {
  const queue = [...pages];
  const fetchPage = vi.fn((after: string, l: number) =>
    Promise.resolve(queue.shift() ?? b(0, after)),
  );
  expect(await S.loadPageContent(new Y.Doc(), fetchPage, limit)).toBe(wantMax);
  expect(fetchPage.mock.calls.map(([a, l]) => `${a}:${l}`)).toEqual(wantSeen);
});
it.each([
  ['loadPageContent', S.loadPageContent],
  ['loadPageContentAtOnce', S.loadPageContentAtOnce],
])('%s reads a log of any length', async (_name, load) => {
  const author = new Y.Doc();
  const log: S.ReplayPage['updates'][number][] = [];
  author.on('update', (update: Uint8Array) => {
    log.push({ ...item(log.length + 1), update: S.encodeBase64(update) });
  });
  for (let i = 0; i < 1001; i += 1) author.getText('content').insert(i, String(i % 10));
  const fetchPage = async (after: string, limit: number): Promise<S.ReplayPage> => {
    const updates = log.slice(Number(after), Number(after) + limit);
    return { updates, nextAfterSeq: updates.at(-1)?.seq ?? after };
  };
  const doc = new Y.Doc();
  expect(await load(doc, fetchPage, 2)).toBe('1001');
  expect(textOf(doc)).toBe(textOf(author));
});
it.each([
  ['loadPageContent', S.loadPageContent],
  ['loadPageContentAtOnce', S.loadPageContentAtOnce],
])('%s keeps rows of an earlier answer that Yjs drops with a broken one', async (_name, load) => {
  const author = new Y.Doc();
  author.clientID = 5;
  const typed: Uint8Array[] = [];
  author.on('update', (update: Uint8Array) => typed.push(update));
  for (const [index, letter] of [...'abcd'].entries())
    author.getText('content').insert(index, letter);
  const [start, ...rest] = typed;
  const [hello] = honestUpdates();
  // All rows but the last two wait for a predecessor. `hello` completes the broken one.
  const rows = [brokenUpdate(HONEST, 5), ...rest, hello, start ?? hello];
  const fetchPage = async (after: string, limit: number): Promise<S.ReplayPage> => {
    const updates = rows
      .map((update, i) => ({ ...item(i + 1), update: S.encodeBase64(update) }))
      .slice(Number(after), Number(after) + limit);
    return { updates, nextAfterSeq: updates.at(-1)?.seq ?? after };
  };
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const doc = new Y.Doc();
  try {
    await load(doc, fetchPage, 2);
  } finally {
    errorSpy.mockRestore();
  }
  expect([...textOf(doc)].sort().join('')).toBe('abcdehllo');
});
it('loadPageContent finds everything around broken rows in random logs', LARGE, async () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    for (let seed = 1; seed <= 1200; seed += 1) {
      const random = randomFrom(seed);
      const pick = (count: number): number => Math.floor(random() * count);
      const rows: Uint8Array[] = [];
      const authors = [10, 11, 12].map((clientID) => {
        const doc = new Y.Doc();
        doc.clientID = clientID;
        doc.on('update', (update: Uint8Array, origin: unknown) => {
          if (origin !== 'sync') rows.push(update);
        });
        return doc;
      });
      const anyAuthor = (): Y.Doc => authors[pick(authors.length)] ?? new Y.Doc();
      for (let step = 4 + pick(14); step > 0; step -= 1) {
        const author = anyAuthor();
        if (random() < 0.4) Y.applyUpdate(author, Y.encodeStateAsUpdate(anyAuthor()), 'sync');
        const text = author.getText('content');
        text.insert(pick(text.length + 1), 'abc'.slice(0, 1 + pick(3)));
      }
      const complete = new Y.Doc();
      for (const row of rows) Y.applyUpdate(complete, row);
      for (let moves = pick(rows.length + 1); moves > 0; moves -= 1)
        rows.splice(pick(rows.length), 0, ...rows.splice(pick(rows.length), 1));
      for (let broken = 1 + pick(3); broken > 0; broken -= 1)
        rows.splice(pick(rows.length + 1), 0, brokenUpdate(10 + pick(3), 1 + pick(8)));
      const fetchPage = async (after: string, limit: number): Promise<S.ReplayPage> => {
        const updates = rows
          .map((update, i) => ({ ...item(i + 1), update: S.encodeBase64(update) }))
          .slice(Number(after), Number(after) + limit);
        return { updates, nextAfterSeq: updates.at(-1)?.seq ?? after };
      };
      const doc = new Y.Doc();
      await S.loadPageContent(doc, fetchPage, seed % 5 === 0 ? 500 : 1 + pick(4));
      const known = Y.decodeStateVector(Y.encodeStateVector(doc));
      for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(complete)))
        expect(known.get(client) ?? 0, `seed ${seed}`).toBeGreaterThanOrEqual(clock);
    }
  } finally {
    errorSpy.mockRestore();
  }
});
it.each([
  ['stops', '5'],
  ['goes back', '4'],
])('loadPageContent fails when the cursor %s after a full answer', async (_name, next) => {
  const fetchPage = vi.fn(async (after: string) => b(1, after === '0' ? '5' : next));
  await expect(S.loadPageContent(new Y.Doc(), fetchPage, 1)).rejects.toThrow(/did not advance/);
  expect(fetchPage).toHaveBeenCalledTimes(2);
});
it('client sends exact GET/POST requests, headers and bodies and parses responses', async () => {
  const page: S.ReplayPage = { updates: [item(1)], nextAfterSeq: '1' };
  const dto = { seq: '2', createdAt: 'now' };
  const f = fakeFetch([200, page], [201, dto]);
  expect(await makeClient(f.fetchImpl).replay('0')).toEqual(page);
  const extra = { workspaceId: 'w/1', pageId: 'p', subject: 'bob', baseUrl: 'http://x/' };
  await expect(makeClient(f.fetchImpl, extra).append('AQ==')).resolves.toEqual(dto);
  expect(f.bodies).toEqual([undefined, { update: 'AQ==' }]);
  expect(f.calls).toEqual([
    [
      'GET',
      '/v1/workspaces/w/pages/p/updates?afterSeq=0&limit=500&partial=true',
      'Bearer stub:alice',
      null,
    ],
    ['POST', 'http://x/v1/workspaces/w%2F1/pages/p/updates', 'Bearer stub:bob', 'application/json'],
  ]);
});
it.each([403, 404])('client preserves %i in ApiClientError', async (status) => {
  const c = makeClient(fakeFetch([status, {}]).fetchImpl);
  const err = await c.replay('0').catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiClientError);
  expect((err as ApiClientError).status).toBe(status);
});
it.each(['', 'a b', 'stub:alice'])('client rejects invalid subject %j pre-fetch', (subject) => {
  const f = fakeFetch();
  expect(() => makeClient(f.fetchImpl, { subject })).toThrow('Invalid stub subject');
  expect(f.calls).toHaveLength(0);
});
it('tracker dirty -> saving -> saved with onChange and payload', async () => {
  const d = deferred<{ seq: string }>();
  const states: S.ContentSaveState[] = [];
  const send = vi.fn(() => d.promise);
  const onChange = (s: S.ContentSaveState) => states.push(s);
  const t = new S.ContentSaveTracker({ getEncoded: () => 'e', append: send, onChange });
  t.markDirty();
  const p = t.saveNow();
  expect(t.state).toBe('saving');
  d.resolve({ seq: '1' });
  await p;
  expect([t.state, states]).toEqual(['saved', ['dirty', 'saving', 'saved']]);
  expect(send).toHaveBeenCalledWith('e');
});
it('tracker stays dirty on mid-save edit and dedupes concurrent saveNow', async () => {
  const d = deferred<{ seq: string }>();
  const send = vi.fn(() => d.promise);
  const t = new S.ContentSaveTracker({ getEncoded: () => 'g', append: send });
  t.markDirty();
  const p1 = t.saveNow();
  expect(t.saveNow()).toBe(p1);
  t.markDirty();
  expect(t.state).toBe('dirty');
  d.resolve({ seq: '1' });
  await p1;
  expect([t.state, send.mock.calls.length]).toEqual(['dirty', 1]);
});
it('tracker errors on reject then retries to saved', async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce({ seq: '3' });
  const t = new S.ContentSaveTracker({ getEncoded: () => 'g', append: send });
  await expect(t.saveNow()).rejects.toThrow('x');
  expect(t.state).toBe('error');
  await t.saveNow();
  expect([t.state, send.mock.calls.length]).toEqual(['saved', 2]);
});
it('loadPageContent opens a page with an unreadable stored update', async () => {
  const [first, second] = honestUpdates();
  const updates = [first, brokenUpdate(HONEST, 5), second].map((update, i) => ({
    ...item(i + 1),
    update: S.encodeBase64(update),
  }));
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const doc = new Y.Doc();
  try {
    expect(await S.loadPageContent(doc, async () => ({ updates, nextAfterSeq: '3' }))).toBe('3');
    expect(errorSpy).toHaveBeenCalledTimes(1);
  } finally {
    errorSpy.mockRestore();
  }
  expect(textOf(doc)).toBe('helloabc');
});
