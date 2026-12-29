import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { databaseChanges } from '../src/database-changes.js';
import {
  ApiClientError,
  ROW_COUNT_DELAY_MS,
  RowCountStatus,
  countSourceRows,
  createDatabaseClient,
  requestRowCount,
  rowCountText,
} from '../src/index.js';
import type { DatabaseViewDto, RowsSource } from '../src/index.js';
import type { Schedule } from '../src/schedule.js';

const dataSourcePath = '/v1/workspaces/ws%2F1/data-sources/ds%2F1';
const countPath = `${dataSourcePath}/rows/count`;
const viewCountPath = `${dataSourcePath}/views/v%2F1/rows/count`;
const range = [
  { prop: 'Score', op: 'gte', value: '2' },
  { prop: 'Name', op: 'is_not_empty' },
] as const;
const view: DatabaseViewDto = {
  id: 'v/1',
  dataSourceId: 'ds/1',
  name: 'Range',
  config: { filters: range, sorts: [] },
  position: 0,
};

function clientReturning(text: string, status = 200) {
  const sent: unknown[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const body: unknown = init?.body === undefined ? null : JSON.parse(String(init.body));
    sent.push([init?.method, String(input), body]);
    return Promise.resolve(new Response(text, { status }));
  };
  const client = createDatabaseClient({ workspaceId: 'ws/1', subject: 'alice', fetchImpl });
  return { client, sent };
}

describe('rowCountText', () => {
  it.each<[number, number | null, string]>([
    [200, 1234, 'Showing 200 of 1,234 rows'],
    [1200, 1234567, 'Showing 1,200 of 1,234,567 rows'],
    [1, 2, 'Showing 1 of 2 rows'],
    [0, 3, 'Showing 0 of 3 rows'],
    [0, 0, '0 rows'],
    [1, 1, '1 row'],
    [5, 5, '5 rows'],
    [1234, 1234, '1,234 rows'],
    [200, null, '200 rows'],
    [1, null, '1 row'],
    [5, 4, '5 rows'],
    [1, 0, '1 row'],
  ])('%i loaded of %s is "%s"', (loaded, total, text) => {
    expect(rowCountText(loaded, total)).toBe(text);
  });
});

describe('countRows and countViewRows', () => {
  it('send the filters or the view and return the count', async () => {
    const { client, sent } = clientReturning('{"count":1234}');
    expect(await client.countRows('ds/1', range)).toBe(1234);
    expect(await client.countViewRows('ds/1', 'v/1')).toBe(1234);
    expect(sent).toEqual([
      ['POST', countPath, { filters: range }],
      ['GET', viewCountPath, null],
    ]);
    expect(await clientReturning('{"count":0}').client.countRows('ds', [])).toBe(0);
  });

  it.each([
    'null',
    '[]',
    '{}',
    '{"count":null}',
    '{"count":"5"}',
    '{"count":-1}',
    '{"count":1.5}',
    '{"count":1e999}',
    'not json',
  ])('reject the answer %s as invalid_response', async (text) => {
    const { client } = clientReturning(text);
    for (const answer of [client.countRows('ds', []), client.countViewRows('ds', 'v')]) {
      const error: unknown = await answer.catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiClientError);
      expect(error).toMatchObject({ status: 200, code: 'invalid_response' });
    }
  });

  it('keep the API error, which is not reported as a lost change', async () => {
    const failures: unknown[] = [];
    const unsubscribe = databaseChanges.subscribe((failed) => failures.push(failed));
    try {
      const body = { error: { code: 'invalid_body', message: 'Bad filter' } };
      const { client } = clientReturning(JSON.stringify(body), 400);
      const expected = { status: 400, code: 'invalid_body', message: 'Bad filter' };
      await expect(client.countRows('ds', range)).rejects.toMatchObject(expected);
      await expect(client.countViewRows('ds', 'v')).rejects.toMatchObject(expected);
    } finally {
      unsubscribe();
    }
    expect(failures).toEqual([]);
  });
});

