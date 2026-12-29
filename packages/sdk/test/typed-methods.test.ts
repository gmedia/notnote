import { readFileSync } from 'node:fs';
import { NotNoteError } from '@notnote/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createClient,
  NotNoteHttpError,
  type NotNoteClient,
  type SdkOptions,
  type SdkReadOptions,
} from '../src/index';

const BASE_URL = 'https://notnote.example';
const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const PAGE_ID = '22222222-2222-4222-8222-222222222222';
const PARENT_ID = '33333333-3333-4333-8333-333333333333';
const MARKER = 'private-response-content';

const WORKSPACE = {
  id: WORKSPACE_ID,
  name: 'Team',
  slug: 'team',
  createdAt: '2026-01-02T03:04:05.000Z',
};
const PAGE = { id: PAGE_ID, title: 'Plan', parentId: PARENT_ID, kind: 'page' };
const ROOT_ROW = { id: PARENT_ID, title: '', parentId: null, kind: 'database_row' };

const WRONG_WORKSPACES: readonly unknown[] = [
  null,
  MARKER,
  [WORKSPACE],
  { ...WORKSPACE, id: 1 },
  { ...WORKSPACE, name: null },
  { ...WORKSPACE, slug: [MARKER] },
  { ...WORKSPACE, createdAt: 1_700_000_000 },
  { id: WORKSPACE_ID, name: MARKER, slug: MARKER },
];
const WRONG_PAGES: readonly unknown[] = [
  null,
  MARKER,
  [PAGE],
  { ...PAGE, id: null },
  { ...PAGE, title: 1 },
  { ...PAGE, parentId: 1 },
  { ...PAGE, kind: MARKER },
  { id: PAGE_ID, title: MARKER, kind: 'page' },
];

interface Ids {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly parentId: string;
}

interface MethodCase {
  readonly name: string;
  readonly verb: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly body?: unknown;
  readonly status: number;
  readonly answer?: unknown;
  readonly wrong: readonly unknown[];
  readonly ids: readonly (keyof Ids)[];
  readonly call: (client: NotNoteClient, ids: Ids, options?: SdkReadOptions) => Promise<unknown>;
}

const IDS: Ids = { workspaceId: WORKSPACE_ID, pageId: PAGE_ID, parentId: PARENT_ID };

