import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  createPostgresWorkspacePageStore,
  INSERT_MEMBER_IF_ABSENT_SQL,
  LIST_MEMBERS_SQL,
  MEMBER_CREATED_AT_SQL,
  MEMBERSHIP_SQL,
  PROVISION_USER_SQL,
} from '../src/postgres-store';
import type { AddMemberResult, MemberDto } from '../src/repository';
import { createApiServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type MemberBody = { members: MemberDto[] };

const servers: Server[] = [];
const BASE_MS = Date.parse('2026-03-01T00:00:00.000Z');

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    if (server.listening) {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  }
});

function makeClock(): () => Date {
  let tick = 0;
  return () => {
    const value = new Date(BASE_MS + tick * 1_000);
    tick += 1;
    return value;
  };
}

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
  token?: string,
  body?: unknown,
): Promise<Res> {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers['authorization'] = token;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const sendBody = method !== 'GET' && method !== 'HEAD' ? payload : undefined;
  const res = await fetch(base + path, {
    method,
    headers,
    ...(sendBody === undefined ? {} : { body: sendBody }),
  });
  const text = await res.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: res.status, headers: res.headers, text, json };
}

const bearer = (userId: string) => `Bearer stub:${userId}`;
const membersPath = (wsId: string) => `/v1/workspaces/${wsId}/members`;
const codeOf = (json: unknown) => (json as { error?: { code?: string } }).error?.code;
const memberList = (json: unknown) => (json as MemberBody).members;

function expectIso(value: string): void {
  expect(new Date(value).toISOString()).toBe(value);
}

function expectMemberShape(item: unknown): void {
  expect(typeof item).toBe('object');
  expect(item).not.toBeNull();
  expect(Object.keys(item as object)).toEqual(['userId', 'createdAt']);
  expect(Object.keys(item as object).sort()).toEqual(['createdAt', 'userId']);
}

async function createWorkspaceAs(base: string, token: string): Promise<string> {
  const res = await api(base, 'POST', '/v1/workspaces', token, {
    name: 'Team Space',
    slug: `ws-${randomUUID()}`,
  });
  expect(res.status).toBe(201);
  return (res.json as { id: string }).id.toLowerCase();
}

async function expectStoreError(pr: Promise<unknown>, code: string): Promise<void> {
  await expect(pr).rejects.toMatchObject({ code });
}

it('maps UUID stub subjects 1-to-1 for auth headers', () => {
  const a = randomUUID();
  expect(resolveStubUserId(a)).toBe(a);
  expect(resolveStubUserId(a.toUpperCase())).toBe(a);
});

it('GET lists creator with exact keys and ISO createdAt; seeded members get workspace createdAt', async () => {
  const a = randomUUID();
  const tokA = bearer(a);
  const base = await start({ store: createInMemoryWorkspacePageStore({ now: makeClock() }) });
  const wsId = await createWorkspaceAs(base, tokA);

  const res = await api(base, 'GET', membersPath(wsId), tokA);
  expect(res.status).toBe(200);
  expect(Object.keys(res.json as object)).toEqual(['members']);
  const members = memberList(res.json);
  expect(members.length).toBe(1);
  expectMemberShape(members[0]);
  expect(members[0]?.userId).toBe(a);
  expect(typeof members[0]?.createdAt).toBe('string');
  if (members[0] !== undefined) expectIso(members[0].createdAt);

  const seedWsId = randomUUID();
  const seededStore = createInMemoryWorkspacePageStore({
    now: makeClock(),
    workspaces: [
      { id: seedWsId, name: 'Seeded', slug: `seed-${seedWsId.slice(0, 8)}`, memberIds: [a] },
    ],
  });
  const seededBase = await start({ store: seededStore });
  const seededRes = await api(seededBase, 'GET', membersPath(seedWsId), tokA);
  expect(seededRes.status).toBe(200);
  const seededList = memberList(seededRes.json);
  expect(seededList.length).toBe(1);
  expect(seededList[0]?.userId).toBe(a);
  const workspaces = await seededStore.listWorkspaces(a);
  expect(seededList[0]?.createdAt).toBe(workspaces[0]?.createdAt);
});