describe('countSourceRows', () => {
  const params = { filterProp: 'Score', op: 'gt', value: '2', sortProp: 'Name' };
  it.each<[string, RowsSource, unknown[]]>([
    ['no filter', {}, ['POST', countPath, { filters: [] }]],
    ['only a sort', { params: { sortProp: 'Name' } }, ['POST', countPath, { filters: [] }]],
    [
      'the controls',
      { params },
      ['POST', countPath, { filters: [{ prop: 'Score', op: 'gt', value: '2' }] }],
    ],
    [
      'an operator without a value',
      { params: { filterProp: 'Name', op: 'is_empty', value: '' } },
      ['POST', countPath, { filters: [{ prop: 'Name', op: 'is_empty' }] }],
    ],
    [
      'several filters',
      { params, query: { filters: range, sorts: [{ prop: 'Name', order: 'asc' }] } },
      ['POST', countPath, { filters: range }],
    ],
    ['a saved view', { params, view }, ['GET', viewCountPath, null]],
  ])('counts with %s', async (_label, source, request) => {
    const { client, sent } = clientReturning('{"count":7}');
    expect(await countSourceRows(client, 'ds/1', source)).toBe(7);
    expect(sent).toEqual([request]);
  });
});

function fakeClock() {
  let now = 0;
  let waiting: { at: number; run: () => void }[] = [];
  const schedule: Schedule = (run, delayMs) => {
    const timer = { at: now + delayMs, run };
    waiting.push(timer);
    return () => void (waiting = waiting.filter((other) => other !== timer));
  };
  const advance = (ms: number): void => {
    now += ms;
    const due = waiting.filter((timer) => timer.at <= now);
    waiting = waiting.filter((timer) => timer.at > now);
    for (const timer of due) timer.run();
  };
  return { schedule, advance };
}

describe('requestRowCount', () => {
  function counter() {
    const { schedule, advance } = fakeClock();
    const answers: PromiseWithResolvers<number>[] = [];
    const totals: number[] = [];
    const start = (): (() => void) =>
      requestRowCount(
        () => {
          const answer = Promise.withResolvers<number>();
          answers.push(answer);
          return answer.promise;
        },
        (total) => totals.push(total),
        schedule,
      );
    return { advance, answers, totals, start };
  }
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  it('sends one request for several changes within the delay', async () => {
    const { advance, answers, totals, start } = counter();
    for (let change = 0; change < 3; change += 1) {
      const cancel = start();
      advance(ROW_COUNT_DELAY_MS - 1);
      cancel();
    }
    start();
    advance(ROW_COUNT_DELAY_MS - 1);
    expect(answers).toHaveLength(0);
    advance(1);
    expect(answers).toHaveLength(1);
    answers[0]?.resolve(205);
    await settle();
    expect(totals).toEqual([205]);
  });

  it('drops the late answer of an earlier request, also when it comes last', async () => {
    const { advance, answers, totals, start } = counter();
    const cancel = start();
    advance(ROW_COUNT_DELAY_MS);
    cancel();
    start();
    advance(ROW_COUNT_DELAY_MS);
    answers[1]?.resolve(6);
    await settle();
    answers[0]?.resolve(205);
    await settle();
    expect(totals).toEqual([6]);
  });

  it('reports nothing after a failure', async () => {
    const { advance, answers, totals, start } = counter();
    start();
    advance(ROW_COUNT_DELAY_MS);
    answers[0]?.reject(new ApiClientError('Down', 503, 'unavailable'));
    await settle();
    expect(totals).toEqual([]);
  });
});

describe('RowCountStatus', () => {
  it('shows only the loaded number before the count is known', () => {
    const { client, sent } = clientReturning('{"count":205}');
    const props = { client, dataSourceId: 'ds/1', loaded: 200, source: {} };
    expect(renderToStaticMarkup(h(RowCountStatus, props))).toBe(
      '<div role="status" data-testid="db-rows-total">200 rows</div>',
    );
    expect(sent).toEqual([]);
  });
});
