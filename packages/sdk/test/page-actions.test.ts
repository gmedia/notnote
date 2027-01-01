import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  createClient,
  NotNoteHttpError,
  type BulkMovePagesInput,
  type BulkMovePagesResult,
  type DuplicatePageOptions,
  type DuplicatePageResult,
  type EmptyTrashResult,
  type NotNoteClient,
  type SdkOptions,
} from '../src/index';

const BASE_URL = 'https://notnote.example';
const TOKEN = 'stub:alice';

const IDS = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  pageId: '22222222-2222-4222-8222-222222222222',
  childId: '33333333-3333-4333-8333-333333333333',
  parentId: '44444444-4444-4444-8444-444444444444',
};

const DUPLICATE_ANSWER = {
  id: '55555555-5555-4555-8555-555555555555',
  title: 'Plan',
  parentId: IDS.parentId,
  kind: 'page',
  icon: null,
  cover: null,
  copiedPageIds: ['55555555-5555-4555-8555-555555555555', IDS.childId],
  skipped: 1,
};

function answering(...answers: readonly (() => Response)[]) {
  let next = 0;
  return vi.fn<typeof fetch>(async () => {
    const answer = answers[Math.min(next, answers.length - 1)];
    next += 1;
    if (answer === undefined) {
      throw new Error('no answer was given');
    }
    return answer();
  });
}

function clientWith(fetchImpl: typeof fetch, options: Partial<SdkOptions> = {}): NotNoteClient {
  return createClient({ baseUrl: BASE_URL, token: TOKEN, fetchImpl, ...options });
}

function requestsOf(fetchImpl: ReturnType<typeof answering>): Request[] {
  return fetchImpl.mock.calls.map(([input, init]) => new Request(String(input), init));
}

async function errorOf(promise: Promise<unknown>): Promise<NotNoteError> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof NotNoteError)) {
    throw new Error('expected a NotNoteError');
  }
  return error;
}

async function errorBody(error: NotNoteError): Promise<unknown> {
  if (!(error instanceof NotNoteHttpError)) throw new Error('expected NotNoteHttpError');
  return error.cause.json();
}

