import { createElement as h, isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import {
  createGrantClient,
  grantsVisibleForScope,
  parsePageGrantItems,
} from '../src/grant-client.js';
import type { PageGrantItem } from '../src/grant-client.js';
import { PageSharingPanel } from '../src/components/page-sharing-panel.js';

type Req = { url: string; method: string | undefined; headers: Headers; body: string | undefined };
type Step = { readonly status: number; readonly body: unknown; readonly rawText?: string };

function makeFakeFetch(steps: ReadonlyArray<Step | Response>) {
  const queue: Array<Step | Response> = [...steps];
  const requests: Req[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    requests.push({
      url: String(input),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    const next = queue.shift();
    if (next === undefined) return Promise.reject(new Error('Unexpected extra fetch call'));
    if (next instanceof Response) return Promise.resolve(next);
    if (next.status === 204) {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    const bodyText = next.rawText !== undefined ? next.rawText : JSON.stringify(next.body);
    return Promise.resolve(new Response(bodyText, { status: next.status }));
  };
  return { requests, fetchImpl };
}

function makeClient(fetchImpl: typeof fetch, workspaceId = 'ws-1', baseUrl?: string) {
  return createGrantClient({
    ...(baseUrl === undefined ? {} : { baseUrl }),
    subject: 'alice',
    workspaceId,
    fetchImpl,
  });
}

function requireRequest(requests: readonly Req[], index: number): Req {
  const req = requests[index];
  if (req === undefined) throw new Error(`Expected request at index ${index}`);
  return req;
}

const RESOLVED_WITHOUT_ERROR: unique symbol = Symbol('Expected promise to reject');

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => Promise.reject(RESOLVED_WITHOUT_ERROR),
    (error: unknown) => error,
  );
}

describe('grant-client listPageGrants', () => {
  const wsId = '11111111-1111-4111-8111-111111111111';
  const pageId = '22222222-2222-4222-8222-222222222222';
  const userId = '33333333-3333-4333-8333-333333333333';

  it('sends GET to the grants collection with bearer and accept headers and parses exact fields', async () => {
    const fake = makeFakeFetch([
      { status: 200, body: { grants: [{ pageId, userId, level: 'read' }] } },
    ]);
    const client = createGrantClient({
      baseUrl: 'http://api.local/',
      subject: 'alice',
      workspaceId: wsId,
      fetchImpl: fake.fetchImpl,
    });
    const result: readonly PageGrantItem[] = await client.listPageGrants(pageId);
    expect(result).toEqual([{ pageId, userId, level: 'read' }]);
    expect(Object.keys(result[0] ?? {})).toEqual(['pageId', 'userId', 'level']);
    expect(fake.requests).toHaveLength(1);
    const req = requireRequest(fake.requests, 0);
    expect(req.url.endsWith(`/v1/workspaces/${wsId}/pages/${pageId}/grants`)).toBe(true);
    expect(req.url).toBe(`http://api.local/v1/workspaces/${wsId}/pages/${pageId}/grants`);
    expect(req.method).toBe('GET');
    expect(req.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(req.headers.get('accept')).toBe('application/json');
    expect(req.body).toBeUndefined();
  });

  it('encodes workspace and page path segments with encodeURIComponent', async () => {
    const fake = makeFakeFetch([{ status: 200, body: { grants: [] } }]);
    const client = makeClient(fake.fetchImpl, 'ws/1 a');
    const result = await client.listPageGrants('p?2');
    expect(result).toEqual([]);
    expect(requireRequest(fake.requests, 0).url).toBe(
      '/v1/workspaces/ws%2F1%20a/pages/p%3F2/grants',
    );
  });

  it('returns an empty array when server reports no explicit grants', async () => {
    const fake = makeFakeFetch([{ status: 200, body: { grants: [] } }]);
    await expect(makeClient(fake.fetchImpl).listPageGrants(pageId)).resolves.toEqual([]);
  });

  it('throws ApiClientError with status and code on 403 forbidden envelope', async () => {
    const fake = makeFakeFetch([
      { status: 403, body: { error: { code: 'forbidden', message: 'Forbidden' } } },
    ]);
    const err = await captureError(makeClient(fake.fetchImpl).listPageGrants(pageId));
    expect(err).toBeInstanceOf(ApiClientError);
    if (!(err instanceof ApiClientError)) return;
    expect(err.status).toBe(403);
    expect(err.code).toBe('forbidden');
    expect(err.message).toBe('Forbidden');
  });

  it('throws ApiClientError on 403 string body and network rejection', async () => {
    const fake = makeFakeFetch([{ status: 403, body: { error: 'forbidden' } }]);
    const err = await captureError(makeClient(fake.fetchImpl).listPageGrants(pageId));
    expect(err).toBeInstanceOf(ApiClientError);
    if (!(err instanceof ApiClientError)) return;
    expect(err.status).toBe(403);

    const net: typeof fetch = () => Promise.reject(new TypeError('socket closed'));
    const netErr = await captureError(makeClient(net).listPageGrants(pageId));
    expect(netErr).toBeInstanceOf(ApiClientError);
    if (!(netErr instanceof ApiClientError)) return;
    expect(netErr.status).toBe(0);
    expect(netErr.code).toBe('network_error');
  });

  it('throws Error on malformed payload shapes instead of returning fallback arrays', async () => {
    const badPayloads: unknown[] = [
      { grants: 'nope' },
      { grants: null },
      {},
      null,
      [],
      { grants: [null] },
      { grants: [{ pageId: 42, userId, level: 'read' }] },
      { grants: [{ pageId, userId: undefined, level: 'read' }] },
      { grants: [{ pageId, userId, level: 'admin' }] },
    ];
    for (const body of badPayloads) {
      const fake = makeFakeFetch([{ status: 200, body }]);
      const err = await captureError(makeClient(fake.fetchImpl).listPageGrants(pageId));
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ApiClientError);
    }
    const badJson = makeFakeFetch([{ status: 200, body: null, rawText: '{broken' }]);
    await expect(makeClient(badJson.fetchImpl).listPageGrants(pageId)).rejects.toBeInstanceOf(
      SyntaxError,
    );
  });
});

describe('grant-client deletePageGrant', () => {
  const wsId = 'ws-2';
  const pageId = 'pg-2';
  const targetUserId = '44444444-4444-4444-8444-444444444444';
  it('sends DELETE with bearer header and resolves undefined on empty 204 response', async () => {
    const fake = makeFakeFetch([new Response(null, { status: 204 }), { status: 204, body: null }]);
    const client = createGrantClient({
      baseUrl: 'http://api.local',
      subject: 'manager-subj',
      workspaceId: wsId,
      fetchImpl: fake.fetchImpl,
    });
    const out = await client.deletePageGrant(pageId, targetUserId);
    expect(out).toBeUndefined();
    expect(fake.requests).toHaveLength(1);
    const req = requireRequest(fake.requests, 0);
    expect(req.url.endsWith(`/grants/${targetUserId}`)).toBe(true);
    expect(req.url).toBe(
      `http://api.local/v1/workspaces/${wsId}/pages/${pageId}/grants/${targetUserId}`,
    );
    expect(req.method).toBe('DELETE');
    expect(req.headers.get('authorization')).toBe('Bearer stub:manager-subj');
    expect(req.headers.get('accept')).toBe('application/json');
    expect(req.body).toBeUndefined();

    await client.deletePageGrant(pageId, targetUserId);
    expect(requireRequest(fake.requests, 1).method).toBe('DELETE');
  });

  it('resolves undefined through standard makeFakeFetch 204 path and encodes ids', async () => {
    const fake = makeFakeFetch([new Response(null, { status: 204 })]);
    await makeClient(fake.fetchImpl, 'ws/9').deletePageGrant('p 1', 'u/1');
    expect(requireRequest(fake.requests, 0).url).toBe(
      '/v1/workspaces/ws%2F9/pages/p%201/grants/u%2F1',
    );
  });

  it('throws ApiClientError on non-2xx 403 and preserves non-JSON error fallback', async () => {
    const fake = makeFakeFetch([
      { status: 403, body: { error: { code: 'forbidden', message: 'Forbidden' } } },
    ]);
    const err = await captureError(
      makeClient(fake.fetchImpl).deletePageGrant(pageId, targetUserId),
    );
    expect(err).toBeInstanceOf(ApiClientError);
    if (!(err instanceof ApiClientError)) return;
    expect(err.status).toBe(403);
    expect(err.code).toBe('forbidden');
    expect(err.message).toBe('Forbidden');
    expect(requireRequest(fake.requests, 0).method).toBe('DELETE');

    const rawFake = makeFakeFetch([new Response('nope', { status: 403 })]);
    const rawErr = await captureError(
      makeClient(rawFake.fetchImpl).deletePageGrant(pageId, targetUserId),
    );
    expect(rawErr).toBeInstanceOf(ApiClientError);
    if (!(rawErr instanceof ApiClientError)) return;
    expect(rawErr.status).toBe(403);
    expect(rawErr.message).toBe('Request failed with status 403');
  });
});

describe('pure grant validation and scope visibility helpers', () => {
  const sample: PageGrantItem = { pageId: 'p1', userId: 'u1', level: 'edit' };

  it('parsePageGrantItems accepts all five valid levels and rejects invalid level admin', () => {
    for (const level of ['none', 'read', 'comment', 'edit', 'manage'] as const) {
      expect(parsePageGrantItems({ grants: [{ pageId: 'p1', userId: 'u1', level }] })).toEqual([
        { pageId: 'p1', userId: 'u1', level },
      ]);
    }
    expect(() =>
      parsePageGrantItems({ grants: [{ pageId: 'p1', userId: 'u1', level: 'admin' }] }),
    ).toThrow(Error);
    expect(() => parsePageGrantItems({ grants: 'bad' })).toThrow(Error);
  });

  it('grantsVisibleForScope returns items only when stored key equals current scope', () => {
    const state = { key: 'ws:p:alice', items: [sample] };
    expect(grantsVisibleForScope(state, 'ws:p:alice')).toEqual([sample]);
    expect(grantsVisibleForScope(state, 'ws:p:bob')).toEqual([]);
    expect(grantsVisibleForScope(state, 'ws2:p:alice')).toEqual([]);
    expect(grantsVisibleForScope(null, 'ws:p:alice')).toEqual([]);
  });
});

describe('PageSharingPanel Current grants initial markup', () => {
  it('renders loading status, empty ul, existing form intact, and calls createClient zero times on SSR', () => {
    let factoryCalls = 0;
    const createClient = (opts: { workspaceId: string; subject: string }) => {
      factoryCalls += 1;
      return createGrantClient(opts);
    };
    const html = renderToStaticMarkup(
      h(PageSharingPanel, { workspaceId: 'ws-1', pageId: 'p-1', subject: 'alice', createClient }),
    );
    expect(factoryCalls).toBe(0);
    expect(html).toContain('aria-label="Set page grant"');
    expect(html).toContain('aria-label="Grant user ID"');
    expect(html).toContain('aria-label="Grant level"');
    expect(html).toContain('data-testid="grant-status"');
    expect(html).toContain(
      '<div data-testid="page-grants-status" role="status" data-state="loading">',
    );
    expect(html).toContain('<ul aria-label="Page grants" data-testid="page-grants-list">');
    expect(html).not.toContain('data-testid="page-grant-row"');
    expect(html).not.toContain('data-testid="page-grants-empty"');
    expect(html).not.toContain('data-testid="grant-list-error"');
  });
});

function isRecordProps(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function propsOfElement(node: unknown): Record<string, unknown> {
  if (!isValidElement(node) || !isRecordProps(node.props)) {
    throw new Error('Expected React element with object props');
  }
  return node.props;
}

describe('PageSharingPanel per-user revoke state', () => {
  it('runs concurrent revokes on different rows, blocks same-row duplicates, and hides rows on a forbidden revoke', async () => {
    const pageId = 'p-1';
    const grantB: PageGrantItem = { pageId, userId: 'user-b', level: 'read' };
    const grantC: PageGrantItem = { pageId, userId: 'user-c', level: 'edit' };
    let serverItems: readonly PageGrantItem[] = [grantB, grantC];
    const pendingDeletes: Array<{ userId: string; finish: (ok: boolean) => void }> = [];

    const fetchImpl: typeof fetch = (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'DELETE') {
        const userId = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
        return new Promise<Response>((resolve) => {
          pendingDeletes.push({
            userId,
            finish: (ok: boolean) => {
              if (ok) {
                serverItems = serverItems.filter((g) => g.userId !== userId);
                resolve(new Response(null, { status: 204 }));
              } else {
                resolve(
                  new Response(
                    JSON.stringify({ error: { code: 'forbidden', message: 'Forbidden' } }),
                    { status: 403 },
                  ),
                );
              }
            },
          });
        });
      }
      if (method === 'GET') {
        return Promise.resolve(
          new Response(JSON.stringify({ grants: serverItems }), { status: 200 }),
        );
      }
      return Promise.reject(new Error('Unexpected fetch method ' + method));
    };

    const st: unknown[] = [];
    const effectDeps = new Map<number, readonly unknown[]>();
    const effectCleanups = new Map<number, () => void>();
    let cursor = 0;
    let pendingEffects: Array<() => void> = [];

    vi.resetModules();
    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>();
      return {
        ...actual,
        useState: (initial: unknown) => {
          const i = cursor++;
          if (st.length <= i) st.push(initial);
          const setState = (next: unknown): void => {
            st[i] = typeof next === 'function' ? Reflect.apply(next, undefined, [st[i]]) : next;
          };
          return [st[i], setState];
        },
        useRef: (initial: unknown) => {
          const i = cursor++;
          if (st.length <= i) st.push({ current: initial });
          return st[i];
        },
        useEffect: (create: () => void | (() => void), deps: readonly unknown[] = []) => {
          const i = cursor++;
          const prevDeps = effectDeps.get(i);
          const changed =
            prevDeps === undefined ||
            prevDeps.length !== deps.length ||
            prevDeps.some((d, idx) => !Object.is(d, deps[idx]));
          if (!changed) return;
          pendingEffects.push(() => {
            const prevCleanup = effectCleanups.get(i);
            if (prevCleanup !== undefined) prevCleanup();
            const cleanup = create();
            if (typeof cleanup === 'function') effectCleanups.set(i, cleanup);
            else effectCleanups.delete(i);
            effectDeps.set(i, deps);
          });
        },
      };
    });

    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    try {
      const Panel = (await import('../src/components/page-sharing-panel.js')).PageSharingPanel;
      // The panel recognizes a 403 by the error class, so both must come from the same modules.
      const client = await import('../src/grant-client.js');
      const createClient = (opts: { workspaceId: string; subject: string }) =>
        client.createGrantClient({
          workspaceId: opts.workspaceId,
          subject: opts.subject,
          fetchImpl,
        });

      const renderListView = () => {
        cursor = 0;
        pendingEffects = [];
        const rootProps = propsOfElement(
          Panel({ workspaceId: 'ws-1', pageId, subject: 'alice', createClient }),
        );
        const rootKids = rootProps['children'];
        if (!Array.isArray(rootKids)) throw new Error('Expected panel children');
        const listElement = rootKids[2];
        if (!isValidElement(listElement) || typeof listElement.type !== 'function') {
          throw new Error('Expected CurrentGrantsList element');
        }
        const innerStart = cursor;
        Reflect.apply(listElement.type, undefined, [listElement.props]);
        const toRun = pendingEffects;
        pendingEffects = [];
        for (const run of toRun) run();
        cursor = innerStart;
        const sectionProps = propsOfElement(
          Reflect.apply(listElement.type, undefined, [listElement.props]),
        );
        const sectionKids = sectionProps['children'];
        if (!Array.isArray(sectionKids)) throw new Error('Expected section children');
        const statusProps = propsOfElement(sectionKids[1]);
        const alertNode = sectionKids[2];
        const ulProps = propsOfElement(sectionKids[3]);
        const liNodes = ulProps['children'];
        if (!Array.isArray(liNodes)) throw new Error('Expected list children');
        const rows = liNodes.map((liNode) => {
          const liKids = propsOfElement(liNode)['children'];
          if (!Array.isArray(liKids)) throw new Error('Expected row children');
          const btnProps = propsOfElement(liKids[2]);
          const onClick = btnProps['onClick'];
          if (typeof onClick !== 'function') throw new Error('Expected button onClick');
          const userId = String(propsOfElement(liNode)['data-user-id']);
          return {
            userId,
            disabled: btnProps['disabled'] === true,
            click: () => {
              Reflect.apply(onClick, undefined, []);
            },
          };
        });
        const alertMessage = isValidElement(alertNode)
          ? String(propsOfElement(alertNode)['children'])
          : null;
        return { state: statusProps['data-state'], alertMessage, rows };
      };

      type RowView = { userId: string; disabled: boolean; click: () => void };
      const rowForId = (rows: readonly RowView[], id: string): RowView => {
        const found = rows.find((r) => r.userId === id);
        if (found === undefined) throw new Error('Missing row for ' + id);
        return found;
      };
      const finishDelete = (userId: string, ok: boolean): void => {
        const idx = pendingDeletes.findIndex((d) => d.userId === userId);
        const entry = idx === -1 ? undefined : pendingDeletes[idx];
        if (entry === undefined) throw new Error('No pending DELETE for ' + userId);
        pendingDeletes.splice(idx, 1);
        entry.finish(ok);
      };

      expect(renderListView().state).toBe('loading');
      await settle();
      let v = renderListView();
      expect(v.state).toBe('ready');
      expect(v.rows.map((r) => r.userId)).toEqual(['user-b', 'user-c']);
      expect(v.rows.map((r) => r.disabled)).toEqual([false, false]);

      rowForId(v.rows, 'user-b').click();
      v = renderListView();
      expect(rowForId(v.rows, 'user-b').disabled).toBe(true);
      expect(rowForId(v.rows, 'user-c').disabled).toBe(false);
      expect(pendingDeletes.map((d) => d.userId)).toEqual(['user-b']);

      rowForId(v.rows, 'user-b').click();
      expect(pendingDeletes).toHaveLength(1);

      rowForId(v.rows, 'user-c').click();
      v = renderListView();
      expect(rowForId(v.rows, 'user-b').disabled).toBe(true);
      expect(rowForId(v.rows, 'user-c').disabled).toBe(true);
      expect(pendingDeletes.map((d) => d.userId)).toEqual(['user-b', 'user-c']);

      finishDelete('user-c', false);
      await settle();
      v = renderListView();
      expect(v.alertMessage).toBe('Forbidden');
      expect(v.rows).toHaveLength(0);

      finishDelete('user-b', true);
      await settle();
      v = renderListView();
      expect(v.rows.map((r) => r.userId)).toEqual(['user-c']);
      expect(rowForId(v.rows, 'user-c').disabled).toBe(false);

      rowForId(v.rows, 'user-c').click();
      finishDelete('user-c', true);
      await settle();
      v = renderListView();
      expect(v.state).toBe('ready');
      expect(v.rows).toHaveLength(0);
      expect(pendingDeletes).toHaveLength(0);
    } finally {
      for (const cleanup of Array.from(effectCleanups.values()).reverse()) cleanup();
      effectCleanups.clear();
      vi.doUnmock('react');
      vi.resetModules();
    }
  });
});
