import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  createInMemoryWorkspacePageStore,
  type InMemoryStoreOptions,
} from '../src/in-memory-store';
import type {
  CreatePageInput,
  CreateWorkspaceInput,
  PageDto,
  UpdatePageInput,
  WorkspaceDto,
  WorkspacePageStore,
} from '../src/repository';
import { createApiServer } from '../src/server';

const WS_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const WS_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const MISSING_WS = 'dddddddd-0000-4000-8000-000000000099';
const MISSING_PAGE = 'dddddddd-0000-4000-8000-000000000088';
const MISSING_USER = 'dddddddd-0000-4000-8000-000000000077';

const P_R = '10000000-0000-4000-8000-000000000001';
const P_C = '10000000-0000-4000-8000-000000000002';
const P_G = '10000000-0000-4000-8000-000000000003';
const P_H = '10000000-0000-4000-8000-000000000004';
const P_S = '10000000-0000-4000-8000-000000000005';
const P_L = '10000000-0000-4000-8000-000000000006';
const P_O = '10000000-0000-4000-8000-000000000007';
const P_U = '10000000-0000-4000-8000-000000000008';

const M = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const ALICE_SUBJECT = 'alice';
const ALICE_UUID = resolveStubUserId(ALICE_SUBJECT);

const ORIGIN = 'http://localhost:5173';
const FORBIDDEN_BODY = { error: 'forbidden' };

interface SeedGrant {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly userId: string;
  readonly level: AccessLevel;
}

interface TestContext {
  readonly url: string;
  readonly store: WorkspacePageStore;
}

const cleanups: (() => Promise<unknown> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function makeClock() {
  let tick = 0;
  return () => new Date(Date.parse('2026-03-01T00:00:00.000Z') + tick++ * 1000);
}

function queueIds(fixed: readonly string[] = []): () => string {
  const queue = [...fixed];
  let counter = 1;
  return () => {
    const next = queue.shift();
    if (next !== undefined) {
      return next;
    }
    const id = `eeeeeeee-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    counter += 1;
    return id;
  };
}

async function startServer(
  options: {
    store?: WorkspacePageStore;
    corsOrigin?: string;
    membersA?: readonly string[];
    membersB?: readonly string[];
    grants?: readonly SeedGrant[];
    fixedIds?: readonly string[];
    workspaces?: InMemoryStoreOptions['workspaces'];
  } = {},
): Promise<TestContext> {
  const store =
    options.store ??
    createInMemoryWorkspacePageStore({
      now: makeClock(),
      createId: queueIds(options.fixedIds ?? []),
      workspaces: options.workspaces ?? [
        {
          id: WS_A,
          name: 'Tenant Alpha',
          slug: 'tenant-alpha',
          memberIds: options.membersA ?? [M, B],
        },
        {
          id: WS_B,
          name: 'Tenant Beta',
          slug: 'tenant-beta',
          memberIds: options.membersB ?? [C],
        },
      ],
      ...(options.grants === undefined ? {} : { grants: options.grants }),
    });
  const server: Server = createApiServer({
    store,
    ...(options.corsOrigin === undefined ? {} : { corsOrigin: options.corsOrigin }),
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected TCP address');
  }
  return { url: `http://127.0.0.1:${address.port}`, store };
}

async function api(
  ctx: { url: string },
  tokenSubject: string | undefined,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; text: string; json: unknown }> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (tokenSubject !== undefined) {
    headers['authorization'] = `Bearer stub:${tokenSubject}`;
  }
  let payload: string | undefined;
  if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    if (headers['content-type'] === undefined) {
      headers['content-type'] = 'application/json';
    }
  }
  const response = await fetch(`${ctx.url}${path}`, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await response.text();
  let json: unknown;
  if (text !== '' && (response.headers.get('content-type') ?? '').includes('application/json')) {
    json = JSON.parse(text) as unknown;
  }
  return { status: response.status, headers: response.headers, text, json };
}

function grantsPath(workspaceId: string, pageId: string, targetUserId: string): string {
  return `/v1/workspaces/${workspaceId}/pages/${pageId}/grants/${targetUserId}`;
}

function pagesPath(workspaceId: string): string {
  return `/v1/workspaces/${workspaceId}/pages`;
}

function errorCode(res: { json: unknown }): string {
  return (res.json as { error: { code: string } }).error.code;
}

async function createPage(
  ctx: { url: string },
  subject: string,
  workspaceId: string,
  title: string,
  parentId?: string | null,
): Promise<PageDto> {
  const body = parentId === undefined ? { title } : { title, parentId };
  const res = await api(ctx, subject, 'POST', pagesPath(workspaceId), body);
  expect(res.status).toBe(201);
  return res.json as PageDto;
}

async function putGrant(
  ctx: { url: string },
  subject: string,
  workspaceId: string,
  pageId: string,
  targetUserId: string,
  level: AccessLevel,
) {
  return api(ctx, subject, 'PUT', grantsPath(workspaceId, pageId, targetUserId), { level });
}

async function listPagesRaw(ctx: { url: string }, subject: string, workspaceId: string) {
  const res = await api(ctx, subject, 'GET', pagesPath(workspaceId));
  expect(res.status).toBe(200);
  return res.json as PageDto[];
}

async function listIds(
  ctx: { url: string },
  subject: string,
  workspaceId: string,
): Promise<string[]> {
  return (await listPagesRaw(ctx, subject, workspaceId)).map((page) => page.id);
}

async function directPutGrant(
  store: WorkspacePageStore,
  caller: string,
  workspaceId: string,
  pageId: string,
  target: string,
  level: AccessLevel,
) {
  if (store.putPageGrant === undefined) {
    throw new Error('Expected store.putPageGrant to exist');
  }
  return store.putPageGrant(caller, workspaceId, pageId, target, level);
}

async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof NotNoteError) {
      return error.code;
    }
    return error instanceof Error ? error.message : 'unknown';
  }
  throw new Error('Expected promise to reject');
}