const METHODS: readonly MethodCase[] = [
  {
    name: 'workspaces.list',
    verb: 'GET',
    path: '/v1/workspaces',
    status: 200,
    answer: [WORKSPACE],
    wrong: [null, { workspaces: [WORKSPACE] }, ...WRONG_WORKSPACES.map((item) => [item])],
    ids: [],
    call: (client, _ids, options) => client.workspaces.list(options),
  },
  {
    name: 'workspaces.create',
    verb: 'POST',
    path: '/v1/workspaces',
    body: { name: 'Team', slug: 'team' },
    status: 201,
    answer: WORKSPACE,
    wrong: WRONG_WORKSPACES,
    ids: [],
    call: (client, _ids, options) =>
      client.workspaces.create({ name: 'Team', slug: 'team' }, options),
  },
  {
    name: 'workspaces.get',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}`,
    status: 200,
    answer: WORKSPACE,
    wrong: WRONG_WORKSPACES,
    ids: ['workspaceId'],
    call: (client, ids, options) => client.workspaces.get(ids.workspaceId, options),
  },
  {
    name: 'workspaces.rename',
    verb: 'PATCH',
    path: `/v1/workspaces/${WORKSPACE_ID}`,
    body: { name: 'Team' },
    status: 200,
    answer: WORKSPACE,
    wrong: WRONG_WORKSPACES,
    ids: ['workspaceId'],
    call: (client, ids, options) => client.workspaces.rename(ids.workspaceId, 'Team', options),
  },
  {
    name: 'pages.list',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/pages`,
    status: 200,
    answer: [ROOT_ROW, PAGE],
    wrong: [null, { pages: [PAGE] }, ...WRONG_PAGES.map((item) => [PAGE, item])],
    ids: ['workspaceId'],
    call: (client, ids, options) => client.pages.list(ids.workspaceId, options),
  },
  {
    name: 'pages.create',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/pages`,
    body: { title: 'Plan', parentId: PARENT_ID },
    status: 201,
    answer: PAGE,
    wrong: WRONG_PAGES,
    ids: ['workspaceId', 'parentId'],
    call: (client, ids, options) =>
      client.pages.create(ids.workspaceId, { title: 'Plan', parentId: ids.parentId }, options),
  },
  {
    name: 'pages.rename',
    verb: 'PATCH',
    path: `/v1/pages/${PAGE_ID}`,
    body: { title: 'Plan' },
    status: 200,
    answer: PAGE,
    wrong: WRONG_PAGES,
    ids: ['pageId'],
    call: (client, ids, options) => client.pages.rename(ids.pageId, 'Plan', options),
  },
  {
    name: 'pages.move',
    verb: 'PATCH',
    path: `/v1/pages/${PAGE_ID}`,
    body: { parentId: PARENT_ID },
    status: 200,
    answer: PAGE,
    wrong: WRONG_PAGES,
    ids: ['pageId', 'parentId'],
    call: (client, ids, options) => client.pages.move(ids.pageId, ids.parentId, options),
  },
  {
    name: 'pages.delete',
    verb: 'DELETE',
    path: `/v1/pages/${PAGE_ID}`,
    status: 204,
    wrong: [null, { deleted: MARKER }],
    ids: ['pageId'],
    call: (client, ids, options) => client.pages.delete(ids.pageId, options),
  },
  {
    name: 'pages.breadcrumbs',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/pages/${PAGE_ID}/breadcrumbs`,
    status: 200,
    answer: { ancestors: [ROOT_ROW] },
    wrong: [null, [PAGE], {}, ...WRONG_PAGES.map((item) => ({ ancestors: [item] }))],
    ids: ['workspaceId', 'pageId'],
    call: (client, ids, options) => client.pages.breadcrumbs(ids.workspaceId, ids.pageId, options),
  },
  {
    name: 'search',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/search?q=a%26b%2F..+%23`,
    status: 200,
    answer: { pages: [PAGE] },
    wrong: [null, [PAGE], {}, ...WRONG_PAGES.map((item) => ({ pages: [item] }))],
    ids: ['workspaceId'],
    call: (client, ids, options) => client.search(ids.workspaceId, 'a&b/.. #', options),
  },
];

const READS = METHODS.filter(({ verb }) => verb === 'GET');
const WRITES = METHODS.filter(({ verb }) => verb !== 'GET');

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

function success({ answer, status }: MethodCase): () => Response {
  return () => new Response(answer === undefined ? null : JSON.stringify(answer), { status });
}

function clientWith(fetchImpl: typeof fetch, options: Partial<SdkOptions> = {}): NotNoteClient {
  return createClient({ baseUrl: BASE_URL, fetchImpl, ...options });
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

describe.each(METHODS)('$name', (method) => {
  it('sends the method, path and body of the API and returns the answer', async () => {
    const fetchImpl = answering(success(method));

    await expect(method.call(clientWith(fetchImpl), IDS)).resolves.toEqual(method.answer);

    const [request, ...others] = requestsOf(fetchImpl);
    expect(others).toEqual([]);
    expect(request?.method).toBe(method.verb);
    expect(request?.url).toBe(`${BASE_URL}${method.path}`);
    const text = await request?.text();
    expect(text === '' ? undefined : JSON.parse(text ?? '')).toEqual(method.body);
    expect(request?.headers.get('content-type')).toBe(
      method.body === undefined ? null : 'application/json',
    );
  });

  it('refuses a wrong shape without quoting the response', async () => {
    for (const wrong of method.wrong) {
      const fetchImpl = answering(() => new Response(JSON.stringify(wrong)));
      const error = await errorOf(method.call(clientWith(fetchImpl), IDS));

      expect(error.code).toBe('invalid_response');
      expect(error.message).toContain(method.name);
      expect(error.message).not.toContain(MARKER);
      expect('cause' in error).toBe(false);
    }
  });

  it('refuses a body that is not JSON without quoting it', async () => {
    const fetchImpl = answering(() => new Response(MARKER));
    const error = await errorOf(method.call(clientWith(fetchImpl), IDS));

    expect(error.code).toBe('invalid_response');
    expect(error.message).toContain(method.name);
    expect(error.message).not.toContain(MARKER);
    expect('cause' in error).toBe(false);
  });

  it('passes on an HTTP error', async () => {
    const fetchImpl = answering(() => new Response('{"error":{"code":"x"}}', { status: 404 }));
    const error = await errorOf(method.call(clientWith(fetchImpl), IDS));

    expect(error).toBeInstanceOf(NotNoteHttpError);
    expect(error).toMatchObject({ code: 'http_error', status: 404 });
  });

  it('passes on the signal and the time limit', async () => {
    const reason = new NotNoteError('invalid_response', 'the caller stopped');
    const fetchImpl = answering(success(method));
    const client = clientWith(fetchImpl);

    const aborted = method.call(client, IDS, { signal: AbortSignal.abort(reason) });
    await expect(errorOf(aborted)).resolves.toBe(reason);
    const error = await errorOf(method.call(client, IDS, { timeoutMs: 0 }));
    expect(error.code).toBe('invalid_timeout');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('IDs of typed methods', () => {
  const cases = METHODS.flatMap((method) =>
    method.ids.map((field) => ({ name: method.name, field, method })),
  );

  it.each(cases)('$name refuses a $field that could change the path', async ({ method, field }) => {
    const fetchImpl = answering(success(method));
    const client = clientWith(fetchImpl);

    for (const id of ['', '..', '.', 'a/b', '/', '../x', 'a?b', 'a#b', '%2e%2e', 'a\\b', 'a\n']) {
      const error = await errorOf(method.call(client, { ...IDS, [field]: id }));
      expect(error.code).toBe('invalid_id');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('repeated typed methods', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const unavailable = () => new Response(null, { status: 503 });

  it.each(READS)('$name repeats with the maxRetries of the call', async (method) => {
    const fetchImpl = answering(unavailable, success(method));
    const result = method.call(clientWith(fetchImpl), IDS, { maxRetries: 1 });
    await vi.advanceTimersByTimeAsync(500);

    await expect(result).resolves.toEqual(method.answer);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(WRITES)('$name is sent once, whatever maxRetries says', async (method) => {
    const lost = vi.fn<typeof fetch>(async () => {
      throw new TypeError('connection lost');
    });
    for (const fetchImpl of [answering(unavailable, success(method)), lost]) {
      const client = clientWith(fetchImpl, { maxRetries: 3 });
      const error = errorOf(method.call(client, IDS, { maxRetries: 3 }));
      await vi.advanceTimersByTimeAsync(30_000);

      expect(['http_error', 'network_error']).toContain((await error).code);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });
});

describe('details of typed methods', () => {
  it('allows unknown extra fields', async () => {
    const page = { ...PAGE, icon: 'star' };
    const client = clientWith(answering(() => Response.json({ pages: [page], total: 1 })));

    await expect(client.search(WORKSPACE_ID, 'plan')).resolves.toEqual({ pages: [page], total: 1 });
  });

  it('sends null to move a page to the root', async () => {
    const fetchImpl = answering(() => Response.json({ ...PAGE, parentId: null }));
    await clientWith(fetchImpl).pages.move(PAGE_ID, null);

    await expect(requestsOf(fetchImpl)[0]?.json()).resolves.toEqual({ parentId: null });
  });

  it('leaves parentId out of a new page unless it is given', async () => {
    const fetchImpl = answering(() => Response.json({ ...PAGE, parentId: null }));
    const { pages } = clientWith(fetchImpl);
    await pages.create(WORKSPACE_ID, { title: '' });
    await pages.create(WORKSPACE_ID, { title: '', parentId: null });

    const bodies = await Promise.all(requestsOf(fetchImpl).map((request) => request.json()));
    expect(bodies).toEqual([{ title: '' }, { title: '', parentId: null }]);
  });
});

describe('routes of typed methods', () => {
  // Rows of the endpoint table that have no typed method, only `request()`.
  const WITHOUT_METHOD = [
    'GET /v1/workspaces/:workspaceId/members',
    'POST /v1/workspaces/:workspaceId/members',
    'GET /v1/workspaces/:workspaceId/pages/:pageId/grants',
    'PUT /v1/workspaces/:workspaceId/pages/:pageId/grants/:userId',
    'DELETE /v1/workspaces/:workspaceId/pages/:pageId/grants/:userId',
    'POST /v1/workspaces/:workspaceId/pages/:pageId/updates',
    'GET /v1/workspaces/:workspaceId/pages/:pageId/updates',
  ];

  function documentedRoutes(): string[] {
    const readme = readFileSync(new URL('../../../apps/api/README.md', import.meta.url), 'utf8');
    const section = readme.split('\n## Endpoints\n')[1]?.split('\n## ')[0] ?? '';
    return section
      .split('\n')
      .map((line) => line.split('|').map((cell) => cell.trim()))
      .filter((cells) => cells[2]?.startsWith('`/v1/'))
      .map((cells) => `${cells[1]} ${cells[2]?.split('`')[1]?.split('?')[0]}`);
  }

  /** What `matchRoute` in the API accepts, read from its source, with `:id` for each parameter. */
  function servedRoutes(): string[] {
    const server = readFileSync(
      new URL('../../../apps/api/src/server.ts', import.meta.url),
      'utf8',
    );
    const source = server.split('\nfunction matchRoute(')[1]?.split('\n}\n')[0] ?? '';
    return source
      .split('/^')
      .slice(1)
      .flatMap((part) => {
        const path = part.split('$/')[0]?.replaceAll('\\/', '/').replaceAll('([^/]+)', ':id');
        const methods = part.split('methods: [')[1]?.split(']')[0]?.split(',') ?? [];
        return methods.map((method) => `${method.replaceAll("'", '').trim()} ${path}`);
      });
  }

  function withoutNames(route: string): string {
    const parts = route.split('/');
    return parts.map((part) => (part.startsWith(':') ? ':id' : part)).join('/');
  }

  async function sentRoutes(): Promise<string[]> {
    const sent = new Set<string>();
    for (const method of METHODS) {
      const fetchImpl = answering(success(method));
      await method.call(clientWith(fetchImpl), IDS);
      for (const request of requestsOf(fetchImpl)) {
        const path = new URL(request.url).pathname
          .replace(WORKSPACE_ID, ':workspaceId')
          .replace(PAGE_ID, ':pageId');
        sent.add(`${request.method} ${path}`);
      }
    }
    return [...sent];
  }

  it('match the endpoint table of the API exactly, and its code where the table has gaps', async () => {
    const documented = documentedRoutes();
    const served = servedRoutes();
    const sent = await sentRoutes();

    const unknown = sent.filter((route) => !served.includes(withoutNames(route)));
    expect(unknown).toEqual([]);

    const sentInTable = sent.filter((route) => documented.includes(route));
    expect([...sentInTable, ...WITHOUT_METHOD].sort()).toEqual(documented.sort());
  });

  it('are covered for every method of the client', () => {
    const { workspaces, pages } = clientWith(answering());
    const names = [
      ...Object.keys(workspaces).map((key) => `workspaces.${key}`),
      ...Object.keys(pages).map((key) => `pages.${key}`),
      'search',
    ];

    expect(METHODS.map(({ name }) => name).sort()).toEqual(names.sort());
  });
});
