import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient, NotNoteHttpError, type NotNoteClient, type SdkOptions } from '../src/index';

const BASE_URL = 'https://notnote.example';
const TOKEN = 'stub:alice';

const IDS = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  dataSourceId: '55555555-5555-4555-8555-555555555555',
  rowId: '66666666-6666-4666-8666-666666666666',
  secondRowId: '77777777-7777-4777-8777-777777777777',
  pageId: '22222222-2222-4222-8222-222222222222',
  secondPageId: '33333333-3333-4333-8333-333333333333',
};

const ROW = { id: IDS.rowId, pageId: IDS.pageId, values: { Name: 'Plan' } };

const RESULT = {
  created: [
    { rowId: IDS.rowId, pageId: IDS.pageId },
    { rowId: IDS.secondRowId, pageId: IDS.secondPageId },
  ],
  skipped: 1,
  failures: [{ rowId: IDS.rowId, reason: 'Could not copy page content' }],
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

describe('rows.duplicate selected rows', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends POST rows/duplicate with exact URL, method and rowIds body and returns the result', async () => {
    const answer = { ...RESULT, extra: 'kept' };
    const fetchImpl = answering(
      () => Response.json(answer, { status: 201 }),
      () => Response.json(answer, { status: 201 }),
      () => Response.json(ROW, { status: 201 }),
    );
    const controller = new AbortController();
    const { rows } = clientWith(fetchImpl);

    const result = await rows.duplicate(IDS.dataSourceId, {
      workspaceId: IDS.workspaceId,
      rowIds: [IDS.rowId, IDS.secondRowId],
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    expect(result).toEqual(answer);

    const viaWorkspace = await rows.duplicate(IDS.workspaceId, IDS.dataSourceId, {
      rowIds: [IDS.secondRowId],
    });
    expect(viaWorkspace).toEqual(answer);

    const single = await rows.duplicate(IDS.workspaceId, IDS.dataSourceId, IDS.rowId);
    expect(single).toEqual(ROW);

    const requests = requestsOf(fetchImpl);
    const bulkUrl = `${BASE_URL}/v1/workspaces/${IDS.workspaceId}/data-sources/${IDS.dataSourceId}/rows/duplicate`;
    expect(requests[0]?.method).toBe('POST');
    expect(requests[0]?.url).toBe(bulkUrl);
    expect(requests[0]?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(requests[0]?.headers.get('content-type')).toBe('application/json');
    const firstBody: unknown = await requests[0]?.json();
    expect(firstBody).toEqual({ rowIds: [IDS.rowId, IDS.secondRowId] });
    expect(Object.keys(Object(firstBody))).toEqual(['rowIds']);

    expect(requests[1]?.method).toBe('POST');
    expect(requests[1]?.url).toBe(bulkUrl);
    const secondBody: unknown = await requests[1]?.json();
    expect(secondBody).toEqual({ rowIds: [IDS.secondRowId] });

    expect(requests[2]?.method).toBe('POST');
    expect(requests[2]?.url).toBe(
      `${BASE_URL}/v1/workspaces/${IDS.workspaceId}/data-sources/${IDS.dataSourceId}/rows/${IDS.rowId}/duplicate`,
    );
  });

  it('accepts 100 IDs and forwards larger lists to the server without capping', async () => {
    const hundred = Array.from({ length: 100 }, (_, index) => `row-${index}`);
    const hundredOne = Array.from({ length: 101 }, (_, index) => `row-${index}`);
    const fetchImpl = answering(
      () => Response.json({ created: [], skipped: 0, failures: [] }, { status: 201 }),
      () =>
        Response.json(
          { error: { code: 'invalid_body', message: 'Cannot duplicate more than 100 rows' } },
          { status: 400 },
        ),
    );
    const { rows } = clientWith(fetchImpl);

    await expect(
      rows.duplicate(IDS.dataSourceId, {
        workspaceId: IDS.workspaceId,
        rowIds: hundred,
      }),
    ).resolves.toEqual({ created: [], skipped: 0, failures: [] });
    const firstBody: unknown = await requestsOf(fetchImpl)[0]?.json();
    expect(firstBody).toEqual({ rowIds: hundred });

    const error = await errorOf(
      rows.duplicate(IDS.dataSourceId, {
        workspaceId: IDS.workspaceId,
        rowIds: hundredOne,
      }),
    );
    expect(error).toMatchObject({ code: 'http_error', status: 400 });
    expect(await errorBody(error)).toEqual({
      error: { code: 'invalid_body', message: 'Cannot duplicate more than 100 rows' },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('rejects wrong result shapes and accepts unknown extra fields', async () => {
    const acceptedResult = {
      ...RESULT,
      created: RESULT.created.map((item) => ({
        ...item,
        sourcePageId: IDS.pageId,
        extra: true,
      })),
      notice: 'extra',
    };
    const accepted = answering(() => Response.json(acceptedResult, { status: 201 }));
    await expect(
      clientWith(accepted).rows.duplicate(IDS.dataSourceId, {
        workspaceId: IDS.workspaceId,
        rowIds: [IDS.rowId],
      }),
    ).resolves.toEqual(acceptedResult);

    const badResults: readonly unknown[] = [
      null,
      'not-an-object',
      [],
      {},
      { created: [], skipped: 0 },
      { created: [], failures: [] },
      { skipped: 0, failures: [] },
      { ...RESULT, skipped: -1 },
      { ...RESULT, skipped: 1.5 },
      { ...RESULT, skipped: '1' },
      { ...RESULT, created: {} },
      { ...RESULT, created: [null] },
      { ...RESULT, created: [{ rowId: IDS.rowId }] },
      { ...RESULT, created: [{ rowId: 1, pageId: IDS.pageId }] },
      { ...RESULT, created: [{ rowId: IDS.rowId, pageId: null }] },
      { ...RESULT, failures: 'none' },
      { ...RESULT, failures: [null] },
      { ...RESULT, failures: [{ rowId: IDS.rowId }] },
      { ...RESULT, failures: [{ rowId: 1, reason: 'x' }] },
      { ...RESULT, failures: [{ rowId: IDS.rowId, reason: 1 }] },
    ];
    for (const bad of badResults) {
      const fetchImpl = answering(() => Response.json(bad, { status: 201 }));
      const error = await errorOf(
        clientWith(fetchImpl).rows.duplicate(IDS.dataSourceId, {
          workspaceId: IDS.workspaceId,
          rowIds: [IDS.rowId],
        }),
      );
      expect(error.code).toBe('invalid_response');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('never retries on 500, 503 or network failure and keeps API error codes readable', async () => {
    vi.useFakeTimers();
    try {
      for (const status of [500, 503]) {
        const failing = answering(
          () =>
            new Response('{"error":{"code":"invalid_body"}}', {
              status,
              headers: { 'content-type': 'application/json' },
            }),
        );
        const promise = clientWith(failing, { maxRetries: 3 }).rows.duplicate(IDS.dataSourceId, {
          workspaceId: IDS.workspaceId,
          rowIds: [IDS.rowId],
          timeoutMs: 10_000,
        });
        const checked = errorOf(promise);
        await vi.advanceTimersByTimeAsync(30_000);
        const error = await checked;
        expect(error).toMatchObject({ code: 'http_error', status });
        expect(await errorBody(error)).toEqual({ error: { code: 'invalid_body' } });
        expect(failing).toHaveBeenCalledTimes(1);
      }

      const lost = vi.fn<typeof fetch>(async () => {
        throw new TypeError('network down');
      });
      const networkPromise = clientWith(lost, { maxRetries: 3 }).rows.duplicate(IDS.dataSourceId, {
        workspaceId: IDS.workspaceId,
        rowIds: [IDS.rowId],
        timeoutMs: 10_000,
      });
      const networkChecked = errorOf(networkPromise);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await networkChecked).code).toBe('network_error');
      expect(lost).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    const missing = answering(
      () =>
        new Response('{"error":{"code":"data_source_not_found","message":"Not found"}}', {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const error = await errorOf(
      clientWith(missing).rows.duplicate(IDS.dataSourceId, {
        workspaceId: IDS.workspaceId,
        rowIds: [IDS.rowId],
      }),
    );
    expect(error).toMatchObject({ code: 'http_error', status: 404 });
    expect(await errorBody(error)).toEqual({
      error: { code: 'data_source_not_found', message: 'Not found' },
    });
    expect(missing).toHaveBeenCalledTimes(1);
  });

  it('rejects bad IDs, non-array rowIds and bad options before sending', async () => {
    const fetchImpl = answering(() => Response.json(RESULT, { status: 201 }));
    const { rows } = clientWith(fetchImpl);

    for (const bad of ['', 'a/b', '..', 'x?y=1']) {
      const badWorkspace = await errorOf(
        rows.duplicate(IDS.dataSourceId, { workspaceId: bad, rowIds: [IDS.rowId] }),
      );
      expect(badWorkspace.code).toBe('invalid_id');
      const badSource = await errorOf(
        rows.duplicate(bad, { workspaceId: IDS.workspaceId, rowIds: [IDS.rowId] }),
      );
      expect(badSource.code).toBe('invalid_id');
      const badWorkspaceFirst = await errorOf(
        rows.duplicate(bad, IDS.dataSourceId, { rowIds: [IDS.rowId] }),
      );
      expect(badWorkspaceFirst.code).toBe('invalid_id');
      const badItem = await errorOf(
        rows.duplicate(IDS.dataSourceId, {
          workspaceId: IDS.workspaceId,
          rowIds: [IDS.rowId, bad],
        }),
      );
      expect(badItem.code).toBe('invalid_id');
    }

    const sparse = new Array<string>(2);
    sparse[0] = IDS.rowId;
    const sparseError = await errorOf(
      rows.duplicate(IDS.dataSourceId, {
        workspaceId: IDS.workspaceId,
        rowIds: sparse,
      }),
    );
    expect(sparseError.code).toBe('invalid_id');

    const missingWorkspace = await errorOf(
      Reflect.apply(rows.duplicate, rows, [IDS.dataSourceId, { rowIds: [IDS.rowId] }]),
    );
    expect(missingWorkspace.code).toBe('invalid_id');

    const badRowIds: readonly unknown[] = ['not-a-list', null, 123, {}, undefined];
    for (const rowIds of badRowIds) {
      const error = await errorOf(
        Reflect.apply(rows.duplicate, rows, [
          IDS.dataSourceId,
          { workspaceId: IDS.workspaceId, rowIds },
        ]),
      );
      expect(error.code).toBe('invalid_input');
    }

    for (const options of [null, undefined, 5, true]) {
      const error = await errorOf(Reflect.apply(rows.duplicate, rows, [IDS.dataSourceId, options]));
      expect(error.code).toBe('invalid_input');
    }

    const badSingle = await errorOf(rows.duplicate(IDS.workspaceId, IDS.dataSourceId, 'bad/id'));
    expect(badSingle.code).toBe('invalid_id');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