function spyStore(inner: WorkspacePageStore): {
  store: WorkspacePageStore;
  calls: () => number;
} {
  let count = 0;
  const store: WorkspacePageStore = {
    async listWorkspaces(u) {
      count += 1;
      return inner.listWorkspaces(u);
    },
    async createWorkspace(u, i) {
      count += 1;
      return inner.createWorkspace(u, i);
    },
    async listPages(u, w) {
      count += 1;
      return inner.listPages(u, w);
    },
    async createPage(u, w, i) {
      count += 1;
      return inner.createPage(u, w, i);
    },
    async updatePage(u, p, patch) {
      count += 1;
      return inner.updatePage(u, p, patch);
    },
    async deletePage(u, p) {
      count += 1;
      return inner.deletePage(u, p);
    },
    async putPageGrant(u, w, p, t, level) {
      count += 1;
      if (inner.putPageGrant === undefined) {
        throw new Error('inner missing putPageGrant');
      }
      return inner.putPageGrant(u, w, p, t, level);
    },
  };
  return { store, calls: () => count };
}

describe('(a) no grants: all workspace-member flows unchanged', () => {
  it('preserves full CRUD, moves, cycle codes, DTO shapes, and member defaults for multiple members', async () => {
    const ctx = await startServer();
    const wsList = await api(ctx, B, 'GET', '/v1/workspaces');
    expect(wsList.status).toBe(200);
    expect((wsList.json as WorkspaceDto[]).map((w) => w.id)).toContain(WS_A);

    const root = await createPage(ctx, M, WS_A, 'Root');
    const child = await createPage(ctx, B, WS_A, 'Child', root.id);
    const leaf = await createPage(ctx, B, WS_A, 'Leaf', child.id);
    const other = await createPage(ctx, B, WS_A, 'Other root');

    const listed = await listPagesRaw(ctx, B, WS_A);
    expect(listed.map((p) => p.id)).toEqual([root.id, child.id, leaf.id, other.id]);
    for (const item of listed) {
      expect(Object.keys(item).sort()).toEqual(['id', 'kind', 'parentId', 'title']);
      expect(item.kind).toBe('page');
    }

    const renamed = await api(ctx, B, 'PATCH', `/v1/pages/${leaf.id}`, { title: 'Renamed' });
    expect(renamed.status).toBe(200);
    expect((renamed.json as PageDto).title).toBe('Renamed');

    const moved = await api(ctx, B, 'PATCH', `/v1/pages/${leaf.id}`, { parentId: other.id });
    expect(moved.status).toBe(200);
    expect((moved.json as PageDto).parentId).toBe(other.id);

    const toRoot = await api(ctx, B, 'PATCH', `/v1/pages/${leaf.id}`, { parentId: null });
    expect(toRoot.status).toBe(200);
    expect((toRoot.json as PageDto).parentId).toBe(null);

    const back = await api(ctx, M, 'PATCH', `/v1/pages/${leaf.id}`, { parentId: child.id });
    expect(back.status).toBe(200);
    expect((back.json as PageDto).parentId).toBe(child.id);

    const selfCycle = await api(ctx, B, 'PATCH', `/v1/pages/${root.id}`, { parentId: root.id });
    expect(selfCycle.status).toBe(409);
    expect(errorCode(selfCycle)).toBe('page_cycle');

    const indirectCycle = await api(ctx, B, 'PATCH', `/v1/pages/${root.id}`, {
      parentId: leaf.id,
    });
    expect(indirectCycle.status).toBe(409);
    expect(errorCode(indirectCycle)).toBe('page_cycle');

    const crossWsParent = await api(ctx, M, 'PATCH', `/v1/pages/${root.id}`, { parentId: WS_B });
    expect(crossWsParent.status).toBe(400);
    expect(errorCode(crossWsParent)).toBe('invalid_parent');

    const missingParent = await api(ctx, M, 'POST', pagesPath(WS_A), {
      title: 'Bad parent',
      parentId: MISSING_PAGE,
    });
    expect(missingParent.status).toBe(400);
    expect(errorCode(missingParent)).toBe('invalid_parent');

    const nonLeafDelete = await api(ctx, B, 'DELETE', `/v1/pages/${child.id}`);
    expect(nonLeafDelete.status).toBe(409);
    expect(errorCode(nonLeafDelete)).toBe('page_has_children');

    const deleted = await api(ctx, B, 'DELETE', `/v1/pages/${leaf.id}`);
    expect(deleted.status).toBe(204);
    expect(deleted.text).toBe('');
    const again = await api(ctx, B, 'DELETE', `/v1/pages/${leaf.id}`);
    expect(again.status).toBe(404);
    expect(errorCode(again)).toBe('page_not_found');

    const secondMemberManage = await api(ctx, B, 'POST', pagesPath(WS_A), { title: 'By B root' });
    expect(secondMemberManage.status).toBe(201);
    const idsM = await listIds(ctx, M, WS_A);
    expect(idsM).toContain((secondMemberManage.json as PageDto).id);
  });
});

