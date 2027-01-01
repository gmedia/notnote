import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  createClient,
  NotNoteHttpError,
  type CsvExportResult,
  type CsvImportResult,
  type DuplicateDatabaseResult,
  type ExportCsvOptions,
  type ImportCsvOptions,
  type NotNoteClient,
  type RowsApi,
  type SdkOptions,
} from '../src/index';

const BASE_URL = 'https://notnote.example';
const TOKEN = 'stub:alice';

const IDS = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  dataSourceId: '55555555-5555-4555-8555-555555555555',
  databaseId: '66666666-6666-4666-8666-666666666666',
};

const DATABASE = {
  id: IDS.databaseId,
  dataSourceId: IDS.dataSourceId,
  title: 'Tasks',
  properties: [{ name: 'Name', type: 'title', position: 0 }],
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

function csvResponse(
  csv: string,
  options: {
    readonly truncated?: string;
    readonly disposition?: string;
  } = {},
): Response {
  const headers: Record<string, string> = { 'content-type': 'text/csv; charset=utf-8' };
  if (options.truncated !== undefined) headers['x-truncated'] = options.truncated;
  if (options.disposition !== undefined) headers['content-disposition'] = options.disposition;
  return new Response(csv, { status: 200, headers });
}

describe('CSV export, CSV import and database duplicate types', () => {
  it('exports the option and result types', () => {
    expectTypeOf<Parameters<RowsApi['exportCsv']>[1]>().toEqualTypeOf<
      ExportCsvOptions | undefined
    >();
    expectTypeOf<Parameters<RowsApi['importCsv']>[2]>().toEqualTypeOf<string | Uint8Array>();
    expectTypeOf<ImportCsvOptions['atomic']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<CsvExportResult['truncated']>().toEqualTypeOf<boolean>();
    expectTypeOf<CsvExportResult['fileName']>().toEqualTypeOf<string | null>();
    expectTypeOf<CsvImportResult['failures']>().toEqualTypeOf<
      readonly { readonly row: number; readonly reason: string }[]
    >();
    expectTypeOf<DuplicateDatabaseResult['copiedRows']>().toEqualTypeOf<number>();
  });
});

describe('rows.exportCsv', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends GET rows.csv with exact filter, sort, limit, offset and escape query keys', async () => {
    const csv = 'Name,Cost\r\nRencana ✓,"1,5"\r\n';
    const fetchImpl = answering(
      () =>
        csvResponse(csv, {
          truncated: 'true',
          disposition:
            'attachment; filename="fallback.csv"; filename*=UTF-8\'\'Rencana%20%E2%9C%93.csv',
        }),
      () => csvResponse('Name\r\n', { truncated: 'false' }),
      () => csvResponse('Name\r\n'),
    );
    const { rows } = clientWith(fetchImpl);

    const result = await rows.exportCsv(IDS.workspaceId, IDS.dataSourceId, {
      filter: { prop: 'Name', op: 'contains', value: 'a, b ✓' },
      sort: { prop: 'Due date', order: 'desc' },
      limit: 250,
      offset: 500,
      escape: false,
    });
    expect(result).toEqual({ csv, truncated: true, fileName: 'Rencana ✓.csv' });

    const withEscape = await rows.exportCsv(IDS.workspaceId, IDS.dataSourceId, {
      escape: true,
    });
    expect(withEscape).toEqual({ csv: 'Name\r\n', truncated: false, fileName: null });

    const defaults = await rows.exportCsv(IDS.workspaceId, IDS.dataSourceId);
    expect(defaults).toEqual({ csv: 'Name\r\n', truncated: false, fileName: null });

    const [filtered, escaped, plain] = requestsOf(fetchImpl);
    expect(filtered?.method).toBe('GET');
    expect(escaped?.method).toBe('GET');
    expect(plain?.method).toBe('GET');
    const filteredUrl = new URL(String(filtered?.url));
    expect(filteredUrl.pathname).toBe(
      `/v1/workspaces/${IDS.workspaceId}/data-sources/${IDS.dataSourceId}/rows.csv`,
    );
    expect(Object.fromEntries(filteredUrl.searchParams)).toEqual({
      filterProp: 'Name',
      op: 'contains',
      value: 'a, b ✓',
      sortProp: 'Due date',
      order: 'desc',
      limit: '250',
      offset: '500',
      escape: 'none',
    });
    expect(filteredUrl.search).toContain('value=a%2C+b+%E2%9C%93');
    expect(filteredUrl.search).toContain('sortProp=Due+date');
    expect(filteredUrl.search).toContain('escape=none');
    expect(new URL(String(escaped?.url)).search).toBe('');
    expect(new URL(String(plain?.url)).search).toBe('');
    expect(filtered?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('parses content-disposition filename* before filename and falls back to filename', async () => {
    const fetchImpl = answering(
      () =>
        csvResponse('a\r\n', {
          truncated: 'false',
          disposition: 'attachment; filename="Fallback.csv"; filename*=utf-8\'en\'Plan%20A.csv',
        }),
      () =>
        csvResponse('a\r\n', {
          disposition: 'attachment; filename="Plan \\"Q1\\".csv"',
        }),
      () => csvResponse('a\r\n', { disposition: 'attachment; filename=Plain.csv' }),
    );
    const { rows } = clientWith(fetchImpl);

    await expect(rows.exportCsv(IDS.workspaceId, IDS.dataSourceId)).resolves.toMatchObject({
      fileName: 'Plan A.csv',
    });
    await expect(rows.exportCsv(IDS.workspaceId, IDS.dataSourceId)).resolves.toMatchObject({
      fileName: 'Plan "Q1".csv',
    });
    await expect(rows.exportCsv(IDS.workspaceId, IDS.dataSourceId)).resolves.toMatchObject({
      fileName: 'Plain.csv',
    });
  });

  it('rejects invalid UTF-8, non-200 bytes and bad x-truncated values', async () => {
    const cases: readonly (() => Response)[] = [
      () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }),
      () => new Response(null, { status: 204 }),
      () => csvResponse('a\r\n', { truncated: 'yes' }),
    ];
    for (const answer of cases) {
      const fetchImpl = answering(answer);
      const error = await errorOf(
        clientWith(fetchImpl).rows.exportCsv(IDS.workspaceId, IDS.dataSourceId),
      );
      expect(error.code).toBe('invalid_response');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps API error envelopes readable on export failures', async () => {
    const fetchImpl = answering(
      () =>
        new Response('{"error":{"code":"data_source_not_found","message":"Not found"}}', {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const error = await errorOf(
      clientWith(fetchImpl).rows.exportCsv(IDS.workspaceId, IDS.dataSourceId),
    );
    expect(error).toMatchObject({ code: 'http_error', status: 404 });
    expect(await errorBody(error)).toEqual({
      error: { code: 'data_source_not_found', message: 'Not found' },
    });
  });

  it('retries GET export per read defaults on 500, 503 and network failure', async () => {
    vi.useFakeTimers();
    try {
      const retried = answering(
        () => new Response('{}', { status: 500 }),
        () => new Response('{}', { status: 503 }),
        () => csvResponse('Name\r\nA\r\n', { truncated: 'false' }),
      );
      const promise = clientWith(retried, { maxRetries: 2 }).rows.exportCsv(
        IDS.workspaceId,
        IDS.dataSourceId,
        { timeoutMs: 10_000 },
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(promise).resolves.toMatchObject({ csv: 'Name\r\nA\r\n' });
      expect(retried).toHaveBeenCalledTimes(3);

      let attempts = 0;
      const flaky = vi.fn<typeof fetch>(async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new TypeError('network down');
        }
        return csvResponse('Name\r\n', { truncated: 'false' });
      });
      const networkPromise = clientWith(flaky, { maxRetries: 1 }).rows.exportCsv(
        IDS.workspaceId,
        IDS.dataSourceId,
        { timeoutMs: 10_000 },
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(networkPromise).resolves.toMatchObject({ csv: 'Name\r\n' });
      expect(flaky).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects bad IDs and bad options before sending', async () => {
    const fetchImpl = answering(() => csvResponse('a\r\n'));
    const { rows } = clientWith(fetchImpl);

    for (const bad of ['', 'a/b', '..']) {
      const badWorkspace = await errorOf(rows.exportCsv(bad, IDS.dataSourceId));
      expect(badWorkspace.code).toBe('invalid_id');
      const badSource = await errorOf(rows.exportCsv(IDS.workspaceId, bad));
      expect(badSource.code).toBe('invalid_id');
    }
    const badOptions: readonly unknown[] = [
      { limit: 0 },
      { limit: 50_001 },
      { limit: 1.5 },
      { offset: -1 },
      { offset: 1_000_001 },
      { escape: 'yes' },
      { filter: { prop: 'Name', op: 'bad', value: 'x' } },
      { sort: { prop: 'Name', order: 'up' } },
      null,
    ];
    for (const options of badOptions) {
      const error = await errorOf(
        Reflect.apply(rows.exportCsv, rows, [IDS.workspaceId, IDS.dataSourceId, options]),
      );
      expect(['invalid_input', 'invalid_query']).toContain(error.code);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('rows.importCsv', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const RESULT = {
    created: 2,
    failed: 1,
    skippedColumns: ['Extra'],
    failures: [{ row: 2, reason: 'Invalid number in column "Cost"' }],
    warnings: ['No CSV column mapped to the title property; titles filled as Row 1, Row 2, ...'],
  };

  it('sends POST rows.csv with text/csv utf-8 body, query keys and returns the typed result', async () => {
    const answer = { ...RESULT, extra: 'kept' };
    const fetchImpl = answering(() => Response.json(answer, { status: 201 }));
    const { rows } = clientWith(fetchImpl);
    const csv = 'Name,Cost\r\nPlan,20\r\nBudi,"1,5" ✓\r\n';

    const result = await rows.importCsv(IDS.workspaceId, IDS.dataSourceId, csv, {
      atomic: true,
      titleColumn: 'Nama ✓ Kolom',
    });
    expect(result).toEqual(answer);

    const [request] = requestsOf(fetchImpl);
    expect(request?.method).toBe('POST');
    const url = new URL(String(request?.url));
    expect(url.pathname).toBe(
      `/v1/workspaces/${IDS.workspaceId}/data-sources/${IDS.dataSourceId}/rows.csv`,
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      atomic: 'true',
      titleColumn: 'Nama ✓ Kolom',
    });
    expect(url.search).toContain('titleColumn=Nama+%E2%9C%93+Kolom');
    expect(request?.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(await request?.text()).toBe(csv);
  });

  it('accepts Uint8Array bytes, status 200, atomic false and an empty titleColumn', async () => {
    const fetchImpl = answering(
      () => Response.json(RESULT, { status: 200 }),
      () => Response.json(RESULT, { status: 200 }),
    );
    const { rows } = clientWith(fetchImpl);
    const bytes = new TextEncoder().encode('Name\nRencana ✓\n');

    const result = await rows.importCsv(IDS.workspaceId, IDS.dataSourceId, bytes);
    expect(result).toEqual(RESULT);
    await rows.importCsv(IDS.workspaceId, IDS.dataSourceId, 'Name\n', {
      atomic: false,
      titleColumn: '',
    });

    const [first, second] = requestsOf(fetchImpl);
    expect(new URL(String(first?.url)).search).toBe('');
    expect(new Uint8Array(await first!.arrayBuffer())).toEqual(bytes);
    expect(first?.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    const secondUrl = new URL(String(second?.url));
    expect(Object.fromEntries(secondUrl.searchParams)).toEqual({
      atomic: 'false',
      titleColumn: '',
    });
    expect(await second?.text()).toBe('Name\n');
  });

  it('accepts extra response fields and rejects wrong result shapes', async () => {
    const fetchImpl = answering(() =>
      Response.json({ ...RESULT, notice: 'extra' }, { status: 201 }),
    );
    const accepted = await clientWith(fetchImpl).rows.importCsv(
      IDS.workspaceId,
      IDS.dataSourceId,
      'Name\n',
    );
    expect(accepted).toMatchObject(RESULT);

    const badResults: readonly unknown[] = [
      {},
      { ...RESULT, created: -1 },
      { ...RESULT, created: '2' },
      { ...RESULT, failed: 1.5 },
      { ...RESULT, skippedColumns: 'Extra' },
      { ...RESULT, skippedColumns: [1] },
      { ...RESULT, failures: [{ row: 2 }] },
      { ...RESULT, failures: [{ row: 0, reason: 'bad' }] },
      { ...RESULT, failures: [{ row: 1, reason: 3 }] },
      { ...RESULT, warnings: ['ok', 2] },
    ];
    for (const bad of badResults) {
      const failing = answering(() => Response.json(bad, { status: 201 }));
      const error = await errorOf(
        clientWith(failing).rows.importCsv(IDS.workspaceId, IDS.dataSourceId, 'Name\n'),
      );
      expect(error.code).toBe('invalid_response');
    }
  });

  it('never retries on 500, 503 or network failure and keeps API error codes readable', async () => {
    vi.useFakeTimers();
    try {
      for (const status of [500, 503]) {
        const failing = answering(
          () =>
            new Response('{"error":{"code":"invalid_csv_rows"}}', {
              status,
              headers: { 'content-type': 'application/json' },
            }),
        );
        const promise = clientWith(failing, { maxRetries: 3 }).rows.importCsv(
          IDS.workspaceId,
          IDS.dataSourceId,
          'Name\n',
          { timeoutMs: 10_000 },
        );
        const checked = errorOf(promise);
        await vi.advanceTimersByTimeAsync(30_000);
        const error = await checked;
        expect(error).toMatchObject({ code: 'http_error', status });
        expect(await errorBody(error)).toEqual({ error: { code: 'invalid_csv_rows' } });
        expect(failing).toHaveBeenCalledTimes(1);
      }

      const lost = vi.fn<typeof fetch>(async () => {
        throw new TypeError('network down');
      });
      const networkPromise = clientWith(lost, { maxRetries: 3 }).rows.importCsv(
        IDS.workspaceId,
        IDS.dataSourceId,
        'Name\n',
        { timeoutMs: 10_000 },
      );
      const networkChecked = errorOf(networkPromise);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await networkChecked).code).toBe('network_error');
      expect(lost).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects bad csv, options and IDs before sending', async () => {
    const fetchImpl = answering(() => Response.json(RESULT, { status: 201 }));
    const { rows } = clientWith(fetchImpl);

    for (const bad of ['', 'a/b']) {
      const badWorkspace = await errorOf(rows.importCsv(bad, IDS.dataSourceId, 'Name\n'));
      expect(badWorkspace.code).toBe('invalid_id');
      const badSource = await errorOf(rows.importCsv(IDS.workspaceId, bad, 'Name\n'));
      expect(badSource.code).toBe('invalid_id');
    }
    const badCsv: readonly unknown[] = [123, {}, null, new Blob(['Name\n'])];
    for (const csv of badCsv) {
      const error = await errorOf(
        Reflect.apply(rows.importCsv, rows, [IDS.workspaceId, IDS.dataSourceId, csv]),
      );
      expect(error.code).toBe('invalid_input');
    }
    for (const options of [{ atomic: 'yes' }, { titleColumn: 5 }, null]) {
      const error = await errorOf(
        Reflect.apply(rows.importCsv, rows, [IDS.workspaceId, IDS.dataSourceId, 'Name\n', options]),
      );
      expect(error.code).toBe('invalid_input');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('databases.duplicate', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends POST databases/:id/duplicate with {} or includeRows and returns the result', async () => {
    const answer = { ...DATABASE, copiedRows: 4, skipped: 1, extra: 'kept' };
    const fetchImpl = answering(
      () => Response.json(answer, { status: 201 }),
      () => Response.json(answer, { status: 201 }),
      () => Response.json(answer, { status: 201 }),
    );
    const { databases } = clientWith(fetchImpl);

    const omitted = await databases.duplicate(IDS.workspaceId, IDS.databaseId);
    expect(omitted).toEqual(answer);
    await databases.duplicate(IDS.workspaceId, IDS.databaseId, { includeRows: true });
    await databases.duplicate(IDS.workspaceId, IDS.databaseId, { includeRows: false });

    const requests = requestsOf(fetchImpl);
    const bodies: unknown[] = [];
    for (const request of requests) {
      expect(request.method).toBe('POST');
      expect(request.url).toBe(
        `${BASE_URL}/v1/workspaces/${IDS.workspaceId}/databases/${IDS.databaseId}/duplicate`,
      );
      expect(request.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(request.headers.get('content-type')).toBe('application/json');
      bodies.push(await request.json());
    }
    expect(bodies).toEqual([{}, { includeRows: true }, { includeRows: false }]);
  });

  it('rejects wrong duplicate result shapes', async () => {
    const badResults: readonly unknown[] = [
      {},
      { ...DATABASE, copiedRows: 4 },
      { ...DATABASE, copiedRows: -1, skipped: 0 },
      { ...DATABASE, copiedRows: 1.5, skipped: 0 },
      { ...DATABASE, copiedRows: '4', skipped: 0 },
      { ...DATABASE, copiedRows: 0, skipped: -1 },
      { ...DATABASE, copiedRows: 0, skipped: 0, properties: 'none' },
      { ...DATABASE, copiedRows: 0, skipped: 0, title: 5 },
    ];
    for (const bad of badResults) {
      const fetchImpl = answering(() => Response.json(bad, { status: 201 }));
      const error = await errorOf(
        clientWith(fetchImpl).databases.duplicate(IDS.workspaceId, IDS.databaseId),
      );
      expect(error.code).toBe('invalid_response');
    }
  });

  it('never retries on 500, 503 or network failure and keeps API error codes readable', async () => {
    vi.useFakeTimers();
    try {
      for (const status of [500, 503]) {
        const failing = answering(
          () =>
            new Response('{"error":{"code":"duplicate_limit_exceeded"}}', {
              status,
              headers: { 'content-type': 'application/json' },
            }),
        );
        const promise = clientWith(failing, { maxRetries: 3 }).databases.duplicate(
          IDS.workspaceId,
          IDS.databaseId,
          { timeoutMs: 10_000 },
        );
        const checked = errorOf(promise);
        await vi.advanceTimersByTimeAsync(30_000);
        const error = await checked;
        expect(error).toMatchObject({ code: 'http_error', status });
        expect(await errorBody(error)).toEqual({
          error: { code: 'duplicate_limit_exceeded' },
        });
        expect(failing).toHaveBeenCalledTimes(1);
      }

      const lost = vi.fn<typeof fetch>(async () => {
        throw new TypeError('network down');
      });
      const networkPromise = clientWith(lost, { maxRetries: 3 }).databases.duplicate(
        IDS.workspaceId,
        IDS.databaseId,
        { timeoutMs: 10_000 },
      );
      const networkChecked = errorOf(networkPromise);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await networkChecked).code).toBe('network_error');
      expect(lost).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects bad IDs, non-boolean includeRows and non-object options before sending', async () => {
    const fetchImpl = answering(() => Response.json({ ...DATABASE, copiedRows: 0, skipped: 0 }));
    const { databases } = clientWith(fetchImpl);

    for (const bad of ['', 'a/b', '..']) {
      const badWorkspace = await errorOf(databases.duplicate(bad, IDS.databaseId));
      expect(badWorkspace.code).toBe('invalid_id');
      const badDatabase = await errorOf(databases.duplicate(IDS.workspaceId, bad));
      expect(badDatabase.code).toBe('invalid_id');
    }
    const badOptions: readonly unknown[] = [{ includeRows: 'no' }, { includeRows: null }, null];
    for (const options of badOptions) {
      const error = await errorOf(
        Reflect.apply(databases.duplicate, databases, [IDS.workspaceId, IDS.databaseId, options]),
      );
      expect(error.code).toBe('invalid_input');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
