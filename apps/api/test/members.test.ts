import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import type { InMemoryStoreOptions } from '../src/in-memory-store';
import {
  ADD_MEMBER_SQL,
  createPostgresWorkspacePageStore,
  LIST_MEMBERS_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBER_BY_ID_SQL,
  MEMBERSHIP_SQL,
  RESTRICTED_MEMBER_SQL,
} from '../src/postgres-store';
import type { PageDto, WorkspaceDto, WorkspacePageStore } from '../src/repository';
import { createApiServer } from '../src/server';

const ALICE = resolveStubUserId('alice');
const BOB = resolveStubUserId('bob');
const CAROL = resolveStubUserId('carol');
const GHOST = resolveStubUserId('ghost');
const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const MISSING_WS = '99999999-9999-4999-8999-999999999999';
const PAGE = '33333333-3333-4333-8333-333333333333';
const OPEN_PAGE = '44444444-4444-4444-8444-444444444444';
const CORS_ORIGIN = 'https://app.example.test';
const T0 = Date.parse('2026-03-01T00:00:00.000Z');

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function start(store: WorkspacePageStore): Promise<string> {
  const server = createApiServer({ store, corsOrigin: CORS_ORIGIN });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP address');
  return `http://127.0.0.1:${address.port}`;
}

/** Each call is one second later, so the creation order is visible in `createdAt`. */
function tickingClock(): () => Date {
  let tick = 0;
  return () => new Date(T0 + 1_000 * tick++);
}

function seededStore(options: InMemoryStoreOptions = {}): WorkspacePageStore {
  return createInMemoryWorkspacePageStore({
    now: tickingClock(),
    workspaces: [
      { id: WS, name: 'Team', slug: 'team', memberIds: [ALICE] },
      { id: OTHER_WS, name: 'Other', slug: 'other', memberIds: [BOB] },
    ],
    ...options,
  });
}