describe('(b) explicit none on child hides subtree and returns 403 on writes', () => {
  it('hides none subtree in list, denies PATCH/move/DELETE/create-under with flat 403 and zero mutations', async () => {
    const ctx = await startServer({
      fixedIds: [P_R, P_C, P_G, P_H, P_S, P_L],
      grants: [
        { workspaceId: WS_A, pageId: P_C, userId: B, level: 'none' },
        { workspaceId: WS_A, pageId: P_L, userId: B, level: 'none' },
      ],
    });
    const R = await createPage(ctx, M, WS_A, 'Root R');
    const Cn = await createPage(ctx, M, WS_A, 'Restricted C', R.id);
    const G = await createPage(ctx, M, WS_A, 'Hidden G', Cn.id);
    const H = await createPage(ctx, M, WS_A, 'Hidden H', G.id);
    const S = await createPage(ctx, M, WS_A, 'Open sibling S', R.id);
    const L = await createPage(ctx, M, WS_A, 'None leaf L', S.id);
    expect([R.id, Cn.id, G.id, H.id, S.id, L.id]).toEqual([P_R, P_C, P_G, P_H, P_S, P_L]);

    const bIds = await listIds(ctx, B, WS_A);
    expect(bIds).toEqual(expect.arrayContaining([R.id, S.id]));
    for (const hidden of [Cn.id, G.id, H.id, L.id]) {
      expect(bIds).not.toContain(hidden);
    }

    const mIds = await listIds(ctx, M, WS_A);
    for (const id of [R.id, Cn.id, G.id, H.id, S.id, L.id]) {
      expect(mIds).toContain(id);
    }

    const beforeManagerList = await listPagesRaw(ctx, M, WS_A);

    for (const pageId of [Cn.id, G.id, H.id, L.id]) {
      const patchTitle = await api(ctx, B, 'PATCH', `/v1/pages/${pageId}`, { title: 'hijack' });
      expect(patchTitle.status).toBe(403);
      expect(patchTitle.json).toEqual(FORBIDDEN_BODY);
      expect(patchTitle.headers.get('content-type')).toBe('application/json');
      expect(patchTitle.headers.get('cache-control')).toBe('no-store');

      const moveOut = await api(ctx, B, 'PATCH', `/v1/pages/${pageId}`, { parentId: S.id });
      expect(moveOut.status).toBe(403);
      expect(moveOut.json).toEqual(FORBIDDEN_BODY);

      const moveRoot = await api(ctx, B, 'PATCH', `/v1/pages/${pageId}`, { parentId: null });
      expect(moveRoot.status).toBe(403);

      const del = await api(ctx, B, 'DELETE', `/v1/pages/${pageId}`);
      expect(del.status).toBe(403);
      expect(del.json).toEqual(FORBIDDEN_BODY);
    }

    for (const parentId of [Cn.id, G.id]) {
      const createUnder = await api(ctx, B, 'POST', pagesPath(WS_A), {
        title: 'forbidden child',
        parentId,
      });
      expect(createUnder.status).toBe(403);
      expect(createUnder.json).toEqual(FORBIDDEN_BODY);
    }

    const rootCreate = await api(ctx, B, 'POST', pagesPath(WS_A), { title: 'B allowed root' });
    expect(rootCreate.status).toBe(201);
    const wsRes = await api(ctx, B, 'GET', '/v1/workspaces');
    expect(wsRes.status).toBe(200);

    const afterIdsM = await listIds(ctx, M, WS_A);
    expect(afterIdsM).toHaveLength(beforeManagerList.length + 1);
    expect(afterIdsM).toContain((rootCreate.json as PageDto).id);
    for (const original of beforeManagerList) {
      const stillThere = await listPagesRaw(ctx, M, WS_A);
      expect(stillThere.find((p) => p.id === original.id)).toMatchObject({
        title: original.title,
        parentId: original.parentId,
      });
    }
  });

  it('supports non-UUID bearer subject alice mapped via resolveStubUserId for grants and memberIds', async () => {
    const ctx = await startServer({
      membersA: [M, ALICE_UUID],
      fixedIds: [P_R, P_C],
      grants: [{ workspaceId: WS_A, pageId: P_C, userId: ALICE_UUID, level: 'none' }],
    });
    const r = await createPage(ctx, M, WS_A, 'Alice root');
    const child = await createPage(ctx, M, WS_A, 'Alice none child', r.id);
    expect(child.id).toBe(P_C);
    expect(await listIds(ctx, ALICE_SUBJECT, WS_A)).toEqual([r.id]);
    const patch = await api(ctx, ALICE_SUBJECT, 'PATCH', `/v1/pages/${child.id}`, { title: 'x' });
    expect(patch.status).toBe(403);
    expect(patch.json).toEqual(FORBIDDEN_BODY);
  });
});

describe('(c) read and comment levels: visible in list, read-only children', () => {
  it('read on parent keeps child in list and blocks PATCH/move/DELETE/POST-child with 403 while root POST stays 201', async () => {
    const ctx = await startServer({
      fixedIds: [P_R, P_C, P_G, P_S],
      grants: [{ workspaceId: WS_A, pageId: P_C, userId: B, level: 'read' }],
    });
    const R = await createPage(ctx, M, WS_A, 'R');
    const P = await createPage(ctx, M, WS_A, 'Read parent P', R.id);
    const K = await createPage(ctx, M, WS_A, 'Child K', P.id);
    const S = await createPage(ctx, M, WS_A, 'Open sibling S');

    expect(await listIds(ctx, B, WS_A)).toEqual([R.id, P.id, K.id, S.id]);

    for (const targetId of [P.id, K.id]) {
      const rename = await api(ctx, B, 'PATCH', `/v1/pages/${targetId}`, { title: 'no' });
      expect(rename.status).toBe(403);
      expect(rename.json).toEqual(FORBIDDEN_BODY);
      const del = await api(ctx, B, 'DELETE', `/v1/pages/${targetId}`);
      expect(del.status).toBe(403);
    }

    const moveToS = await api(ctx, B, 'PATCH', `/v1/pages/${K.id}`, { parentId: S.id });
    expect(moveToS.status).toBe(403);
    const moveToRoot = await api(ctx, B, 'PATCH', `/v1/pages/${K.id}`, { parentId: null });
    expect(moveToRoot.status).toBe(403);
    const createUnderK = await api(ctx, B, 'POST', pagesPath(WS_A), {
      title: 'no child',
      parentId: K.id,
    });
    expect(createUnderK.status).toBe(403);

    const rootCreate = await api(ctx, B, 'POST', pagesPath(WS_A), { title: 'root ok' });
    expect(rootCreate.status).toBe(201);
    expect(await listIds(ctx, B, WS_A)).toContain((rootCreate.json as PageDto).id);
  });

  it('comment on parent behaves like read for list and write denials', async () => {
    const ctx = await startServer({
      fixedIds: [P_C, P_G],
      grants: [{ workspaceId: WS_A, pageId: P_C, userId: B, level: 'comment' }],
    });
    const P = await createPage(ctx, M, WS_A, 'Comment parent');
    const K = await createPage(ctx, M, WS_A, 'Child', P.id);
    expect(await listIds(ctx, B, WS_A)).toEqual([P.id, K.id]);
    expect((await api(ctx, B, 'PATCH', `/v1/pages/${K.id}`, { title: 'x' })).status).toBe(403);
    expect((await api(ctx, B, 'DELETE', `/v1/pages/${K.id}`)).status).toBe(403);
    expect(
      (await api(ctx, B, 'POST', pagesPath(WS_A), { title: 'x', parentId: K.id })).status,
    ).toBe(403);
  });

  it('explicit edit on child under read parent allows PATCH and child POST but denies DELETE and PUT', async () => {
    const ctx = await startServer({
      fixedIds: [P_R, P_C, P_G],
      grants: [
        { workspaceId: WS_A, pageId: P_C, userId: B, level: 'read' },
        { workspaceId: WS_A, pageId: P_G, userId: B, level: 'edit' },
      ],
    });
    const R = await createPage(ctx, M, WS_A, 'R');
    const P = await createPage(ctx, M, WS_A, 'Read parent', R.id);
    const K = await createPage(ctx, M, WS_A, 'Edit child K', P.id);

    expect((await api(ctx, B, 'PATCH', `/v1/pages/${P.id}`, { title: 'p' })).status).toBe(403);

    const renameK = await api(ctx, B, 'PATCH', `/v1/pages/${K.id}`, { title: 'k renamed' });
    expect(renameK.status).toBe(200);

    const echoedParent = await api(ctx, B, 'PATCH', `/v1/pages/${K.id}`, {
      title: 'with echoed parent',
      parentId: P.id,
    });
    expect(echoedParent.status).toBe(200);
    expect((echoedParent.json as PageDto).parentId).toBe(P.id);

    const toRoot = await api(ctx, B, 'PATCH', `/v1/pages/${K.id}`, { parentId: null });
    expect(toRoot.status).toBe(200);

    const childCreate = await api(ctx, B, 'POST', pagesPath(WS_A), {
      title: 'grandchild under edit K',
      parentId: K.id,
    });
    expect(childCreate.status).toBe(201);

    const delK = await api(ctx, B, 'DELETE', `/v1/pages/${K.id}`);
    expect(delK.status).toBe(403);
    expect(delK.json).toEqual(FORBIDDEN_BODY);

    const putK = await putGrant(ctx, B, WS_A, K.id, C, 'read');
    expect(putK.status).toBe(403);
    expect(putK.json).toEqual(FORBIDDEN_BODY);
  });
});