it('POST adds B idempotently, grants pages and workspace visibility, keeps original createdAt', async () => {
  const a = randomUUID();
  const b = randomUUID();
  const e = randomUUID();
  const tokA = bearer(a);
  const tokB = bearer(b);
  const store = createInMemoryWorkspacePageStore({ now: makeClock() });
  const base = await start({ store });
  const wsId = await createWorkspaceAs(base, tokA);

  const pageRes = await api(base, 'POST', `/v1/workspaces/${wsId}/pages`, tokA, {
    title: 'Shared roadmap',
  });
  expect(pageRes.status).toBe(201);

  const added = await api(base, 'POST', membersPath(wsId), tokA, { userId: b.toUpperCase() });
  expect(added.status).toBe(201);
  expect(Object.keys(added.json as object)).toEqual(['userId', 'created', 'createdAt']);
  expect(Object.keys(added.json as object).sort()).toEqual(['created', 'createdAt', 'userId']);
  const addedBody = added.json as AddMemberResult;
  expect(addedBody.userId).toBe(b);
  expect(addedBody.created).toBe(true);
  expectIso(addedBody.createdAt);

  const bPages = await api(base, 'GET', `/v1/workspaces/${wsId}/pages`, tokB);
  expect(bPages.status).toBe(200);
  expect((bPages.json as { title: string }[]).map((p) => p.title)).toContain('Shared roadmap');
  expect((await store.listWorkspaces(b)).map((w) => w.id)).toContain(wsId);

  const repeated = await api(base, 'POST', membersPath(wsId), tokA, { userId: b });
  expect(repeated.status).toBe(200);
  expect(repeated.json).toEqual({ userId: b, created: false, createdAt: addedBody.createdAt });

  const addedE = await api(base, 'POST', membersPath(wsId), tokA, { userId: e });
  expect(addedE.status).toBe(201);

  const listed = await api(base, 'GET', membersPath(wsId), tokA);
  expect(listed.status).toBe(200);
  const members = memberList(listed.json);
  expect(members.map((m) => m.userId)).toEqual([a, b, e]);
  for (const m of members) expectMemberShape(m);
  expect(members.filter((m) => m.userId === b).length).toBe(1);
  expect(members[1]?.createdAt).toBe(addedBody.createdAt);

  const bListMembers = await api(base, 'GET', membersPath(wsId), tokB);
  expect(bListMembers.status).toBe(200);
  expect(memberList(bListMembers.json).map((m) => m.userId)).toEqual([a, b, e]);
});

it('denies non-members with 404 workspace_not_found and never adds target', async () => {
  const a = randomUUID();
  const c = randomUUID();
  const d = randomUUID();
  const tokA = bearer(a);
  const tokC = bearer(c);
  const base = await start({ store: createInMemoryWorkspacePageStore({ now: makeClock() }) });
  const wsA = await createWorkspaceAs(base, tokA);
  const wsC = await createWorkspaceAs(base, tokC);

  const getDenied = await api(base, 'GET', membersPath(wsA), tokC);
  expect(getDenied.status).toBe(404);
  expect(codeOf(getDenied.json)).toBe('workspace_not_found');
  expect(getDenied.text).not.toContain(a);

  const postDenied = await api(base, 'POST', membersPath(wsA), tokC, { userId: d });
  expect(postDenied.status).toBe(404);
  expect(codeOf(postDenied.json)).toBe('workspace_not_found');

  const stillA = await api(base, 'GET', membersPath(wsA), tokA);
  expect(stillA.status).toBe(200);
  expect(memberList(stillA.json).map((m) => m.userId)).toEqual([a]);

  expect((await api(base, 'GET', membersPath(wsC), tokA)).status).toBe(404);
  expect((await api(base, 'POST', membersPath(wsC), tokA, { userId: d })).status).toBe(404);
});

