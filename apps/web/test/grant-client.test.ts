import { createElement as h, isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  ApiClientError,
  App,
  GRANT_LEVELS,
  PageSharingPanel,
  createGrantClient,
  createShellStore,
  isGrantLevel,
} from '../src/index.js';
import type { GrantLevel, PageDto, WorkspaceDto, WorkspacePageApi } from '../src/index.js';
import { runGrantSave } from '../src/components/page-sharing-panel.js';

type Req = { url: string; method: string | undefined; headers: Headers; body: string | undefined };
type GrantDto = { pageId: string; userId: string; level: GrantLevel };

function isRecordProps(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function makeFakeFetch(...queue: Array<readonly [number, unknown]>) {
  const requests: Req[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(input),
      method: init?.method,
      headers,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    const next = queue.shift();
    if (next === undefined) return Promise.reject(new Error('Unexpected extra fetch call'));
    return Promise.resolve(new Response(JSON.stringify(next[1]), { status: next[0] }));
  };
  return { requests, fetchImpl };
}

const makeClient = (fetchImpl?: typeof fetch, workspaceId = 'ws') =>
  createGrantClient({
    workspaceId,
    subject: 'alice',
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  });

async function expectApiError(p: Promise<unknown>, st: number, code: string | null, msg?: string) {
  const err: unknown = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiClientError);
  if (!(err instanceof ApiClientError)) return;
  expect(err.status).toBe(st);
  expect(err.code).toBe(code);
  if (msg !== undefined) expect(err.message).toBe(msg);
}