describe('page actions', () => {
  it('are typed with the exported public types', () => {
    expectTypeOf<DuplicatePageOptions['workspaceId']>().toEqualTypeOf<string>();
    expectTypeOf<DuplicatePageOptions['includeChildren']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<DuplicatePageResult['copiedPageIds']>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<BulkMovePagesInput['parentId']>().toEqualTypeOf<string | null>();
    expectTypeOf<BulkMovePagesResult['moved']>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<EmptyTrashResult['deleted']>().toEqualTypeOf<number>();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('pages.duplicate', () => {
    it('sends {} by default, explicit booleans when given, and returns the root copy result', async () => {
      const fetchImpl = answering(
        () => Response.json(DUPLICATE_ANSWER, { status: 201 }),
        () => Response.json({ ...DUPLICATE_ANSWER, icon: null, cover: null }, { status: 201 }),
        () => Response.json(DUPLICATE_ANSWER, { status: 201 }),
      );
      const { pages } = clientWith(fetchImpl);

      const omitted = await pages.duplicate(IDS.pageId, { workspaceId: IDS.workspaceId });
      expect(omitted).toEqual(DUPLICATE_ANSWER);
      await pages.duplicate(IDS.pageId, {
        workspaceId: IDS.workspaceId,
        includeChildren: true,
      });
      const withoutChildren = await pages.duplicate(IDS.pageId, {
        workspaceId: IDS.workspaceId,
        includeChildren: false,
      });
      expect(withoutChildren.copiedPageIds).toEqual(DUPLICATE_ANSWER.copiedPageIds);

      const requests = requestsOf(fetchImpl);
      const expectedPath = `${BASE_URL}/v1/workspaces/${IDS.workspaceId}/pages/${IDS.pageId}/duplicate`;
      const bodies = [];
      for (const [index, request] of requests.entries()) {
        expect(request.method).toBe('POST');
        expect(request.url).toBe(expectedPath);
        expect(request.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
        expect(request.headers.get('content-type')).toBe('application/json');
        bodies.push(await request.json());
        expect(index).toBeLessThan(3);
      }
      expect(bodies).toEqual([{}, { includeChildren: true }, { includeChildren: false }]);
    });

    it('accepts pages without icon and cover and keeps extra response fields', async () => {
      const older = {
        id: DUPLICATE_ANSWER.id,
        title: 'Plan',
        parentId: null,
        kind: 'page',
        copiedPageIds: [DUPLICATE_ANSWER.id],
        skipped: 0,
        notice: 'extra',
      };
      const result = await clientWith(
        answering(() => Response.json(older, { status: 201 })),
      ).pages.duplicate(IDS.pageId, { workspaceId: IDS.workspaceId });
      expect(result).toEqual(older);
    });

    it('never retries on 500, 503 or network failure and keeps API error codes readable', async () => {
      vi.useFakeTimers();
      try {
        const opts = { maxRetries: 3, timeoutMs: 10_000 };
        for (const status of [500, 503]) {
          const failing = answering(() => new Response('{}', { status }));
          const { pages } = clientWith(failing, { maxRetries: 3 });
          const promise = pages.duplicate(IDS.pageId, {
            workspaceId: IDS.workspaceId,
            ...opts,
          });
          const checked = errorOf(promise);
          await vi.advanceTimersByTimeAsync(30_000);
          expect(await checked).toMatchObject({ code: 'http_error', status });
          expect(failing).toHaveBeenCalledTimes(1);
        }

        const lost = vi.fn<typeof fetch>(async () => {
          throw new TypeError('network down');
        });
        const networkOpts = { maxRetries: 4, timeoutMs: 10_000 };
        const networkPromise = clientWith(lost, { maxRetries: 4 }).pages.duplicate(IDS.pageId, {
          workspaceId: IDS.workspaceId,
          ...networkOpts,
        });
        const networkChecked = errorOf(networkPromise);
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await networkChecked).code).toBe('network_error');
        expect(lost).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }

      const limit = answering(
        () =>
          new Response('{"error":{"code":"duplicate_limit_exceeded"}}', {
            status: 400,
            headers: { 'content-type': 'application/json' },
          }),
      );
      const error = await errorOf(
        clientWith(limit).pages.duplicate(IDS.pageId, { workspaceId: IDS.workspaceId }),
      );
      expect(await errorBody(error)).toEqual({ error: { code: 'duplicate_limit_exceeded' } });
      expect(limit).toHaveBeenCalledTimes(1);
    });

    it('rejects non-boolean includeChildren and bad IDs before sending', async () => {
      const fetchImpl = answering(() => Response.json(DUPLICATE_ANSWER, { status: 201 }));
      const { pages } = clientWith(fetchImpl);
      const badFlag = await errorOf(
        Reflect.apply(pages.duplicate, pages, [
          IDS.pageId,
          { workspaceId: IDS.workspaceId, includeChildren: 'yes' },
        ]),
      );
      expect(badFlag.code).toBe('invalid_input');
      const badWorkspace = await errorOf(pages.duplicate(IDS.pageId, { workspaceId: '../other' }));
      expect(badWorkspace.code).toBe('invalid_id');
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe('pages.bulkMove', () => {
    it('sends ONLY pageIds and parentId (never workspaceId or options) and moves to root with null', async () => {
      const fetchImpl = answering(() =>
        Response.json({ moved: [IDS.pageId], skipped: 1 }, { status: 200 }),
      );
      const controller = new AbortController();
      const result = await clientWith(fetchImpl).pages.bulkMove({
        pageIds: [IDS.pageId, IDS.pageId],
        parentId: null,
        workspaceId: IDS.workspaceId,
        signal: controller.signal,
        timeoutMs: 5_000,
      });

      expect(result).toEqual({ moved: [IDS.pageId], skipped: 1 });
      const [request] = requestsOf(fetchImpl);
      expect(request?.method).toBe('POST');
      expect(request?.url).toBe(`${BASE_URL}/v1/workspaces/${IDS.workspaceId}/pages/bulk-move`);
      expect(request?.headers.get('content-type')).toBe('application/json');
      const raw = await request?.json();
      expect(Object.keys(Object(raw)).sort()).toEqual(['pageIds', 'parentId']);
      expect(raw).toEqual({ pageIds: [IDS.pageId, IDS.pageId], parentId: null });
    });

    it('sends non-null parentId and allows one and 100 IDs', async () => {
      const fetchImpl = answering(() => Response.json({ moved: [], skipped: 0 }));
      const { pages } = clientWith(fetchImpl);

      await pages.bulkMove({
        pageIds: [IDS.pageId],
        parentId: IDS.parentId,
        workspaceId: IDS.workspaceId,
      });
      const hundred = Array.from({ length: 100 }, (_, i) => `page-${i}`);
      await pages.bulkMove({
        pageIds: hundred,
        parentId: IDS.parentId,
        workspaceId: IDS.workspaceId,
      });

      expect(requestsOf(fetchImpl)[1]).toBeDefined();
      const body: unknown = await requestsOf(fetchImpl)[1]?.json();
      expect(body).toEqual({ pageIds: hundred, parentId: IDS.parentId });
    });

    it('refuses empty, too-long or non-list pageIds and bad item IDs before sending', async () => {
      const fetchImpl = answering(() => Response.json({ moved: [], skipped: 0 }));
      const { pages } = clientWith(fetchImpl);

      for (const pageIds of [[], Array.from({ length: 101 }, () => IDS.pageId), 'not-a-list']) {
        const error = await errorOf(
          Reflect.apply(pages.bulkMove, pages, [
            { pageIds, parentId: null, workspaceId: IDS.workspaceId },
          ]),
        );
        expect(error.code).toBe('invalid_input');
      }
      for (const bad of ['', 'a/b', '..', 'x?y=1']) {
        const badItem = await errorOf(
          pages.bulkMove({
            pageIds: [IDS.pageId, bad],
            parentId: null,
            workspaceId: IDS.workspaceId,
          }),
        );
        expect(badItem.code).toBe('invalid_id');
        const badParent = await errorOf(
          pages.bulkMove({ pageIds: [IDS.pageId], parentId: bad, workspaceId: IDS.workspaceId }),
        );
        expect(badParent.code).toBe('invalid_id');
      }
      const badWorkspace = await errorOf(
        pages.bulkMove({ pageIds: [IDS.pageId], parentId: null, workspaceId: '' }),
      );
      expect(badWorkspace.code).toBe('invalid_id');

      const sparse = new Array<string>(2);
      sparse[0] = IDS.pageId;
      const sparseHole = await errorOf(
        pages.bulkMove({ pageIds: sparse, parentId: null, workspaceId: IDS.workspaceId }),
      );
      expect(sparseHole.code).toBe('invalid_id');
      const singleHole = await errorOf(
        pages.bulkMove({
          pageIds: new Array<string>(1),
          parentId: null,
          workspaceId: IDS.workspaceId,
        }),
      );
      expect(singleHole.code).toBe('invalid_id');
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('never retries on 500, 503 or network failure and keeps bulk-move API error codes readable', async () => {
      vi.useFakeTimers();
      try {
        const opts = { maxRetries: 5, timeoutMs: 10_000 };
        for (const status of [500, 503]) {
          const failing = answering(() => new Response('{}', { status }));
          const { pages } = clientWith(failing, { maxRetries: 5 });
          const promise = pages.bulkMove({
            pageIds: [IDS.pageId],
            parentId: IDS.parentId,
            workspaceId: IDS.workspaceId,
            ...opts,
          });
          const checked = errorOf(promise);
          await vi.advanceTimersByTimeAsync(30_000);
          expect(await checked).toMatchObject({ code: 'http_error', status });
          expect(failing).toHaveBeenCalledTimes(1);
        }

        const lost = vi.fn<typeof fetch>(async () => {
          throw new TypeError('connection reset');
        });
        const { pages } = clientWith(lost, { maxRetries: 5 });
        const networkPromise = pages.bulkMove({
          pageIds: [IDS.pageId],
          parentId: IDS.parentId,
          workspaceId: IDS.workspaceId,
          ...opts,
        });
        const networkChecked = errorOf(networkPromise);
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await networkChecked).code).toBe('network_error');
        expect(lost).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }

      const fetchImpl = answering(
        () =>
          new Response('{"error":{"code":"invalid_parent"}}', {
            status: 400,
            headers: { 'content-type': 'application/json' },
          }),
      );
      const { pages } = clientWith(fetchImpl, { maxRetries: 5 });
      const error = await errorOf(
        pages.bulkMove({
          pageIds: [IDS.pageId],
          parentId: IDS.parentId,
          workspaceId: IDS.workspaceId,
        }),
      );
      expect(error).toMatchObject({ code: 'http_error', status: 400 });
      expect(await errorBody(error)).toEqual({ error: { code: 'invalid_parent' } });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });

  describe('pages.emptyTrash', () => {
    it('sends POST without body to trash/empty and returns { deleted, skipped }', async () => {
      const fetchImpl = answering(() => Response.json({ deleted: 4, skipped: 2, extra: true }));
      const result = await clientWith(fetchImpl).pages.emptyTrash({
        workspaceId: IDS.workspaceId,
      });

      expect(result).toEqual({ deleted: 4, skipped: 2, extra: true });
      const [request] = requestsOf(fetchImpl);
      expect(request?.method).toBe('POST');
      expect(request?.url).toBe(`${BASE_URL}/v1/workspaces/${IDS.workspaceId}/trash/empty`);
      expect(request?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(await request?.text()).toBe('');
    });

    it('never retries on 500, 503 or network failure and keeps API error codes readable', async () => {
      vi.useFakeTimers();
      try {
        const opts = { maxRetries: 4, timeoutMs: 10_000 };
        const lost = vi.fn<typeof fetch>(async () => {
          throw new TypeError('network down');
        });
        const lostClient = clientWith(lost, { maxRetries: 4 });
        const netPromise = lostClient.pages.emptyTrash({
          workspaceId: IDS.workspaceId,
          ...opts,
        });
        const netChecked = errorOf(netPromise);
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await netChecked).code).toBe('network_error');
        expect(lost).toHaveBeenCalledTimes(1);

        for (const status of [500, 503]) {
          const failed = answering(
            () =>
              new Response('{"error":{"code":"trash_empty_failed"}}', {
                status,
                headers: { 'content-type': 'application/json' },
              }),
          );
          const httpClient = clientWith(failed, { maxRetries: 4 });
          const httpPromise = httpClient.pages.emptyTrash({
            workspaceId: IDS.workspaceId,
            ...opts,
          });
          const httpChecked = errorOf(httpPromise);
          await vi.advanceTimersByTimeAsync(30_000);
          const httpError = await httpChecked;
          expect(httpError).toMatchObject({ code: 'http_error', status });
          expect(await errorBody(httpError)).toEqual({
            error: { code: 'trash_empty_failed' },
          });
          expect(failed).toHaveBeenCalledTimes(1);
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('pages.setSearchText', () => {
    it('sends PUT with only { text } and resolves on 204', async () => {
      const fetchImpl = answering(() => new Response(null, { status: 204 }));
      const result = await clientWith(fetchImpl).pages.setSearchText(
        IDS.pageId,
        'Roadmap body text',
        { workspaceId: IDS.workspaceId },
      );

      expect(result).toBeUndefined();
      const [request] = requestsOf(fetchImpl);
      expect(request?.method).toBe('PUT');
      expect(request?.url).toBe(
        `${BASE_URL}/v1/workspaces/${IDS.workspaceId}/pages/${IDS.pageId}/search-text`,
      );
      expect(request?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(request?.headers.get('content-type')).toBe('application/json');
      expect(await request?.json()).toEqual({ text: 'Roadmap body text' });
    });

    it('never retries on 500, 503 or network failure and keeps API error causes readable', async () => {
      vi.useFakeTimers();
      try {
        const opts = { workspaceId: IDS.workspaceId, maxRetries: 4, timeoutMs: 10_000 };
        for (const status of [500, 503]) {
          const failing = answering(
            () =>
              new Response('{"error":{"code":"internal_error"}}', {
                status,
                headers: { 'content-type': 'application/json' },
              }),
          );
          const checked = errorOf(
            clientWith(failing, { maxRetries: 4 }).pages.setSearchText(IDS.pageId, 'text', opts),
          );
          await vi.advanceTimersByTimeAsync(30_000);
          const error = await checked;
          expect(error).toMatchObject({ code: 'http_error', status });
          expect(await errorBody(error)).toEqual({ error: { code: 'internal_error' } });
          expect(failing).toHaveBeenCalledTimes(1);
        }

        const lost = vi.fn<typeof fetch>(async () => {
          throw new TypeError('network down');
        });
        const checked = errorOf(
          clientWith(lost, { maxRetries: 4 }).pages.setSearchText(IDS.pageId, 'text', opts),
        );
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await checked).code).toBe('network_error');
        expect(lost).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects bad input and a wrong response shape before or without quoting', async () => {
      const fetchImpl = answering(() => Response.json({ ok: true }));
      const { pages } = clientWith(fetchImpl);
      const badText = await errorOf(
        Reflect.apply(pages.setSearchText, pages, [
          IDS.pageId,
          { text: 1 },
          { workspaceId: IDS.workspaceId },
        ]),
      );
      expect(badText.code).toBe('invalid_input');
      const badWorkspace = await errorOf(
        pages.setSearchText(IDS.pageId, 'text', { workspaceId: '../other' }),
      );
      expect(badWorkspace.code).toBe('invalid_id');
      const badPage = await errorOf(
        pages.setSearchText('a/b', 'text', { workspaceId: IDS.workspaceId }),
      );
      expect(badPage.code).toBe('invalid_id');
      expect(fetchImpl).not.toHaveBeenCalled();

      const wrongShape = await errorOf(
        clientWith(fetchImpl).pages.setSearchText(IDS.pageId, 'text', {
          workspaceId: IDS.workspaceId,
        }),
      );
      expect(wrongShape.code).toBe('invalid_response');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });
});