it('rejects invalid bodies with 400 invalid_body, bad workspace id, missing auth, and wrong methods', async () => {
  const a = randomUUID();
  const b = randomUUID();
  const tokA = bearer(a);
  const base = await start({
    store: createInMemoryWorkspacePageStore({ now: makeClock() }),
    corsOrigin: 'https://app.example.test',
  });
  const wsId = await createWorkspaceAs(base, tokA);
  const path = membersPath(wsId);

  const invalidBodies: unknown[] = [
    {},
    { userId: 'not-a-uuid' },
    { userId: '' },
    { userId: 123 },
    { userId: null },
    { userId: b, extra: true },
    { userId: b, role: 'owner' },
    { UserId: b },
  ];
  for (const body of invalidBodies) {
    const res = await api(base, 'POST', path, tokA, body);
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect(codeOf(res.json)).toBe('invalid_body');
  }
  for (const rawText of ['', '[]', 'null', '"text"', '{broken']) {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { authorization: tokA, 'content-type': 'application/json' },
      body: rawText,
    });
    expect(res.status).toBe(400);
    await res.text();
  }

  const afterInvalid = await api(base, 'GET', path, tokA);
  expect(memberList(afterInvalid.json).map((m) => m.userId)).toEqual([a]);

  const badWsGet = await api(base, 'GET', membersPath('not-a-uuid'), tokA);
  expect(badWsGet.status).toBe(400);
  expect(codeOf(badWsGet.json)).toBe('invalid_workspace_id');
  const badWsPost = await api(base, 'POST', membersPath('not-a-uuid'), tokA, { userId: b });
  expect(badWsPost.status).toBe(400);
  expect(codeOf(badWsPost.json)).toBe('invalid_workspace_id');

  for (const tok of [undefined, 'Bearer nope', 'Basic abc']) {
    const g = await api(base, 'GET', path, tok);
    expect(g.status).toBe(401);
    expect(codeOf(g.json)).toBe('invalid_token');
    if (tok === undefined) expect(g.headers.get('www-authenticate')).toBe('Bearer');
    const p = await api(base, 'POST', path, tok, { userId: b });
    expect(p.status).toBe(401);
    expect(codeOf(p.json)).toBe('invalid_token');
  }

  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    const res = await api(base, method, path, tokA, { userId: b });
    expect(res.status).toBe(405);
    expect(codeOf(res.json)).toBe('method_not_allowed');
    expect(res.headers.get('allow')).toBe('GET, POST');
  }

  const preflight = await fetch(base + path, {
    method: 'OPTIONS',
    headers: {
      origin: 'https://app.example.test',
      'access-control-request-method': 'POST',
    },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, POST');
  await preflight.text();

  expect((await api(base, 'GET', '/v1/health')).status).toBe(200);
});

it('in-memory store validates UUIDs and caller membership directly', async () => {
  const a = randomUUID();
  const b = randomUUID();
  const c = randomUUID();
  const store = createInMemoryWorkspacePageStore({ now: makeClock() });
  const ws = await store.createWorkspace(a, { name: 'Direct', slug: `d-${randomUUID()}` });

  await expectStoreError(store.listMembers!(a, 'bad-ws'), 'invalid_workspace_id');
  await expectStoreError(store.addMember!(a, 'bad-ws', b), 'invalid_workspace_id');
  await expectStoreError(store.addMember!(a, ws.id, 'bad-user'), 'invalid_body');
  await expectStoreError(store.listMembers!(c, ws.id), 'workspace_not_found');
  await expectStoreError(store.addMember!(c, ws.id, b), 'workspace_not_found');

  const listed = await store.listMembers!(a, ws.id.toUpperCase());
  expect(listed.map((m) => m.userId)).toEqual([a]);
  const direct = await store.addMember!(a, ws.id, b.toUpperCase());
  expect(direct).toMatchObject({ userId: b, created: true });
  expectIso(direct.createdAt);
});