async function api(
  url: string,
  user: string | undefined,
  method: string,
  path: string,
  body?: unknown,
) {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: user === undefined ? {} : { authorization: `Bearer stub:${user}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: response.status, headers: response.headers, json };
}

const membersPath = (workspaceId: string) => `/v1/workspaces/${workspaceId}/members`;

function errorCode(json: unknown): string {
  return (json as { error: { code: string } }).error.code;
}

async function memberIds(url: string, user: string, workspaceId: string): Promise<string[]> {
  const res = await api(url, user, 'GET', membersPath(workspaceId));
  expect(res.status).toBe(200);
  return (res.json as { members: { userId: string }[] }).members.map((m) => m.userId);
}

describe('workspace members over HTTP', () => {
  it('lists members ordered by createdAt and then userId with exact keys', async () => {
    const tied = [CAROL, ALICE].sort();
    const url = await start(
      seededStore({
        workspaces: [
          { id: WS, name: 'Team', slug: 'team', memberIds: [...tied].reverse() },
          { id: OTHER_WS, name: 'Other', slug: 'other', memberIds: [BOB] },
        ],
      }),
    );
    expect((await api(url, 'alice', 'POST', membersPath(WS), { userId: BOB })).status).toBe(201);

    const listed = await api(url, 'alice', 'GET', membersPath(WS));
    expect(listed.status).toBe(200);
    expect(listed.json).toEqual({
      members: [
        ...tied.map((id) => ({
          userId: id,
          displayName: id,
          createdAt: new Date(T0).toISOString(),
        })),
        { userId: BOB, displayName: BOB, createdAt: new Date(T0 + 2_000).toISOString() },
      ],
    });
  });

  it('adds an existing user once and returns the same member with 200 afterwards', async () => {
    const url = await start(seededStore());
    const added = await api(url, 'alice', 'POST', membersPath(WS), { userId: BOB.toUpperCase() });
    expect(added.status).toBe(201);
    expect(added.json).toEqual({
      userId: BOB,
      displayName: BOB,
      createdAt: new Date(T0 + 2_000).toISOString(),
    });

    const repeats = await Promise.all([
      api(url, 'alice', 'POST', membersPath(WS), { userId: BOB }),
      api(url, 'bob', 'POST', membersPath(WS), { userId: BOB }),
    ]);
    for (const repeat of repeats) {
      expect(repeat.status).toBe(200);
      expect(repeat.json).toEqual(added.json);
    }
    expect(await memberIds(url, 'bob', WS)).toEqual([ALICE, BOB]);
    expect(await memberIds(url, 'bob', OTHER_WS)).toEqual([BOB]);
  });

  it('answers 404 user_not_found for an unknown user and adds nobody', async () => {
    const url = await start(seededStore());
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await api(url, 'alice', 'POST', membersPath(WS), { userId: GHOST });
      expect(res.status).toBe(404);
      expect(errorCode(res.json)).toBe('user_not_found');
    }
    expect(await memberIds(url, 'alice', WS)).toEqual([ALICE]);
  });

  it('knows a user after a workspace was created, also after a slug conflict, and from the option', async () => {
    const url = await start(seededStore({ knownUserIds: [GHOST.toUpperCase()] }));
    const add = (userId: string) => api(url, 'alice', 'POST', membersPath(WS), { userId });
    expect((await add(GHOST)).status).toBe(201);

    // Reading is not enough: only creating a workspace makes a user known.
    expect((await api(url, 'carol', 'GET', '/v1/workspaces')).status).toBe(200);
    expect((await api(url, 'carol', 'POST', '/v1/workspaces', { name: 'x' })).status).toBe(400);
    expect((await add(CAROL)).status).toBe(404);
    const conflict = await api(url, 'carol', 'POST', '/v1/workspaces', { name: 'x', slug: 'team' });
    expect(conflict.status).toBe(409);
    expect((await add(CAROL)).status).toBe(201);

    const dave = resolveStubUserId('dave');
    const created = await api(url, 'dave', 'POST', '/v1/workspaces', { name: 'D', slug: 'dave' });
    expect(created.status).toBe(201);
    const workspace = created.json as WorkspaceDto;
    const own = await api(url, 'dave', 'GET', membersPath(workspace.id));
    expect(own.json).toEqual({
      members: [{ userId: dave, displayName: dave, createdAt: workspace.createdAt }],
    });
    expect((await add(dave)).status).toBe(201);
  });

  it('gives non-members and unknown workspaces the same 404 before looking at the body', async () => {
    const url = await start(seededStore());
    const denied = await api(url, 'bob', 'GET', membersPath(WS));
    expect(denied.status).toBe(404);
    expect(errorCode(denied.json)).toBe('workspace_not_found');

    for (const workspaceId of [WS, MISSING_WS]) {
      expect((await api(url, 'bob', 'GET', membersPath(workspaceId))).json).toEqual(denied.json);
      for (const body of [{ userId: ALICE }, { userId: BOB }, { userId: GHOST }, {}]) {
        const res = await api(url, 'bob', 'POST', membersPath(workspaceId), body);
        expect(res.status, JSON.stringify(body)).toBe(404);
        expect(res.json).toEqual(denied.json);
      }
    }
    expect(await memberIds(url, 'alice', WS)).toEqual([ALICE]);
  });

  it('rejects extra keys, missing keys, and invalid UUIDs with 400 invalid_body', async () => {
    const url = await start(seededStore());
    const invalid: unknown[] = [
      {},
      { userId: BOB, role: 'owner' },
      { user_id: BOB },
      { email: 'bob@example.test' },
      { userId: 'bob' },
      { userId: `${BOB} ` },
      { userId: '' },
      { userId: null },
      { userId: 42 },
      { userId: [BOB] },
    ];
    for (const body of invalid) {
      const res = await api(url, 'alice', 'POST', membersPath(WS), body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(errorCode(res.json)).toBe('invalid_body');
    }
    expect(await memberIds(url, 'alice', WS)).toEqual([ALICE]);
  });

  it('checks auth, workspace id, and method, and answers preflights', async () => {
    const url = await start(seededStore());
    for (const [method, body] of [['GET'], ['POST', { userId: BOB }]] as const) {
      const anonymous = await api(url, undefined, method, membersPath(WS), body);
      expect(anonymous.status).toBe(401);
      expect(errorCode(anonymous.json)).toBe('invalid_token');
      const badId = await api(url, 'alice', method, membersPath('bad'), body);
      expect(badId.status).toBe(400);
      expect(errorCode(badId.json)).toBe('invalid_workspace_id');
    }
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const wrong = await api(url, 'alice', method, membersPath(WS));
      expect(wrong.status).toBe(405);
      expect(errorCode(wrong.json)).toBe('method_not_allowed');
      expect(wrong.headers.get('allow')).toBe('GET, POST');
    }
    const preflight = await fetch(`${url}${membersPath(WS)}`, {
      method: 'OPTIONS',
      headers: { origin: CORS_ORIGIN, 'access-control-request-method': 'POST' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, POST');
  });

  it('gives a new member manage by default while a leftover none grant still denies', async () => {
    const url = await start(
      seededStore({
        pages: [
          { id: PAGE, workspaceId: WS, title: 'Private', kind: 'page' },
          { id: OPEN_PAGE, workspaceId: WS, title: 'Open', kind: 'page' },
        ],
        grants: [{ workspaceId: WS, pageId: PAGE, userId: BOB, level: 'none' }],
      }),
    );
    const pagesPath = `/v1/workspaces/${WS}/pages`;
    expect((await api(url, 'bob', 'GET', pagesPath)).status).toBe(404);
    expect((await api(url, 'alice', 'POST', membersPath(WS), { userId: BOB })).status).toBe(201);

    const pages = await api(url, 'bob', 'GET', pagesPath);
    expect((pages.json as PageDto[]).map((page) => page.id)).toEqual([OPEN_PAGE]);
    expect((await api(url, 'bob', 'GET', `${pagesPath}/${PAGE}/updates`)).status).toBe(404);
    expect((await api(url, 'bob', 'PATCH', `/v1/pages/${PAGE}`, { title: 'x' })).status).toBe(403);
    // Reading grants and deleting both need `manage`.
    expect((await api(url, 'bob', 'GET', `${pagesPath}/${OPEN_PAGE}/grants`)).status).toBe(200);
    expect((await api(url, 'bob', 'DELETE', `/v1/pages/${OPEN_PAGE}`)).status).toBe(204);
  });

  it('lets only members without restrictions add members', async () => {
    const url = await start(
      seededStore({
        workspaces: [{ id: WS, name: 'Team', slug: 'team', memberIds: [ALICE, BOB] }],
        pages: [{ id: PAGE, workspaceId: WS, title: 'Private', kind: 'page' }],
        knownUserIds: [CAROL],
      }),
    );
    const grant = (level: string) =>
      api(url, 'alice', 'PUT', `/v1/workspaces/${WS}/pages/${PAGE}/grants/${BOB}`, { level });
    for (const level of ['none', 'read', 'comment', 'edit']) {
      expect((await grant(level)).status).toBe(200);
      for (const userId of [CAROL, ALICE, GHOST]) {
        const res = await api(url, 'bob', 'POST', membersPath(WS), { userId });
        expect(res.status, level).toBe(403);
        expect(res.json).toEqual({ error: 'forbidden' });
      }
    }
    expect(await memberIds(url, 'bob', WS)).toEqual([ALICE, BOB].sort());
    expect((await grant('manage')).status).toBe(200);
    expect((await api(url, 'bob', 'POST', membersPath(WS), { userId: CAROL })).status).toBe(201);
  });

  it('answers 404 when a store does not implement the optional methods', async () => {
    const { listWorkspaceMembers, addWorkspaceMember, ...legacy } = seededStore();
    expect(listWorkspaceMembers).toBeTypeOf('function');
    expect(addWorkspaceMember).toBeTypeOf('function');
    const url = await start(legacy);
    for (const res of [
      await api(url, 'alice', 'GET', membersPath(WS)),
      await api(url, 'alice', 'POST', membersPath(WS), { userId: BOB }),
    ]) {
      expect(res.status).toBe(404);
      expect(errorCode(res.json)).toBe('workspace_not_found');
    }
  });
});

type Answer = { rows: unknown[] } | Error;

/** The app pool answers by SQL text; the admin pool fails on any use. */
function fakePostgres(answers: Readonly<Record<string, Answer>>) {
  const queries: string[] = [];
  const client = {
    query: async (sql: string) => {
      queries.push(sql);
      const answer = answers[sql] ?? { rows: [] };
      if (answer instanceof Error) throw answer;
      return answer;
    },
    release: () => undefined,
  };
  const forbidden = async () => {
    throw new Error('the admin pool must not be used');
  };
  const store = createPostgresWorkspacePageStore({
    pool: { connect: async () => client } as unknown as Pool,
    adminPool: { connect: forbidden, query: forbidden } as unknown as Pool,
  });
  // BEGIN and set_config come from withWorkspaceTransaction.
  return { store, domainQueries: () => queries.slice(2) };
}

function foreignKeyError(constraint: string): Error {
  return Object.assign(new Error('foreign key violation'), { code: '23503', constraint });
}

describe('workspace members in the Postgres store', () => {
  const isMember = { rows: [{ ok: 1 }] };
  const BEFORE_ADD = [MEMBERSHIP_SQL, LOCK_WORKSPACE_SQL, RESTRICTED_MEMBER_SQL];
  const bobRow = {
    user_id: BOB.toUpperCase(),
    display_name: 'Bob',
    created_at: new Date(T0),
    email: 'bob@example.test',
    oidc_subject: 'stub:bob',
  };
  const bob = { userId: BOB, displayName: 'Bob', createdAt: new Date(T0).toISOString() };

  it('stops after the membership check for callers who are not members', async () => {
    const { store, domainQueries } = fakePostgres({});
    const denied = { code: 'workspace_not_found' };
    await expect(store.listWorkspaceMembers?.(ALICE, WS)).rejects.toMatchObject(denied);
    expect(domainQueries()).toEqual([MEMBERSHIP_SQL, 'ROLLBACK']);
    const other = fakePostgres({});
    await expect(other.store.addWorkspaceMember?.(ALICE, WS, {})).rejects.toMatchObject(denied);
    expect(other.domainQueries()).toEqual([MEMBERSHIP_SQL, 'ROLLBACK']);
  });

  it('maps only the public member fields', async () => {
    const { store } = fakePostgres({
      [MEMBERSHIP_SQL]: isMember,
      [LIST_MEMBERS_SQL]: { rows: [bobRow] },
    });
    expect(await store.listWorkspaceMembers?.(ALICE, WS)).toEqual([bob]);
  });

  it.each([
    { inserted: [{ user_id: BOB }], added: true },
    { inserted: [], added: false },
  ])('reports added=$added from the insert in one transaction', async ({ inserted, added }) => {
    const { store, domainQueries } = fakePostgres({
      [MEMBERSHIP_SQL]: isMember,
      [ADD_MEMBER_SQL]: { rows: inserted },
      [MEMBER_BY_ID_SQL]: { rows: [bobRow] },
    });
    const result = await store.addWorkspaceMember?.(ALICE, WS, { userId: BOB });
    expect(result).toEqual({ member: bob, added });
    expect(domainQueries()).toEqual([...BEFORE_ADD, ADD_MEMBER_SQL, MEMBER_BY_ID_SQL, 'COMMIT']);
  });

  it('turns only the user foreign key violation into user_not_found', async () => {
    const add = (error: Error) => {
      const fake = fakePostgres({ [MEMBERSHIP_SQL]: isMember, [ADD_MEMBER_SQL]: error });
      return { ...fake, result: fake.store.addWorkspaceMember?.(ALICE, WS, { userId: GHOST }) };
    };
    const unknownUser = add(foreignKeyError('memberships_user_fk'));
    await expect(unknownUser.result).rejects.toMatchObject({ code: 'user_not_found' });
    expect(unknownUser.domainQueries()).toEqual([...BEFORE_ADD, ADD_MEMBER_SQL, 'ROLLBACK']);

    const other = foreignKeyError('memberships_workspace_fk');
    await expect(add(other).result).rejects.toBe(other);
  });
});