describe('(d) grandchild edit under ancestor none: single-page vs list rules coexist', () => {
  it('honors nearest edit for single-page PATCH and ancestor none for list, and re-shows after authorized move', async () => {
    const ctx = await startServer({
      fixedIds: [P_R, P_C, P_G, P_H, P_S, P_L, P_O],
      grants: [
        { workspaceId: WS_A, pageId: P_C, userId: B, level: 'none' },
        { workspaceId: WS_A, pageId: P_G, userId: B, level: 'edit' },
        { workspaceId: WS_A, pageId: P_O, userId: B, level: 'edit' },
      ],
    });
    const R = await createPage(ctx, M, WS_A, 'R');
    const Cn = await createPage(ctx, M, WS_A, 'C none', R.id);
    const G = await createPage(ctx, M, WS_A, 'G edit', Cn.id);
    const H = await createPage(ctx, M, WS_A, 'H childless', G.id);
    const D = await createPage(ctx, M, WS_A, 'D plain under C', Cn.id);
    const S = await createPage(ctx, M, WS_A, 'Sibling S', R.id);
    const O = await createPage(ctx, M, WS_A, 'Open root O');
    expect(H.id).toBe(P_H);
    expect(D.id).toBe(P_S);
    expect(O.id).toBe(P_O);

    const patchG = await api(ctx, B, 'PATCH', `/v1/pages/${G.id}`, { title: 'G edited by B' });
    expect(patchG.status).toBe(200);
    const patchH = await api(ctx, B, 'PATCH', `/v1/pages/${H.id}`, { title: 'H edited by B' });
    expect(patchH.status).toBe(200);

    expect((await api(ctx, B, 'PATCH', `/v1/pages/${D.id}`, { title: 'no' })).status).toBe(403);
    expect((await api(ctx, B, 'PATCH', `/v1/pages/${Cn.id}`, { title: 'no' })).status).toBe(403);

    const delH = await api(ctx, B, 'DELETE', `/v1/pages/${H.id}`);
    expect(delH.status).toBe(403);
    const delG = await api(ctx, B, 'DELETE', `/v1/pages/${G.id}`);
    expect(delG.status).toBe(403);

    expect((await putGrant(ctx, B, WS_A, G.id, M, 'read')).status).toBe(403);

    const listedBefore = await listIds(ctx, B, WS_A);
    expect(listedBefore).toEqual(expect.arrayContaining([R.id, S.id, O.id]));
    for (const hidden of [Cn.id, G.id, H.id, D.id]) {
      expect(listedBefore).not.toContain(hidden);
    }

    const moveG = await api(ctx, B, 'PATCH', `/v1/pages/${G.id}`, { parentId: O.id });
    expect(moveG.status).toBe(200);
    expect((moveG.json as PageDto).parentId).toBe(O.id);

    const listedAfter = await listIds(ctx, B, WS_A);
    expect(listedAfter).toEqual(expect.arrayContaining([R.id, S.id, O.id, G.id, H.id]));
    expect(listedAfter).not.toContain(Cn.id);
    expect(listedAfter).not.toContain(D.id);

    const listedSet = new Set(listedAfter);
    for (const page of await listPagesRaw(ctx, B, WS_A)) {
      if (page.parentId !== null) {
        expect(listedSet.has(page.parentId)).toBe(true);
      }
    }
  });

  it('denies move into read or none destination parent subtree even when target itself has edit', async () => {
    const ctx = await startServer({
      fixedIds: [P_G, P_C, P_O, P_R],
      grants: [
        { workspaceId: WS_A, pageId: P_G, userId: B, level: 'edit' },
        { workspaceId: WS_A, pageId: P_C, userId: B, level: 'read' },
        { workspaceId: WS_A, pageId: P_O, userId: B, level: 'none' },
      ],
    });
    const target = await createPage(ctx, M, WS_A, 'B edit target');
    const readDest = await createPage(ctx, M, WS_A, 'Read dest');
    const noneRoot = await createPage(ctx, M, WS_A, 'None root');
    const openRoot = await createPage(ctx, M, WS_A, 'Open root');
    expect([target.id, readDest.id, noneRoot.id, openRoot.id]).toEqual([P_G, P_C, P_O, P_R]);

    const intoRead = await api(ctx, B, 'PATCH', `/v1/pages/${target.id}`, {
      parentId: readDest.id,
    });
    expect(intoRead.status).toBe(403);
    expect(intoRead.json).toEqual(FORBIDDEN_BODY);

    const intoNone = await api(ctx, B, 'PATCH', `/v1/pages/${target.id}`, {
      parentId: noneRoot.id,
    });
    expect(intoNone.status).toBe(403);

    const intoOpen = await api(ctx, B, 'PATCH', `/v1/pages/${target.id}`, {
      parentId: openRoot.id,
    });
    expect(intoOpen.status).toBe(200);

    const createIntoRead = await api(ctx, B, 'POST', pagesPath(WS_A), {
      title: 'no',
      parentId: readDest.id,
    });
    expect(createIntoRead.status).toBe(403);

    const bypassCtx = await startServer({
      fixedIds: [P_R, P_C, P_G],
      grants: [
        { workspaceId: WS_A, pageId: P_R, userId: B, level: 'none' },
        { workspaceId: WS_A, pageId: P_C, userId: B, level: 'edit' },
      ],
    });
    const deniedRoot = await createPage(bypassCtx, M, WS_A, 'Denied root');
    const editChild = await createPage(bypassCtx, M, WS_A, 'Edit child under none', deniedRoot.id);
    expect(editChild.id).toBe(P_C);
    expect(editChild.parentId).toBe(deniedRoot.id);
    expect(deniedRoot.id).toBe(P_R);

    const createBypass = await api(ctx, B, 'POST', pagesPath(WS_A), { title: 'placeholder' });
    expect(createBypass.status).toBe(201);
    const createUnderEditChild = await api(bypassCtx, B, 'POST', pagesPath(WS_A), {
      title: 'bypass attempt',
      parentId: editChild.id,
    });
    expect(createUnderEditChild.status).toBe(403);
    expect(createUnderEditChild.json).toEqual(FORBIDDEN_BODY);

    const targetInOpen = await createPage(bypassCtx, M, WS_A, 'Open target');
    const moveBypass = await api(bypassCtx, B, 'PATCH', `/v1/pages/${targetInOpen.id}`, {
      parentId: editChild.id,
    });
    expect(moveBypass.status).toBe(403);
    const renameEditChild = await api(bypassCtx, B, 'PATCH', `/v1/pages/${editChild.id}`, {
      title: 'rename ok',
    });
    expect(renameEditChild.status).toBe(200);
  });
});

