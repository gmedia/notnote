import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  buildImportMetrics,
  buildSyntheticImportPlan,
  createInMemorySyntheticImportService,
  createPostgresSyntheticImportService,
  phase1SamplePages,
  type SyntheticImportService,
  type SyntheticPage,
} from '../src/import-synthetic';
import { createApiServer } from '../src/server';

const ALICE = 'Bearer stub:alice';
const BOB = 'Bearer stub:bob';
const DISCLOSURE = ['page history', 'permissions', 'backlinks', 'notifications'];
const REPORT_COUNTS = {
  pagesTotal: 1,
  pagesImported: 1,
  blocksTotal: 10,
  blocksNative: 8,
  blocksPlaceholder: 2,
  linksTotal: 1,
  linksResolved: 1,
  relationsTotal: 0,
  relationsValid: 0,
  unsupported: ['callout', 'to_do'],
};
const SAMPLE_METRICS = {
  pageCoverage: 1,
  nativeBlockCoverage: 0.8,
  placeholderRate: 0.2,
  linkResolution: 1,
  relationIntegrity: 1,
};
const NATIVE_TYPES = [
  'paragraph',
  'heading1',
  'heading2',
  'bulleted_list_item',
  'bulleted_list_item',
  'numbered_list_item',
  'quote',
  'code',
];

const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
});

async function start(options: Parameters<typeof createApiServer>[0] = {}): Promise<string> {
  const server = createApiServer(options);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('No TCP address');
  return `http://127.0.0.1:${addr.port}`;
}