describe('grant-client levels and requests', () => {
  it('exports the 5 grant levels and validates isGrantLevel in Node', () => {
    expect(typeof window).toBe('undefined');
    const levels: readonly GrantLevel[] = GRANT_LEVELS;
    expect(levels).toEqual(['none', 'read', 'comment', 'edit', 'manage']);
    for (const level of levels) expect(isGrantLevel(level)).toBe(true);
    const bad: unknown[] = ['admin', '', null, undefined, 'READ', 'owner', 0, {}];
    for (const b of bad) expect(isGrantLevel(b)).toBe(false);
  });

  it('sends PUT with encoded path, auth and json headers, and exact body', async () => {
    const fake = makeFakeFetch([200, { pageId: 'pg', userId: 'u1', level: 'none' }]);
    const result = await makeClient(fake.fetchImpl).setPageGrant('pg', 'u1', 'none');
    expect(result).toEqual({ pageId: 'pg', userId: 'u1', level: 'none' });
    expect(fake.requests).toHaveLength(1);
    const req = fake.requests[0];
    expect(req?.url).toBe('/v1/workspaces/ws/pages/pg/grants/u1');
    expect(req?.method).toBe('PUT');
    expect(req?.body).toBe('{"level":"none"}');
    expect(req?.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(req?.headers.get('content-type')).toBe('application/json');
    expect(req?.headers.get('accept')).toBe('application/json');

    const f2 = makeFakeFetch([200, { pageId: 'pg', userId: 'u1', level: 'none' }]);
    const baseUrl = 'https://api.example.test/';
    const baseOpts = { workspaceId: 'ws', subject: 'alice', baseUrl, fetchImpl: f2.fetchImpl };
    await createGrantClient(baseOpts).setPageGrant('pg', 'u1', 'none');
    expect(f2.requests[0]?.url).toBe(
      'https://api.example.test/v1/workspaces/ws/pages/pg/grants/u1',
    );

    const trimCases: ReadonlyArray<readonly [string, string]> = [
      ['https://api.example.test///', 'https://api.example.test'],
      ['///', ''],
      [`${'/'.repeat(50_000)}api///`, `${'/'.repeat(50_000)}api`],
    ];
    for (const [inputBase, expectedBase] of trimCases) {
      const f = makeFakeFetch([200, { pageId: 'pg', userId: 'u1', level: 'none' }]);
      const o = { workspaceId: 'ws', subject: 'alice', baseUrl: inputBase, fetchImpl: f.fetchImpl };
      await createGrantClient(o).setPageGrant('pg', 'u1', 'none');
      expect(f.requests[0]?.url).toBe(`${expectedBase}/v1/workspaces/ws/pages/pg/grants/u1`);
    }
  });

  it('encodeURIComponent-encodes special characters in all path segments', async () => {
    const fake = makeFakeFetch([200, { pageId: 'p?2', userId: 'u#3&', level: 'read' }]);
    const c = makeClient(fake.fetchImpl, 'ws/1 a');
    await c.setPageGrant('p?2', 'u#3&', 'read');
    expect(fake.requests[0]?.url).toBe('/v1/workspaces/ws%2F1%20a/pages/p%3F2/grants/u%233%26');
  });

  it('stringifies non-string ids and falls back to requested level on unknown response level', async () => {
    const fake = makeFakeFetch([200, { pageId: 123, userId: 'u1', level: 'unexpected' }]);
    const result = await makeClient(fake.fetchImpl).setPageGrant('pg', 'u1', 'read');
    expect(result).toEqual({ pageId: '123', userId: 'u1', level: 'read' });
    expect(fake.requests).toHaveLength(1);
  });

  it.each(['admin', '', 'read ', 'OWNER'])(
    'rejects invalid level %j before fetch',
    async (level) => {
      const fake = makeFakeFetch([200, { pageId: 'pg', userId: 'u1', level: 'read' }]);
      const req = makeClient(fake.fetchImpl).setPageGrant('pg', 'u1', level);
      await expect(req).rejects.toThrow('Invalid grant level');
      expect(fake.requests).toHaveLength(0);
    },
  );

  type ErrRow = readonly [string, number, unknown, number, string | null, string];
  const forbBody = { error: { code: 'forbidden', message: 'Forbidden' } };
  const forbiddenMsg = 'Target user must be a member of this workspace';
  const badBody = { error: { code: 'invalid_body', message: forbiddenMsg } };
  const notFound = 'Page not found';
  const nfBody = { error: { code: 'page_not_found', message: notFound } };
  const errorRows: ReadonlyArray<ErrRow> = [
    [
      '403 string error',
      403,
      { error: 'forbidden' },
      403,
      'forbidden',
      'Request failed with status 403',
    ],
    ['403 envelope', 403, forbBody, 403, 'forbidden', 'Forbidden'],
    ['400 invalid_body', 400, badBody, 400, 'invalid_body', forbiddenMsg],
    ['404 missing', 404, nfBody, 404, 'page_not_found', notFound],
  ];
  it.each(errorRows)('%s', async (_label, status, body, st, code, msg) => {
    const fake = makeFakeFetch([status, body]);
    const req = makeClient(fake.fetchImpl).setPageGrant('pg', 'u1', 'none');
    await expectApiError(req, st, code, msg);
    expect(fake.requests).toHaveLength(1);
  });

  it('handles non-JSON status body, network rejection, and non-record 200 response', async () => {
    const gw: typeof fetch = () => Promise.resolve(new Response('bad gateway', { status: 502 }));
    const gwReq = makeClient(gw).setPageGrant('pg', 'u1', 'none');
    await expectApiError(gwReq, 502, null, 'Request failed with status 502');
    const net: typeof fetch = () => Promise.reject(new TypeError('network down'));
    const netReq = makeClient(net).setPageGrant('pg', 'u1', 'none');
    await expectApiError(netReq, 0, 'network_error', 'Could not reach the API');
    const fake = makeFakeFetch([200, null]);
    const err: unknown = await makeClient(fake.fetchImpl)
      .setPageGrant('pg', 'u1', 'read')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ApiClientError);
    expect(fake.requests).toHaveLength(1);
  });

  it('validates stub subject at factory before any request is built', () => {
    for (const subject of ['', 'a b', 'stub:alice', 'bad\u0000']) {
      const fake = makeFakeFetch();
      expect(() =>
        createGrantClient({ workspaceId: 'ws', subject, fetchImpl: fake.fetchImpl }),
      ).toThrow('Invalid stub subject');
      expect(fake.requests).toHaveLength(0);
    }
    const fake = makeFakeFetch();
    const okClient = createGrantClient({
      workspaceId: 'ws',
      subject: '11111111-1111-4111-8111-111111111111',
      fetchImpl: fake.fetchImpl,
    });
    expect(okClient).toBeDefined();
    expect(fake.requests).toHaveLength(0);
  });
});