describe('(e) PUT grant lifecycle, non-manager denial, immediate effect, and direct store API', () => {
  it('allows manager PUT and applies downgrades/upgrades on the very next request without caches', async () => {
    const ctx = await startServer({
      fixedIds: [P_R, P_C, P_G, P_L],
    });
    const R = await createPage(ctx, M, WS_A, 'R');
    const P = await createPage(ctx, M, WS_A, 'Managed target', R.id);
    await createPage(ctx, M, WS_A, 'Child of P', P.id);
    const L = await createPage(ctx, M, WS_A, 'Leaf L', R.id);

    // Default member fallback is manage: B is a manager until granted an explicit lower level.
    const beforeDowngradePut = await putGrant(ctx, B, WS_A, P.id, B, 'edit');
    expect(beforeDowngradePut.status).toBe(200);

    const editOnlyPut = await putGrant(ctx, B, WS_A, P.id, B, 'read');
    expect(editOnlyPut.status).toBe(403);
    expect(editOnlyPut.json).toEqual(FORBIDDEN_BODY);

    const downgrade = await putGrant(ctx, M, WS_A, P.id, B, 'read');
    expect(downgrade.status).toBe(200);
    expect(downgrade.headers.get('cache-control')).toBe('no-store');
    const downgradeBody = downgrade.json as Record<string, unknown>;
    expect(Object.keys(downgradeBody).sort()).toEqual(['level', 'pageId', 'userId']);
    expect(downgradeBody).toEqual({ pageId: P.id, userId: B, level: 'read' });

    const patchAfterDowngrade = await api(ctx, B, 'PATCH', `/v1/pages/${P.id}`, { title: 'no' });
    expect(patchAfterDowngrade.status).toBe(403);
    expect(await listIds(ctx, B, WS_A)).toContain(P.id);

    const toEdit = await putGrant(ctx, M, WS_A, P.id, B, 'edit');
    expect(toEdit.status).toBe(200);
    expect((await api(ctx, B, 'PATCH', `/v1/pages/${P.id}`, { title: 'yes' })).status).toBe(200);
    const editDeleteDenied = await api(ctx, B, 'DELETE', `/v1/pages/${P.id}`);
    expect(editDeleteDenied.status).toBe(403);
    expect(editDeleteDenied.json).toEqual(FORBIDDEN_BODY);

    const toManage = await putGrant(ctx, M, WS_A, P.id, B, 'manage');
    expect(toManage.status).toBe(200);

    const bPutNonMemberTarget = await putGrant(ctx, B, WS_A, P.id, C, 'edit');
    expect(bPutNonMemberTarget.status).toBe(400);

    const bSelfDowngrade = await putGrant(ctx, B, WS_A, P.id, B, 'comment');
    expect(bSelfDowngrade.status).toBe(200);
    expect(bSelfDowngrade.json).toEqual({ pageId: P.id, userId: B, level: 'comment' });
    expect((await putGrant(ctx, B, WS_A, P.id, M, 'edit')).status).toBe(403);
    expect(
      (await api(ctx, B, 'PATCH', `/v1/pages/${P.id}`, { title: 'comment cannot edit' })).status,
    ).toBe(403);

    const resetB = await putGrant(ctx, M, WS_A, P.id, B, 'manage');
    expect(resetB.status).toBe(200);
    const delNonLeaf = await api(ctx, B, 'DELETE', `/v1/pages/${P.id}`);
    expect(delNonLeaf.status).toBe(409);
    expect(errorCode(delNonLeaf)).toBe('page_has_children');

    const leafManage = await putGrant(ctx, M, WS_A, L.id, B, 'manage');
    expect(leafManage.status).toBe(200);
    expect((await api(ctx, B, 'DELETE', `/v1/pages/${L.id}`)).status).toBe(204);

    const leaf2 = await createPage(ctx, M, WS_A, 'Leaf2');
    await putGrant(ctx, M, WS_A, leaf2.id, B, 'edit');
    expect((await api(ctx, B, 'PATCH', `/v1/pages/${leaf2.id}`, { title: 'e' })).status).toBe(200);
    await putGrant(ctx, M, WS_A, leaf2.id, B, 'none');
    expect((await api(ctx, B, 'PATCH', `/v1/pages/${leaf2.id}`, { title: 'e2' })).status).toBe(403);
    expect(await listIds(ctx, B, WS_A)).not.toContain(leaf2.id);

    await putGrant(ctx, M, WS_A, leaf2.id, B, 'manage');
    expect(await listIds(ctx, B, WS_A)).toContain(leaf2.id);
    const selfRevoke = await putGrant(ctx, B, WS_A, leaf2.id, B, 'none');
    expect(selfRevoke.status).toBe(200);
    expect(
      (await api(ctx, B, 'PATCH', `/v1/pages/${leaf2.id}`, { title: 'after revoke' })).status,
    ).toBe(403);
    expect((await putGrant(ctx, B, WS_A, leaf2.id, B, 'manage')).status).toBe(403);
    expect(await listIds(ctx, B, WS_A)).not.toContain(leaf2.id);
  });

  it('non-manager PUT never mutates access for target, and non-member target/missing page never write', async () => {
    const ctx = await startServer({
      fixedIds: [P_R, P_C],
      grants: [{ workspaceId: WS_A, pageId: P_R, userId: B, level: 'edit' }],
    });
    const R = await createPage(ctx, M, WS_A, 'R');
    const P = await createPage(ctx, M, WS_A, 'P', R.id);

    const nonManagerPut = await putGrant(ctx, B, WS_A, R.id, C, 'manage');
    expect(nonManagerPut.status).toBe(403);
    expect(nonManagerPut.json).toEqual(FORBIDDEN_BODY);
    expect(
      (await api(ctx, B, 'PATCH', `/v1/pages/${R.id}`, { title: 'still edit ok' })).status,
    ).toBe(200);

    const nonMemberTarget = await putGrant(ctx, M, WS_A, P.id, C, 'read');
    expect(nonMemberTarget.status).toBe(400);
    expect(errorCode(nonMemberTarget)).toBe('invalid_body');

    const missingTargetUser = await putGrant(ctx, M, WS_A, P.id, MISSING_USER, 'edit');
    expect(missingTargetUser.status).toBe(400);
    expect(errorCode(missingTargetUser)).toBe('invalid_body');

    const missingPage = await putGrant(ctx, M, WS_A, MISSING_PAGE, B, 'edit');
    expect(missingPage.status).toBe(404);
    expect(errorCode(missingPage)).toBe('page_not_found');

    const crossWsPage = await createPage(ctx, C, WS_B, 'B workspace page');
    const wrongWsOnPage = await putGrant(ctx, M, WS_A, crossWsPage.id, B, 'edit');
    expect(wrongWsOnPage.status).toBe(404);
    expect(errorCode(wrongWsOnPage)).toBe('page_not_found');
  });

  it('exposes putPageGrant directly on store with NotNoteError codes and runtime level guards', async () => {
    const ctx = await startServer({ fixedIds: [P_R] });
    const R = await createPage(ctx, M, WS_A, 'R');

    const ok = await directPutGrant(ctx.store, M, WS_A, R.id, B, 'read');
    expect(ok).toEqual({ pageId: R.id, userId: B, level: 'read' });

    expect(await rejectionCode(directPutGrant(ctx.store, C, WS_A, R.id, B, 'read'))).toBe(
      'forbidden',
    );
    expect(await rejectionCode(directPutGrant(ctx.store, B, WS_A, R.id, B, 'edit'))).toBe(
      'forbidden',
    );
    expect(await rejectionCode(directPutGrant(ctx.store, M, WS_A, R.id, C, 'read'))).toBe(
      'invalid_body',
    );
    expect(await rejectionCode(directPutGrant(ctx.store, M, WS_A, MISSING_PAGE, B, 'read'))).toBe(
      'page_not_found',
    );
    expect(await rejectionCode(directPutGrant(ctx.store, M, 'bad-ws', R.id, B, 'read'))).toBe(
      'invalid_workspace_id',
    );
    expect(await rejectionCode(directPutGrant(ctx.store, M, WS_A, 'bad-page', B, 'read'))).toBe(
      'invalid_page_id',
    );
    expect(await rejectionCode(directPutGrant(ctx.store, M, WS_A, R.id, 'bad-user', 'read'))).toBe(
      'invalid_body',
    );

    if (ctx.store.putPageGrant === undefined) {
      throw new Error('expected putPageGrant');
    }
    const badLevels: unknown[] = ['owner', 'READ', '', null, undefined, 7, true, ['none'], {}];
    for (const bad of badLevels) {
      await expect(
        Reflect.apply(ctx.store.putPageGrant, ctx.store, [M, WS_A, R.id, B, bad]),
      ).rejects.toMatchObject({ code: 'invalid_body' });
    }
    expect(await directPutGrant(ctx.store, M, WS_A, R.id, B, 'read')).toEqual({
      pageId: R.id,
      userId: B,
      level: 'read',
    });
  });

  it('validates seed grants fail-fast and cascades in-memory grants on page delete', async () => {
    const badSeedGrants: unknown = [{ workspaceId: WS_A, pageId: P_R, userId: B, level: 'owner' }];
    expect(() =>
      createInMemoryWorkspacePageStore({
        grants: badSeedGrants as InMemoryStoreOptions['grants'],
      }),
    ).toThrow(NotNoteError);
    expect(() =>
      createInMemoryWorkspacePageStore({
        grants: [{ workspaceId: 'bad', pageId: P_R, userId: B, level: 'read' }],
      }),
    ).toThrow(NotNoteError);
    expect(() =>
      createInMemoryWorkspacePageStore({
        grants: [{ workspaceId: WS_A, pageId: 'bad', userId: B, level: 'read' }],
      }),
    ).toThrow(NotNoteError);

    const ctx = await startServer({
      fixedIds: [P_L],
      grants: [{ workspaceId: WS_A, pageId: P_L, userId: B, level: 'edit' }],
    });
    const L = await createPage(ctx, M, WS_A, 'Cascade leaf');
    expect(L.id).toBe(P_L);
    await directPutGrant(ctx.store, M, WS_A, L.id, B, 'manage');
    expect((await api(ctx, B, 'DELETE', `/v1/pages/${L.id}`)).status).toBe(204);
  });
});