async function api(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{ status: number; headers: Headers; json: unknown }> {
  const headers: Record<string, string> = { ...(token ? { authorization: token } : {}) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers,
    ...(body === undefined || method === 'GET' ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text === '' ? null : JSON.parse(text) };
}

const postImport = (base: string, ws: string, body?: unknown, token?: string) =>
  api(base, 'POST', `/v1/workspaces/${ws}/imports/synthetic`, body, token);

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

function expectInvalid(fn: () => unknown): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(NotNoteError);
  expect((thrown as NotNoteError).code).toBe('invalid_body');
}

function assertSampleResponse(value: unknown): void {
  const body = value as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(['metrics', 'pageIds', 'report', 'unmigratable']);
  const pageIds = body['pageIds'] as string[];
  const report = body['report'] as Record<string, unknown>;
  expect(pageIds).toHaveLength(1);
  expect(pageIds[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(report).toMatchObject(REPORT_COUNTS);
  expect(Object.keys(report).sort()).toEqual([...Object.keys(REPORT_COUNTS), 'generatedAt'].sort());
  expect(new Date(String(report['generatedAt'])).toISOString()).toBe(report['generatedAt']);
  expect(body['metrics']).toEqual(SAMPLE_METRICS);
  expect(body['unmigratable']).toEqual(DISCLOSURE);
}

it('maps phase1SamplePages to exact native domain types, counts, and placeholder positions', () => {
  const plan = buildSyntheticImportPlan(phase1SamplePages());
  const { pages: plannedPages, ...counts } = plan;
  expect(counts).toEqual({
    pagesTotal: 1,
    blocksTotal: 10,
    blocksNative: 8,
    blocksPlaceholder: 2,
    linksTotal: 1,
    linksResolved: 1,
    relationsTotal: 0,
    relationsValid: 0,
    unsupported: ['callout', 'to_do'],
  });
  expect(plannedPages).toHaveLength(1);
  expect(plannedPages[0]?.title).toBe('Synthetic launch plan');
  const blocks = plannedPages[0]?.blocks ?? [];
  expect(blocks.map((b) => b.position)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(blocks.map((b) => b.type)).toEqual([...NATIVE_TYPES, 'unsupported', 'unsupported']);
  expect(blocks.map((b) => b.native)).toEqual([
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    false,
    false,
  ]);
  expect(plan.blocksNative + plan.blocksPlaceholder).toBe(plan.blocksTotal);
  expect(blocks[0]?.content).toEqual({
    text: 'Welcome to the imported plan.',
    sourceType: 'paragraph',
  });
  expect(blocks[8]?.content).toEqual({ text: 'Task item', sourceType: 'to_do' });
  expect(blocks[9]?.content).toEqual({ text: 'Callout item', sourceType: 'callout' });

  const fresh = phase1SamplePages();
  const firstBlocks = fresh[0]?.blocks as { type: string; text?: string }[];
  firstBlocks[0] = { type: 'code', text: 'changed' };
  expect(phase1SamplePages()[0]?.blocks[0]?.type).toBe('paragraph');
});

it('handles every zero-denominator metric branch and non-zero ratios honestly', () => {
  const empty = buildSyntheticImportPlan([]);
  expect(empty.pagesTotal).toBe(0);
  expect(buildImportMetrics({ ...empty, pagesImported: empty.pagesTotal })).toEqual({
    pageCoverage: 1,
    nativeBlockCoverage: 0,
    placeholderRate: 0,
    linkResolution: 1,
    relationIntegrity: 1,
  });
  const noBlocks = buildSyntheticImportPlan([{ key: 'page-1', title: 'T', blocks: [] }]);
  expect(noBlocks.blocksTotal).toBe(0);
  expect(buildImportMetrics({ ...noBlocks, pagesImported: 1 })).toEqual({
    pageCoverage: 1,
    nativeBlockCoverage: 0,
    placeholderRate: 0,
    linkResolution: 1,
    relationIntegrity: 1,
  });
  expect(
    buildImportMetrics({
      pagesTotal: 4,
      pagesImported: 2,
      blocksTotal: 4,
      blocksNative: 1,
      blocksPlaceholder: 3,
      linksTotal: 2,
      linksResolved: 1,
      relationsTotal: 4,
      relationsValid: 3,
    }),
  ).toEqual({
    pageCoverage: 0.5,
    nativeBlockCoverage: 0.25,
    placeholderRate: 0.75,
    linkResolution: 0.5,
    relationIntegrity: 0.75,
  });
});

it('counts broken links, forward links, and relatedPageKeys relations', () => {
  const pages: SyntheticPage[] = [
    {
      key: 'page-1',
      title: 'One',
      blocks: [
        { type: 'paragraph', text: 'a', linkToPage: 'page-2' },
        { type: 'paragraph', text: 'b', linkToPage: 'missing-page' },
      ],
      relatedPageKeys: ['page-2', 'missing-page', 'missing-page'],
    },
    {
      key: 'page-2',
      title: 'Two',
      blocks: [{ type: 'paragraph', text: 'c', linkToPage: 'page-1' }],
      relatedPageKeys: ['page-1'],
    },
  ];
  const plan = buildSyntheticImportPlan(pages);
  expect([plan.linksTotal, plan.linksResolved]).toEqual([3, 2]);
  expect([plan.relationsTotal, plan.relationsValid]).toEqual([4, 2]);
  expect(buildImportMetrics({ ...plan, pagesImported: 2 })).toMatchObject({
    linkResolution: 2 / 3,
    relationIntegrity: 0.5,
  });
});

it('deduplicates and codepoint-sorts unsupported source types and maps text default', () => {
  const plan = buildSyntheticImportPlan([
    {
      key: 'page-1',
      title: 'T',
      blocks: [
        { type: 'to_do' },
        { type: 'callout', text: 'note' },
        { type: 'to_do' },
        { type: 'divider' },
      ],
    },
  ]);
  expect(plan.unsupported).toEqual(['callout', 'to_do']);
  expect([plan.blocksNative, plan.blocksPlaceholder]).toEqual([1, 3]);
  expect(plan.pages[0]?.blocks[0]).toEqual({
    position: 0,
    type: 'unsupported',
    native: false,
    content: { text: '', sourceType: 'to_do' },
  });
});

it('rejects duplicate keys and invalid structures and never mutates frozen input', () => {
  expectInvalid(() =>
    buildSyntheticImportPlan([
      { key: 'same', title: 'A', blocks: [] },
      { key: 'same', title: 'B', blocks: [] },
    ]),
  );
  const frozen = deepFreeze([
    {
      key: 'page-1',
      title: 'Frozen',
      blocks: [
        { type: 'paragraph', text: 'hello', linkToPage: 'page-1' },
        { type: 'callout', text: 'c' },
      ],
      relatedPageKeys: ['page-1'],
    },
  ]);
  const before = JSON.stringify(frozen);
  const plan = buildSyntheticImportPlan(frozen);
  expect([plan.linksResolved, plan.relationsValid]).toEqual([1, 1]);
  expect(JSON.stringify(frozen)).toBe(before);

  const badInputs: unknown[] = [
    Array.from({ length: 21 }, (_, i) => ({ key: `k${i}`, title: 't', blocks: [] })),
    [{ key: '   ', title: 't', blocks: [] }],
    [{ key: 'k', title: '', blocks: [] }],
    [{ key: 'k', title: 't', blocks: [{}] }],
    [{ key: 'k', title: 't', blocks: [{ type: 'Bad-Type' }] }],
    [{ key: 'k', title: 't', blocks: [{ type: 'paragraph', text: 123 }] }],
    [{ key: 'k', title: 't', blocks: [{ type: 'paragraph', text: 'x'.repeat(20_001) }] }],
    [{ key: 'k', title: 't', blocks: [{ type: 'paragraph', linkToPage: null }] }],
    [{ key: 'k', title: 't', blocks: [], relatedPageKeys: Array.from({ length: 51 }, () => 'k') }],
    [{ key: 'k', title: 't', blocks: null }],
    [null],
  ];
  for (const input of badInputs) {
    expectInvalid(() => buildSyntheticImportPlan(input as readonly SyntheticPage[]));
  }
});

it('in-memory service validates fixture before creating pages and returns sample response', async () => {
  const createPage = vi.fn(async () => ({ id: randomUUID() }));
  const service = createInMemorySyntheticImportService({ createPage });
  await expect(service.importSynthetic(randomUUID(), randomUUID(), 'other')).rejects.toMatchObject({
    code: 'invalid_body',
  });
  expect(createPage).not.toHaveBeenCalled();
  const result = await service.importSynthetic(randomUUID(), randomUUID(), 'phase1-sample');
  expect(result.pageIds).toHaveLength(1);
  expect(result.report).toMatchObject(REPORT_COUNTS);
  expect(result.metrics).toEqual(SAMPLE_METRICS);
  expect(result.unmigratable).toEqual(DISCLOSURE);
  expect(createPage).toHaveBeenCalledTimes(1);
});

it('HTTP route on default in-memory wiring imports and persists page and hides from non-members', async () => {
  const base = await start();
  const created = await api(
    base,
    'POST',
    '/v1/workspaces',
    { name: 'W', slug: `w-${randomUUID()}` },
    ALICE,
  );
  const ws = (created.json as { id: string }).id;
  const ok = await postImport(base, ws, { fixtureId: 'phase1-sample' }, ALICE);
  expect(ok.status).toBe(201);
  assertSampleResponse(ok.json);
  const pageId = (ok.json as { pageIds: string[] }).pageIds[0];
  const pages = await api(base, 'GET', `/v1/workspaces/${ws}/pages`, undefined, ALICE);
  expect(pages.json).toEqual([
    expect.objectContaining({ id: pageId, title: 'Synthetic launch plan', kind: 'page' }),
  ]);

  const cross = await postImport(base, ws, { fixtureId: 'phase1-sample' }, BOB);
  expect(cross.status).toBe(404);
  expect(cross.json).toMatchObject({ error: { code: 'workspace_not_found' } });
  const after = await api(base, 'GET', `/v1/workspaces/${ws}/pages`, undefined, ALICE);
  expect(after.json).toHaveLength(1);
});

it('HTTP route on injected real in-memory service returns exact F5 contract response', async () => {
  const store = createInMemoryWorkspacePageStore();
  const base = await start({
    store,
    syntheticImportService: createInMemorySyntheticImportService({
      createPage: async (userId, ws, title) => ({
        id: (await store.createPage(userId, ws, { title })).id,
      }),
    }),
  });
  const created = await api(
    base,
    'POST',
    '/v1/workspaces',
    { name: 'W', slug: `w-${randomUUID()}` },
    ALICE,
  );
  const ok = await postImport(
    base,
    (created.json as { id: string }).id,
    { fixtureId: 'phase1-sample' },
    ALICE,
  );
  expect(ok.status).toBe(201);
  assertSampleResponse(ok.json);
});

it('HTTP route maps invalid body, missing auth, bad UUID, and GET to 400/401/400/405', async () => {
  const serviceSpy: SyntheticImportService = {
    importSynthetic: vi.fn(async () => {
      throw new Error('should not be called');
    }),
  };
  const base = await start({ syntheticImportService: serviceSpy });
  const ws = randomUUID();
  for (const bad of [
    { fixtureId: 'other' },
    {},
    { fixtureId: 'phase1-sample', extra: true },
    { fixtureId: 123 },
  ]) {
    const r = await postImport(base, ws, bad, ALICE);
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ error: { code: 'invalid_body' } });
  }
  const missingAuth = await postImport(base, ws, { fixtureId: 'phase1-sample' });
  expect(missingAuth.status).toBe(401);
  expect(missingAuth.json).toMatchObject({ error: { code: 'invalid_token' } });
  const getRes = await api(base, 'GET', `/v1/workspaces/${ws}/imports/synthetic`, undefined, ALICE);
  expect(getRes.status).toBe(405);
  expect(getRes.headers.get('allow')).toBe('POST');
  const badWs = await postImport(base, 'not-a-uuid', { fixtureId: 'phase1-sample' }, ALICE);
  expect(badWs.status).toBe(400);
  expect(badWs.json).toMatchObject({ error: { code: 'invalid_workspace_id' } });
  expect(serviceSpy.importSynthetic).not.toHaveBeenCalled();
});

it('Postgres service runs membership check and inserts in one transaction and rolls back non-members', async () => {
  const queries: { sql: string; params: unknown[] }[] = [];
  let member = true;
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.startsWith('SELECT 1 FROM memberships')) return { rows: member ? [{ one: 1 }] : [] };
      if (sql.startsWith('INSERT INTO pages')) {
        return { rows: [{ id: '00000000-0000-4000-8000-000000000001' }] };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const service = createPostgresSyntheticImportService({ pool });
  const ws = randomUUID();
  const uid = randomUUID();

  await expect(service.importSynthetic('not-uuid', ws, 'phase1-sample')).rejects.toMatchObject({
    code: 'invalid_body',
  });
  await expect(service.importSynthetic(uid, 'bad-ws', 'phase1-sample')).rejects.toMatchObject({
    code: 'invalid_workspace_id',
  });
  await expect(service.importSynthetic(uid, ws, 'bad-fixture')).rejects.toMatchObject({
    code: 'invalid_body',
  });
  expect(queries).toHaveLength(0);

  member = false;
  await expect(service.importSynthetic(uid, ws, 'phase1-sample')).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  expect(queries.some((q) => q.sql.startsWith('INSERT'))).toBe(false);
  expect(queries.some((q) => q.sql === 'ROLLBACK')).toBe(true);

  queries.length = 0;
  member = true;
  const res = await service.importSynthetic(uid, ws.toUpperCase(), 'phase1-sample');
  expect(res.pageIds).toEqual(['00000000-0000-4000-8000-000000000001']);
  expect(res.report.pagesImported).toBe(1);
  const inserts = queries.filter((q) => q.sql.startsWith('INSERT INTO blocks'));
  expect(inserts).toHaveLength(10);
  expect(inserts[8]?.params.slice(0, 4)).toEqual([ws, res.pageIds[0], 'unsupported', 8]);
  expect(inserts[9]?.params[4]).toBe(
    JSON.stringify({ text: 'Callout item', sourceType: 'callout' }),
  );
  expect(queries.at(-1)?.sql).toBe('COMMIT');
});