describe('PageSharingPanel markup and App placement', () => {
  it('renders SSR-safe form, 5 ordered options, default read, and one idle status div', () => {
    const m = renderToStaticMarkup(
      h(PageSharingPanel, { workspaceId: 'ws-1', pageId: 'p-1', subject: 'alice' }),
    );
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');
    expect(m).toContain('aria-label="Set page grant"');
    expect(m).toContain(
      '<input aria-label="Grant user ID" id="grant-user-id" type="text" value=""/>',
    );
    expect(m).toContain('aria-label="Grant level"');
    expect(m).toContain('id="grant-level"');
    expect(m).toContain('<button type="submit">Save grant</button>');
    expect(m).toContain('<div role="status" data-testid="grant-status" data-state="idle"></div>');
    const values = Array.from(m.matchAll(/<option value="([^"]+)"/g), (x) => x[1] ?? '');
    expect(values).toEqual(['none', 'read', 'comment', 'edit', 'manage']);
    expect(values).toEqual([...GRANT_LEVELS]);
    expect(m).toContain('<option value="read" selected="">');
    expect(m.match(/selected=""/g) ?? []).toHaveLength(1);
    expect(m.split('data-testid="grant-status"').length - 1).toBe(1);
    expect(m.match(/role="status" data-testid="grant-status"/g) ?? []).toHaveLength(1);
  });

  it('App renders Page sharing in main between Page content and Databases only when workspace and page selected', async () => {
    const ts = '2026-01-01T00:00:00.000Z';
    const wsDto: WorkspaceDto = { id: 'ws-1', name: 'WS', slug: 'ws', createdAt: ts };
    const pageDto: PageDto = { id: 'p1', title: 'Open', parentId: null, kind: 'page' };
    const fakeApi: WorkspacePageApi = {
      listWorkspaces: async () => [wsDto],
      createWorkspace: async ({ name, slug }) => ({ id: 'ws-new', name, slug, createdAt: ts }),
      listPages: async () => [pageDto],
      createPage: async (_ws, input) => ({
        id: 'p-new',
        title: input.title,
        parentId: input.parentId,
        kind: 'page',
      }),
      renamePage: async (id, title) => ({ id, title, parentId: null, kind: 'page' }),
      movePage: async (id, parentId) => ({ id, title: 'Open', parentId, kind: 'page' }),
    };
    const store = createShellStore({ subject: 'alice', createApi: () => fakeApi });
    expect(store.getState().selectedWorkspaceId).toBeNull();
    expect(store.getState().selectedId).toBeNull();
    expect(renderToStaticMarkup(h(App, { store }))).not.toContain('aria-label="Page sharing"');

    await store.loadWorkspaces();
    expect(store.getState().selectedWorkspaceId).toBe('ws-1');
    expect(store.getState().selectedId).toBeNull();
    expect(renderToStaticMarkup(h(App, { store }))).not.toContain('aria-label="Page sharing"');

    store.send({ type: 'node/selected', pageId: 'p1' });
    expect(store.getState().selectedId).toBe('p1');
    const html = renderToStaticMarkup(h(App, { store }));
    expect(html.split('aria-label="Page sharing"').length - 1).toBe(1);
    const contentIdx = html.indexOf('<section aria-label="Page content"');
    const shareIdx = html.indexOf('<section aria-label="Page sharing"');
    const dbIdx = html.indexOf('<section aria-label="Databases"');
    expect([contentIdx, shareIdx, dbIdx].every((n) => n >= 0)).toBe(true);
    expect(contentIdx < shareIdx && shareIdx < dbIdx).toBe(true);
    expect(html.indexOf('<main>')).toBeGreaterThanOrEqual(0);
    expect(html.indexOf('<main>')).toBeLessThan(shareIdx);
    const slice = html.slice(shareIdx, dbIdx);
    expect(slice).toContain('aria-label="Set page grant"');
    expect(slice).toContain('id="grant-user-id"');
    expect(slice).toContain('data-testid="grant-status"');
  });

  it('does not call injected createClient or fetch during render', () => {
    const fake = makeFakeFetch();
    const factoryOpts: Array<{ workspaceId: string; subject: string }> = [];
    const createClient = (opts: { workspaceId: string; subject: string }) => {
      factoryOpts.push(opts);
      return createGrantClient({ ...opts, fetchImpl: fake.fetchImpl });
    };
    const html = renderToStaticMarkup(
      h(PageSharingPanel, { workspaceId: 'ws-9', pageId: 'p-9', subject: 'bob', createClient }),
    );
    expect(html).toContain('Set page grant');
    expect(factoryOpts).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
  });

  async function mountSharingPanel() {
    const st: unknown[] = [];
    let cursor = 0;
    const pending: Array<{ resolve: (v: GrantDto) => void; reject: (e: unknown) => void }> = [];
    let calls = 0;
    const createClient = () => ({
      setPageGrant: () =>
        new Promise<GrantDto>((resolve, reject) => {
          calls += 1;
          pending.push({ resolve, reject });
        }),
    });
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
      };
    });
    const propsOf = (node: unknown) => {
      if (!isValidElement(node) || !isRecordProps(node.props)) throw new Error('Bad element');
      return { type: node.type, props: node.props };
    };
    const callProp = (props: Record<string, unknown>, key: string, arg: unknown): void => {
      const fn = props[key];
      if (typeof fn !== 'function') throw new Error(`Missing handler ${key}`);
      Reflect.apply(fn, undefined, [arg]);
    };
    const Panel = (await import('../src/components/page-sharing-panel.js')).PageSharingPanel;
    const view = () => {
      cursor = 0;
      const root = propsOf(
        Panel({ workspaceId: 'ws-1', pageId: 'p-1', subject: 'alice', createClient }),
      );
      if (!Array.isArray(root.props.children)) throw new Error('No root children');
      const [formNode, statusNode] = root.props.children;
      const form = propsOf(formNode);
      const status = propsOf(statusNode);
      if (!Array.isArray(form.props.children)) throw new Error('No form children');
      const fields = form.props.children.map(propsOf);
      const input = fields.find((f) => f.props['aria-label'] === 'Grant user ID');
      const select = fields.find((f) => f.props['aria-label'] === 'Grant level');
      const button = fields.find((f) => f.type === 'button');
      if (!input || !select || !button) throw new Error('Missing form controls');
      return { form, status, input, select, button };
    };
    const submit = () => callProp(view().form.props, 'onSubmit', { preventDefault() {} });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    return { view, submit, settle, callProp, pending, calls: () => calls };
  }

  it('keeps Save grant disabled when inputs are edited during pending save', async () => {
    const h = await mountSharingPanel();
    const { view, submit, settle, callProp, pending } = h;
    try {
      expect(view().button.props['disabled']).toBe(false);
      submit();
      expect(h.calls()).toBe(1);
      expect(view().button.props['disabled']).toBe(true);
      expect(view().status.props['data-state']).toBe('saving');
      submit();
      expect(h.calls()).toBe(1);
      callProp(view().input.props, 'onChange', { currentTarget: { value: 'user-next' } });
      expect(view().input.props['value']).toBe('user-next');
      expect(view().button.props['disabled']).toBe(true);
      callProp(view().select.props, 'onChange', { currentTarget: { value: 'edit' } });
      expect(view().select.props['value']).toBe('edit');
      expect(view().button.props['disabled']).toBe(true);
      const first = pending.shift();
      if (!first) throw new Error('Missing first resolver');
      first.resolve({ pageId: 'p-1', userId: 'user-1', level: 'none' });
      await settle();
      expect(view().button.props['disabled']).toBe(false);
      expect(view().status.props['data-state']).toBe('idle');
      submit();
      expect(h.calls()).toBe(2);
      expect(view().button.props['disabled']).toBe(true);
      const second = pending.shift();
      if (!second) throw new Error('Missing second resolver');
      second.resolve({ pageId: 'p-1', userId: 'user-next', level: 'edit' });
      await settle();
      expect(view().button.props['disabled']).toBe(false);
      expect(view().status.props['data-state']).toBe('saved');
      expect(view().status.props['children']).toBe('Saved');
    } finally {
      vi.doUnmock('react');
      vi.resetModules();
    }
  });

  it('surfaces rejected save error when inputs are edited during save', async () => {
    const h = await mountSharingPanel();
    const { view, submit, settle, callProp, pending } = h;
    try {
      expect(view().status.props['data-state']).toBe('idle');
      submit();
      expect(h.calls()).toBe(1);
      expect(view().status.props['data-state']).toBe('saving');
      expect(view().button.props['disabled']).toBe(true);
      callProp(view().input.props, 'onChange', { currentTarget: { value: 'user-edited' } });
      callProp(view().select.props, 'onChange', { currentTarget: { value: 'comment' } });
      expect(view().input.props['value']).toBe('user-edited');
      expect(view().select.props['value']).toBe('comment');
      expect(view().status.props['data-state']).toBe('idle');
      expect(view().button.props['disabled']).toBe(true);
      submit();
      expect(h.calls()).toBe(1);
      const req = pending.shift();
      if (!req) throw new Error('Missing pending request');
      req.reject(new ApiClientError('Page not found', 404, 'page_not_found'));
      await settle();
      expect(view().status.props['data-state']).toBe('error');
      expect(view().status.props['children']).toBe('Page not found');
      expect(view().button.props['disabled']).toBe(false);
      callProp(view().input.props, 'onChange', { currentTarget: { value: 'user-after-error' } });
      expect(view().status.props['data-state']).toBe('idle');
      expect(view().status.props['children']).toBe('');
    } finally {
      vi.doUnmock('react');
      vi.resetModules();
    }
  });
});