describe('PUT before-DB validation, routing, auth, body, and path matrix', () => {
  it('rejects bad bearer tokens with 401 before store and wrong methods with 405 allow PUT', async () => {
    const inner = createInMemoryWorkspacePageStore({
      workspaces: [{ id: WS_A, name: 'A', slug: 'a', memberIds: [M] }],
    });
    const { store, calls } = spyStore(inner);
    const ctx = await startServer({ store });
    const path = grantsPath(WS_A, P_R, B);

    for (const header of [
      undefined,
      'Bearer wrong',
      'Bearer STUB:alice',
      'Basic abc',
      'Bearer stub:',
    ]) {
      const res = await api(
        ctx,
        undefined,
        'PUT',
        path,
        { level: 'read' },
        header === undefined ? {} : { authorization: header },
      );
      expect(res.status).toBe(401);
      expect(errorCode(res)).toBe('invalid_token');
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      expect(res.headers.get('connection')).toBe('close');
    }
    expect(calls()).toBe(0);

    for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
      const res = await api(ctx, M, method, path, method === 'GET' ? undefined : { level: 'read' });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('PUT');
      expect(errorCode(res)).toBe('method_not_allowed');
    }
    expect((await api(ctx, undefined, 'GET', path)).status).toBe(401);
    const optionsNoCors = await api(ctx, undefined, 'OPTIONS', path);
    expect(optionsNoCors.status).toBe(405);
    expect(optionsNoCors.headers.get('allow')).toBe('PUT');
    expect(calls()).toBe(0);
  });

  it('rejects invalid level, invalid JSON, oversize body, and bad path UUIDs before store', async () => {
    const inner = createInMemoryWorkspacePageStore({
      workspaces: [{ id: WS_A, name: 'A', slug: 'a', memberIds: [M] }],
    });
    const { store, calls } = spyStore(inner);
    const ctx = await startServer({ store });
    const path = grantsPath(WS_A, P_R, B);

    const badLevels: unknown[] = [
      { level: 'owner' },
      { level: 'READ' },
      { level: '' },
      { level: null },
      { level: 3 },
      { level: true },
      { level: ['none'] },
      { level: {} },
      {},
    ];
    for (const body of badLevels) {
      const res = await api(ctx, M, 'PUT', path, body);
      expect(res.status).toBe(400);
      expect(errorCode(res)).toBe('invalid_body');
    }

    const badLevelNonMember = await api(ctx, C, 'PUT', path, { level: 'owner' });
    expect(badLevelNonMember.status).toBe(400);
    expect(errorCode(badLevelNonMember)).toBe('invalid_body');

    const badLevelMissingWs = await api(ctx, M, 'PUT', grantsPath(MISSING_WS, P_R, B), {
      level: 'bogus',
    });
    expect(badLevelMissingWs.status).toBe(400);

    for (const raw of ['{bad', '', '[]', 'null', '42', '"str"']) {
      const res = await api(ctx, M, 'PUT', path, raw, { 'content-type': 'application/json' });
      expect(res.status).toBe(400);
      expect(errorCode(res)).toBe('invalid_json');
    }

    const big = await api(ctx, M, 'PUT', path, { level: 'read', pad: 'x'.repeat(1_048_576 + 16) });
    expect(big.status).toBe(413);
    expect(errorCode(big)).toBe('payload_too_large');
    expect(big.headers.get('connection')).toBe('close');

    const badWs = await putGrant(ctx, M, 'not-a-uuid', P_R, B, 'read');
    expect(badWs.status).toBe(400);
    expect(errorCode(badWs)).toBe('invalid_workspace_id');
    const badPage = await putGrant(ctx, M, WS_A, 'not-a-uuid', B, 'read');
    expect(badPage.status).toBe(400);
    expect(errorCode(badPage)).toBe('invalid_page_id');
    const badUser = await putGrant(ctx, M, WS_A, P_R, 'not-a-uuid', 'read');
    expect(badUser.status).toBe(400);
    expect(errorCode(badUser)).toBe('invalid_body');
    const badEnc = await api(ctx, M, 'PUT', `/v1/workspaces/%ZZ/pages/${P_R}/grants/${B}`, {
      level: 'read',
    });
    expect(badEnc.status).toBe(400);
    expect(calls()).toBe(0);
  });

  it('404s unknown subpaths with empty body, handles non-member callers with 403, missing pages 404, ignores forged keys, and works with 6-method fakes', async () => {
    const ctx = await startServer({ fixedIds: [P_R, P_C, P_G] });
    const p1 = await createPage(ctx, M, WS_A, 'P1');
    const p2 = await createPage(ctx, M, WS_A, 'P2');
    const otherRoot = await createPage(ctx, M, WS_A, 'Other');

    for (const suffix of ['/grants', '/grants/', `/grants/${B}/extra`]) {
      const path = `/v1/workspaces/${WS_A}/pages/${p1.id}${suffix}`;
      const authed = await api(ctx, M, 'PUT', path, { level: 'read' });
      expect(authed.status).toBe(404);
      expect(authed.text).toBe('');
      const unauthed = await api(ctx, undefined, 'GET', path);
      expect(unauthed.status).toBe(404);
      expect(unauthed.text).toBe('');
    }

    const nonMemberCaller = await putGrant(ctx, C, WS_A, p1.id, B, 'read');
    expect(nonMemberCaller.status).toBe(403);
    expect(nonMemberCaller.json).toEqual(FORBIDDEN_BODY);

    const missingWsCaller = await putGrant(ctx, M, MISSING_WS, p1.id, B, 'read');
    expect(missingWsCaller.status).toBe(403);
    expect(missingWsCaller.json).toEqual(FORBIDDEN_BODY);

    const forged = await api(ctx, M, 'PUT', grantsPath(WS_A, p1.id, B), {
      level: 'read',
      pageId: p2.id,
      userId: M,
      workspaceId: WS_B,
    });
    expect(forged.status).toBe(200);
    expect(forged.json).toEqual({ pageId: p1.id, userId: B, level: 'read' });
    expect((await api(ctx, B, 'PATCH', `/v1/pages/${p1.id}`, { title: 'x' })).status).toBe(403);
    expect((await api(ctx, B, 'PATCH', `/v1/pages/${p2.id}`, { title: 'x' })).status).toBe(200);
    expect((await api(ctx, B, 'PATCH', `/v1/pages/${otherRoot.id}`, { title: 'x' })).status).toBe(
      200,
    );

    const sixMethodInner = createInMemoryWorkspacePageStore();
    const sixOnly: WorkspacePageStore = {
      listWorkspaces: (u) => sixMethodInner.listWorkspaces(u),
      createWorkspace: (u, i: CreateWorkspaceInput) => sixMethodInner.createWorkspace(u, i),
      listPages: (u, w) => sixMethodInner.listPages(u, w),
      createPage: (u, w, i: CreatePageInput) => sixMethodInner.createPage(u, w, i),
      updatePage: (u, p, patch: UpdatePageInput) => sixMethodInner.updatePage(u, p, patch),
      deletePage: (u, p) => sixMethodInner.deletePage(u, p),
    };
    const fakeCtx = await startServer({ store: sixOnly });
    const res = await putGrant(fakeCtx, M, WS_A, p1.id, B, 'read');
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('page_not_found');
  });

  it('survives non-member C with pre-seeded leftover grants in WS_A (membership beats grants) and stale non-member memberships', async () => {
    const ctx = await startServer({
      fixedIds: [P_R, P_C],
      grants: [{ workspaceId: WS_A, pageId: P_C, userId: C, level: 'manage' }],
    });
    const secretR = await createPage(ctx, M, WS_A, 'SecretAlphaRootXYZ');
    const secretC = await createPage(ctx, M, WS_A, 'SecretAlphaChildABC', secretR.id);
    expect(secretC.id).toBe(P_C);

    const cList = await api(ctx, C, 'GET', pagesPath(WS_A));
    expect(cList.status).toBe(404);
    expect(errorCode(cList)).toBe('workspace_not_found');
    expect(cList.text).not.toContain('SecretAlpha');

    expect((await api(ctx, C, 'POST', pagesPath(WS_A), { title: 'x' })).status).toBe(404);
    const cPatch = await api(ctx, C, 'PATCH', `/v1/pages/${secretC.id}`, { title: 'stolen' });
    expect(cPatch.status).toBe(404);
    expect(errorCode(cPatch)).toBe('page_not_found');
    const cDelete = await api(ctx, C, 'DELETE', `/v1/pages/${secretC.id}`);
    expect(cDelete.status).toBe(404);
    const cPut = await putGrant(ctx, C, WS_A, secretC.id, B, 'edit');
    expect(cPut.status).toBe(403);
    expect(cPut.json).toEqual(FORBIDDEN_BODY);

    const mList = await listPagesRaw(ctx, M, WS_A);
    expect(mList.find((p) => p.id === secretC.id)).toMatchObject({
      title: 'SecretAlphaChildABC',
      parentId: secretR.id,
    });

    const removedMemberCtx = await startServer({
      membersA: [M],
      fixedIds: [P_R, P_C],
      grants: [{ workspaceId: WS_A, pageId: P_C, userId: B, level: 'manage' }],
    });
    const r2 = await createPage(removedMemberCtx, M, WS_A, 'OwnerRoot');
    const c2 = await createPage(removedMemberCtx, M, WS_A, 'OwnerChild', r2.id);
    expect(c2.id).toBe(P_C);
    expect((await api(ctx, B, 'GET', pagesPath(WS_A))).status).toBe(200);
    expect((await api(removedMemberCtx, B, 'GET', pagesPath(WS_A))).status).toBe(404);
    expect(
      (await api(removedMemberCtx, B, 'PATCH', `/v1/pages/${c2.id}`, { title: 'x' })).status,
    ).toBe(404);
    expect((await api(removedMemberCtx, B, 'DELETE', `/v1/pages/${c2.id}`)).status).toBe(404);
    expect((await putGrant(removedMemberCtx, B, WS_A, c2.id, B, 'edit')).status).toBe(403);
  });
});