it('Postgres store checks caller membership before provisioning users and is idempotent', async () => {
  const caller = randomUUID();
  const target = randomUUID();
  const wsId = randomUUID();
  const existingIso = '2026-03-05T06:07:08.000Z';

  function makeFakePools(isMember: boolean, conflictHasExisting: boolean) {
    const timeline: { source: 'tx' | 'admin'; sql: string; params: unknown[] }[] = [];
    const releases: (boolean | undefined)[] = [];
    const client = {
      query: async (
        sql: string,
        params: unknown[] = [],
      ): Promise<{ rows: Record<string, unknown>[] }> => {
        timeline.push({ source: 'tx', sql, params });
        if (sql === MEMBERSHIP_SQL) return { rows: isMember ? [{ ok: 1 }] : [] };
        if (sql === LIST_MEMBERS_SQL) {
          return {
            rows: [
              { user_id: target.toUpperCase(), created_at: existingIso },
              { user_id: caller, created_at: new Date(BASE_MS) },
            ],
          };
        }
        if (sql === INSERT_MEMBER_IF_ABSENT_SQL) {
          return conflictHasExisting
            ? { rows: [] }
            : { rows: [{ created_at: new Date(existingIso) }] };
        }
        if (sql === MEMBER_CREATED_AT_SQL) {
          return { rows: [{ created_at: new Date(existingIso) }] };
        }
        return { rows: [] };
      },
      release: (destroy?: boolean) => {
        releases.push(destroy);
      },
    };
    const pool = {
      connect: async () => client,
      query: async () => {
        throw new Error('pool.query must not be used');
      },
    } as unknown as Pool;
    const adminPool = {
      query: async (sql: string, params: unknown[] = []) => {
        timeline.push({ source: 'admin', sql, params });
        return { rows: [] };
      },
      connect: async () => {
        throw new Error('adminPool.connect must not be used');
      },
    } as unknown as Pool;
    return { pool, adminPool, timeline, releases };
  }

  const nonMember = makeFakePools(false, false);
  const nonMemberStore = createPostgresWorkspacePageStore(nonMember);
  await expectStoreError(nonMemberStore.addMember!(caller, wsId, target), 'workspace_not_found');
  expect(nonMember.timeline.some((q) => q.sql === PROVISION_USER_SQL)).toBe(false);
  expect(nonMember.timeline.some((q) => q.sql === INSERT_MEMBER_IF_ABSENT_SQL)).toBe(false);
  expect(nonMember.timeline.map((q) => q.sql)).toEqual([
    'BEGIN',
    "SELECT set_config('app.workspace_id', $1, true)",
    MEMBERSHIP_SQL,
    'ROLLBACK',
  ]);
  expect(nonMember.releases).toEqual([false]);

  const creator = makeFakePools(true, false);
  const creatorStore = createPostgresWorkspacePageStore(creator);
  await expectStoreError(creatorStore.addMember!(caller, wsId, 'bad'), 'invalid_body');
  expect(creator.timeline).toEqual([]);

  const first = await creatorStore.addMember!(caller, wsId, target.toUpperCase());
  expect(first).toEqual({ userId: target, created: true, createdAt: existingIso });
  const kinds = creator.timeline.map((q) => `${q.source}:${q.sql}`);
  const firstMembershipIdx = kinds.indexOf(`tx:${MEMBERSHIP_SQL}`);
  const provisionIdx = kinds.indexOf(`admin:${PROVISION_USER_SQL}`);
  const insertIdx = kinds.indexOf(`tx:${INSERT_MEMBER_IF_ABSENT_SQL}`);
  expect(firstMembershipIdx).toBeGreaterThanOrEqual(0);
  expect(provisionIdx).toBeGreaterThan(firstMembershipIdx);
  expect(insertIdx).toBeGreaterThan(provisionIdx);
  const provisionCall = creator.timeline[provisionIdx];
  expect(provisionCall?.params).toEqual([target, `stub:${target}`, target]);
  expect(creator.timeline.some((q) => q.sql === MEMBER_CREATED_AT_SQL)).toBe(false);

  const repeat = makeFakePools(true, true);
  const repeatStore = createPostgresWorkspacePageStore(repeat);
  const second = await repeatStore.addMember!(caller, wsId, target);
  expect(second).toEqual({ userId: target, created: false, createdAt: existingIso });
  expect(repeat.timeline.some((q) => q.sql === MEMBER_CREATED_AT_SQL)).toBe(true);
  expect(repeat.timeline.at(-1)?.sql).toBe('COMMIT');

  const listed = await repeatStore.listMembers!(caller, wsId);
  expect(listed.map((m) => m.userId)).toEqual([target, caller]);
  expect(listed[1]?.createdAt).toBe(new Date(BASE_MS).toISOString());
});