describe('runGrantSave', () => {
  type Kind = 'ok' | 'api-error' | 'plain-error' | 'empty-error' | 'factory-throw';
  type Res = { state: 'saved' } | { state: 'error'; message: string };
  const subjErr = 'Invalid stub subject';
  const cases: ReadonlyArray<readonly [string, Kind, Res]> = [
    ['saved after resolution', 'ok', { state: 'saved' }],
    ['api error message', 'api-error', { state: 'error', message: 'Page not found' }],
    ['plain error message', 'plain-error', { state: 'error', message: 'Custom failure' }],
    ['empty error fallback', 'empty-error', { state: 'error', message: 'Request failed' }],
    ['factory throw caught', 'factory-throw', { state: 'error', message: subjErr }],
  ];
  it.each(cases)('%s', async (_label, kind, expected) => {
    const seen: Array<readonly [string, string, string]> = [];
    const client = {
      setPageGrant: (p: string, u: string, l: string): Promise<GrantDto> => {
        seen.push([p, u, l]);
        if (kind === 'api-error')
          return Promise.reject(new ApiClientError('Page not found', 404, 'page_not_found'));
        if (kind === 'plain-error') return Promise.reject(new Error('Custom failure'));
        if (kind === 'empty-error') return Promise.reject(new Error(''));
        return Promise.resolve({ pageId: p, userId: u, level: 'none' });
      },
    };
    const openClient = () => {
      if (kind === 'factory-throw') throw new Error(subjErr);
      return client;
    };
    const input = { pageId: 'p-1', userId: '11111111-1111-4111-8111-111111111111', level: 'none' };
    await expect(runGrantSave(openClient, input)).resolves.toEqual(expected);
    expect(seen).toEqual(
      kind === 'factory-throw' ? [] : [[input.pageId, input.userId, input.level]],
    );
  });
});