describe('PUT CORS and case normalization', () => {
  it('handles CORS preflight for PUT and sets allow-origin/vary headers without store calls', async () => {
    const inner = createInMemoryWorkspacePageStore({
      workspaces: [{ id: WS_A, name: 'A', slug: 'a', memberIds: [M] }],
    });
    const { store, calls } = spyStore(inner);
    const ctx = await startServer({ store, corsOrigin: ORIGIN });
    const path = grantsPath(WS_A, P_R, B);

    const preflight = await api(ctx, undefined, 'OPTIONS', path, undefined, {
      origin: ORIGIN,
      'access-control-request-method': 'PUT',
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toBe('PUT');
    expect(preflight.headers.get('content-length')).toBe('0');
    expect(calls()).toBe(0);

    const badPreflight = await api(ctx, undefined, 'OPTIONS', path, undefined, {
      origin: ORIGIN,
      'access-control-request-method': 'GET',
    });
    expect(badPreflight.status).toBe(405);
    expect(badPreflight.headers.get('allow')).toBe('PUT');
    expect(calls()).toBe(0);

    const innerStore = createInMemoryWorkspacePageStore({
      now: makeClock(),
      workspaces: [{ id: WS_A, name: 'A', slug: 'a', memberIds: [M] }],
    });
    const realR = await innerStore.createPage(M, WS_A, { title: 'CORS page' });
    const corsCtx = await startServer({
      store: innerStore,
      corsOrigin: ORIGIN,
    });
    const realPut = await api(
      corsCtx,
      M,
      'PUT',
      grantsPath(WS_A, realR.id, resolveStubUserId(M)),
      { level: 'edit' },
      { origin: ORIGIN },
    );
    expect(realPut.status).toBe(200);
    expect(realPut.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(realPut.headers.get('vary')).toBe('Origin');
  });

  it('normalizes mixed-case UUID path params and bearer subject to canonical lowercase response keys', async () => {
    const targetLower = 'abcdefab-1234-4abc-8def-abcdefabcdef';
    const targetMixed = 'AbCdEfAb-1234-4AbC-8DeF-AbCdEfAbCdEf';
    const ctx = await startServer({ fixedIds: [P_R], membersA: [M, targetLower] });
    const R = await createPage(ctx, M, WS_A, 'Case page');

    const upper = (s: string) => s.toUpperCase();
    const res = await api(ctx, upper(M), 'PUT', grantsPath(upper(WS_A), upper(R.id), targetMixed), {
      level: 'none',
    });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ pageId: R.id, userId: targetLower, level: 'none' });

    const blockedPatch = await api(ctx, targetMixed, 'PATCH', `/v1/pages/${R.id}`, {
      title: 'blocked',
    });
    expect(blockedPatch.status).toBe(403);
    expect(await listIds(ctx, targetMixed, WS_A)).toEqual([]);

    // Grant on target never affects another member M (multi-user isolation).
    expect(
      (await api(ctx, M, 'PATCH', `/v1/pages/${R.id}`, { title: 'M still edits' })).status,
    ).toBe(200);
  });
});
