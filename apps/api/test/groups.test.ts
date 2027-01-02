import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import type { InMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  CHAIN_GRANTS_CTE_SQL,
  DELETE_PAGE_GROUP_GRANT_SQL,
  GROUP_EXISTS_SQL,
  GROUP_MEMBER_SQL,
  LIST_PAGE_GROUP_GRANTS_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
  PAGE_ID_SQL,
  UPSERT_PAGE_GROUP_GRANT_SQL,
  createPostgresWorkspacePageStore,
} from '../src/postgres-store';
import { createApiServer } from '../src/server';

const WS = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const ADMIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const M1 = 'bbbbbbbb-0000-4000-8000-000000000002';
const M2 = 'cccccccc-0000-4000-8000-000000000003';
const M3 = 'dddddddd-0000-4000-8000-000000000004';
const OUT = 'eeeeeeee-0000-4000-8000-000000000005';

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

interface Res {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: unknown;
  readonly code: string | undefined;
}

async function start(
  store: InMemoryWorkspacePageStore = createInMemoryWorkspacePageStore({
    workspaces: [
      { id: WS, name: 'Team', slug: 'team', memberIds: [ADMIN, M1, M2, M3] },
      { id: WS_B, name: 'Other', slug: 'other', memberIds: [ADMIN, OUT] },
    ],
  }),
) {
  const server = createApiServer({ store });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  const url = `http://127.0.0.1:${address.port}`;
  const call = async (
    user: string | undefined,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Res> => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: {
        ...(user === undefined ? {} : { authorization: `Bearer stub:${user}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const json: unknown = text === '' ? undefined : JSON.parse(text);
    const error = (json as { error?: { code?: string } | string } | undefined)?.error;
    return {
      status: response.status,
      headers: response.headers,
      text,
      json,
      code: typeof error === 'string' ? error : error?.code,
    };
  };
  const pageLevel = async (user: string, pageId: string): Promise<string> => {
    if (store.pageAccessLevel === undefined) throw new Error('pageAccessLevel missing');
    return store.pageAccessLevel(user, WS, pageId);
  };
  return { url, call, store, pageLevel };
}

const groupsPath = (ws: string) => `/v1/workspaces/${ws}/groups`;
const groupPath = (ws: string, groupId: string) => `${groupsPath(ws)}/${groupId}`;
const groupMemberPath = (ws: string, groupId: string, userId: string) =>
  `${groupPath(ws, groupId)}/members/${userId}`;
const pageGrantsPath = (ws: string, pageId: string) =>
  `/v1/workspaces/${ws}/pages/${pageId}/grants`;
const pageGroupGrantPath = (ws: string, pageId: string, groupId: string) =>
  `${pageGrantsPath(ws, pageId)}/group/${groupId}`;
const dbGrantsPath = (ws: string, dbId: string) => `/v1/workspaces/${ws}/databases/${dbId}/grants`;
const dbGroupGrantPath = (ws: string, dbId: string, groupId: string) =>
  `${dbGrantsPath(ws, dbId)}/group/${groupId}`;

async function createGroup(
  call: Awaited<ReturnType<typeof start>>['call'],
  ws: string,
  name: string,
  user = ADMIN,
): Promise<string> {
  const res = await call(user, 'POST', groupsPath(ws), { name });
  expect(res.status, res.text).toBe(201);
  return (res.json as { id: string }).id;
}

async function createPage(
  call: Awaited<ReturnType<typeof start>>['call'],
  title: string,
  parentId: string | null = null,
): Promise<string> {
  const res = await call(ADMIN, 'POST', `/v1/workspaces/${WS}/pages`, { title, parentId });
  expect(res.status, res.text).toBe(201);
  return (res.json as { id: string }).id;
}

describe('workspace groups over HTTP (in-memory)', () => {
  it('creates, lists, renames, deletes and validates groups with exact shapes and admin-only refusals', async () => {
    const { call } = await start();

    expect((await call(M1, 'GET', groupsPath(WS))).json).toEqual({ groups: [] });
    const created = await call(ADMIN, 'POST', groupsPath(WS), { name: '  Editors  ' });
    expect(created.status, created.text).toBe(201);
    expect(Object.keys(created.json as object).sort()).toEqual(['id', 'members', 'name']);
    const editors = (created.json as { id: string }).id;
    expect(created.json).toEqual({ id: editors, name: 'Editors', members: [] });

    const designers = await createGroup(call, WS, 'Designers');
    const listed = await call(M1, 'GET', groupsPath(WS));
    expect(listed.status).toBe(200);
    expect(listed.json).toEqual({
      groups: [
        { id: designers, name: 'Designers', members: [] },
        { id: editors, name: 'Editors', members: [] },
      ],
    });

    const duplicate = await call(ADMIN, 'POST', groupsPath(WS), { name: 'Editors' });
    expect([duplicate.status, duplicate.code]).toEqual([409, 'group_name_conflict']);
    for (const body of [
      {},
      { name: '' },
      { name: '   ' },
      { name: 'x'.repeat(101) },
      { name: 'a\u0007b' },
      { name: 7 },
      { name: 'ok', extra: true },
    ]) {
      const res = await call(ADMIN, 'POST', groupsPath(WS), body);
      expect([res.status, res.code], JSON.stringify(body)).toEqual([400, 'invalid_body']);
    }

    const renamed = await call(ADMIN, 'PATCH', groupPath(WS, editors), { name: ' Writers ' });
    expect(renamed.status).toBe(200);
    expect(renamed.json).toEqual({ id: editors, name: 'Writers', members: [] });
    const sameName = await call(ADMIN, 'PATCH', groupPath(WS, editors), { name: 'Writers' });
    expect(sameName.status).toBe(200);
    const conflict = await call(ADMIN, 'PATCH', groupPath(WS, editors), { name: 'Designers' });
    expect([conflict.status, conflict.code]).toEqual([409, 'group_name_conflict']);
    expect((await call(ADMIN, 'PATCH', groupPath(WS, M3), { name: 'Nope' })).code).toBe(
      'group_not_found',
    );
    expect((await call(ADMIN, 'PATCH', groupPath(WS, 'not-a-uuid'), { name: 'Nope' })).status).toBe(
      400,
    );

    const otherGroup = await createGroup(call, WS_B, 'Other group');
    expect((await call(ADMIN, 'PATCH', groupPath(WS, otherGroup), { name: 'X' })).code).toBe(
      'group_not_found',
    );
    expect((await call(ADMIN, 'DELETE', groupPath(WS, otherGroup))).code).toBe('group_not_found');
    expect((await call(ADMIN, 'PUT', groupMemberPath(WS, otherGroup, M1))).code).toBe(
      'group_not_found',
    );

    for (const [method, path, body] of [
      ['GET', groupsPath(WS), undefined],
      ['POST', groupsPath(WS), { name: 'Nope' }],
      ['PATCH', groupPath(WS, editors), { name: 'Nope' }],
      ['DELETE', groupPath(WS, editors), undefined],
      ['PUT', groupMemberPath(WS, editors, M1), undefined],
      ['DELETE', groupMemberPath(WS, editors, M1), undefined],
    ] as const) {
      const res = await call(OUT, method, path, body);
      expect([res.status, res.code], `${method} ${path}`).toEqual([404, 'workspace_not_found']);
    }

    const removed = await call(ADMIN, 'DELETE', groupPath(WS, editors));
    expect(removed.status).toBe(204);
    expect(removed.text).toBe('');
    expect((await call(ADMIN, 'DELETE', groupPath(WS, editors))).code).toBe('group_not_found');
    expect(
      (await call(ADMIN, 'GET', groupsPath(WS))).json as { groups: { id: string }[] },
    ).toMatchObject({ groups: [{ id: designers, name: 'Designers' }] });
  });

  it('refuses a group from another workspace on grants and members without leaking it', async () => {
    const { call } = await start();
    const otherGroup = await createGroup(call, WS_B, 'Other workspace group');
    const pageId = await createPage(call, 'Page');
    const created = await call(ADMIN, 'POST', `/v1/workspaces/${WS}/databases`, {
      title: 'Tasks',
      properties: [{ name: 'Name', type: 'title' }],
    });
    const { id: dbId } = created.json as { id: string };

    for (const [method, path, body] of [
      ['PUT', pageGroupGrantPath(WS, pageId, otherGroup), { level: 'read' }],
      ['DELETE', pageGroupGrantPath(WS, pageId, otherGroup), undefined],
      ['PUT', dbGroupGrantPath(WS, dbId, otherGroup), { level: 'read' }],
      ['DELETE', dbGroupGrantPath(WS, dbId, otherGroup), undefined],
      ['PUT', groupMemberPath(WS, otherGroup, M1), undefined],
      ['DELETE', groupMemberPath(WS, otherGroup, M1), undefined],
    ] as const) {
      const res = await call(ADMIN, method, path, body);
      expect([res.status, res.code], `${method} ${path}`).toEqual([404, 'group_not_found']);
      expect(res.text).not.toContain(WS_B);
    }
    expect((await call(ADMIN, 'GET', pageGrantsPath(WS, pageId))).json).toEqual({
      grants: [],
      groupGrants: [],
    });
    expect((await call(ADMIN, 'GET', dbGrantsPath(WS, dbId))).json).toEqual({
      grants: [],
      groupGrants: [],
    });
    expect((await call(ADMIN, 'GET', groupsPath(WS_B))).json).toEqual({
      groups: [{ id: otherGroup, name: 'Other workspace group', members: [] }],
    });
  });

  it('drops database group grants when a deleted group id is reused', async () => {
    const groupId = '55555555-5555-4555-8555-555555555555';
    const store = createInMemoryWorkspacePageStore({
      workspaces: [{ id: WS, name: 'Team', slug: 'team', memberIds: [ADMIN, M1] }],
      createId: () => groupId,
    });
    const { call } = await start(store);
    expect((await call(ADMIN, 'POST', groupsPath(WS), { name: 'First' })).status).toBe(201);
    await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, M1));
    const created = await call(ADMIN, 'POST', `/v1/workspaces/${WS}/databases`, {
      title: 'Tasks',
      properties: [{ name: 'Name', type: 'title' }],
    });
    const { id: dbId } = created.json as { id: string };
    await call(ADMIN, 'PUT', dbGroupGrantPath(WS, dbId, groupId), { level: 'read' });
    expect((await call(ADMIN, 'GET', dbGrantsPath(WS, dbId))).json).toEqual({
      grants: [],
      groupGrants: [{ databaseId: dbId, groupId, level: 'read' }],
    });

    expect((await call(ADMIN, 'DELETE', groupPath(WS, groupId))).status).toBe(204);
    expect((await call(ADMIN, 'POST', groupsPath(WS), { name: 'Second' })).json).toMatchObject({
      id: groupId,
      name: 'Second',
      members: [],
    });
    expect((await call(ADMIN, 'GET', dbGrantsPath(WS, dbId))).json).toEqual({
      grants: [],
      groupGrants: [],
    });
  });

  it('adds and removes group members idempotently and validates the target', async () => {
    const { call } = await start();
    const groupId = await createGroup(call, WS, 'Editors');
    const added = await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, M1));
    expect(added.status).toBe(204);
    expect(added.text).toBe('');
    expect((await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, M1))).status).toBe(204);
    expect((await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, M2))).status).toBe(204);

    const listed = await call(M1, 'GET', groupsPath(WS));
    expect(listed.json).toEqual({
      groups: [
        {
          id: groupId,
          name: 'Editors',
          members: [
            { userId: M1, displayName: M1 },
            { userId: M2, displayName: M2 },
          ],
        },
      ],
    });
    expect((await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, OUT))).code).toBe(
      'user_not_found',
    );
    expect((await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, 'bad-user'))).status).toBe(400);

    const removed = await call(ADMIN, 'DELETE', groupMemberPath(WS, groupId, M1));
    expect(removed.status).toBe(204);
    expect((await call(ADMIN, 'DELETE', groupMemberPath(WS, groupId, M1))).status).toBe(204);
    const after = await call(ADMIN, 'GET', groupsPath(WS));
    expect(after.json).toEqual({
      groups: [{ id: groupId, name: 'Editors', members: [{ userId: M2, displayName: M2 }] }],
    });
  });

  it('resolves page access from group grants, user overrides, ancestor none and group deletion', async () => {
    const { call, pageLevel } = await start();
    const groupId = await createGroup(call, WS, 'Editors');
    await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, M1));
    const parent = await createPage(call, 'Parent');
    const child = await createPage(call, 'Findable child', parent);
    const sibling = await createPage(call, 'Sibling');

    const putGrant = await call(ADMIN, 'PUT', pageGroupGrantPath(WS, parent, groupId), {
      level: 'edit',
    });
    expect(putGrant.status, putGrant.text).toBe(200);
    expect(putGrant.json).toEqual({ pageId: parent, groupId, level: 'edit' });
    expect(await pageLevel(M1, parent)).toBe('edit');
    expect((await call(M1, 'GET', `/v1/workspaces/${WS}/pages`)).json).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: parent })]),
    );
    expect((await call(M1, 'PATCH', `/v1/pages/${parent}`, { title: 'Renamed' })).status).toBe(200);

    const listing = await call(ADMIN, 'GET', pageGrantsPath(WS, parent));
    expect(listing.status).toBe(200);
    expect(listing.json).toEqual({
      grants: [],
      groupGrants: [{ pageId: parent, groupId, level: 'edit' }],
    });
    expect((await call(ADMIN, 'GET', pageGrantsPath(WS, sibling))).json).toEqual({
      grants: [],
      groupGrants: [],
    });

    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, parent, groupId), { level: 'read' });
    expect(await pageLevel(M1, parent)).toBe('read');
    const deniedRename = await call(M1, 'PATCH', `/v1/pages/${parent}`, { title: 'No' });
    expect([deniedRename.status, deniedRename.code]).toEqual([403, 'forbidden']);
    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const res = await call(
        M1,
        method,
        method === 'GET' ? pageGrantsPath(WS, parent) : pageGroupGrantPath(WS, parent, groupId),
        method === 'PUT' ? { level: 'manage' } : undefined,
      );
      expect(res.status, method).toBe(403);
      expect(res.code).toBe('forbidden');
    }

    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, parent, groupId), { level: 'none' });
    expect(await pageLevel(M1, parent)).toBe('none');
    expect(await pageLevel(M1, child)).toBe('none');
    const hiddenList = (await call(M1, 'GET', `/v1/workspaces/${WS}/pages`)).json as {
      id: string;
    }[];
    expect(hiddenList.map((page) => page.id)).not.toContain(parent);
    expect(hiddenList.map((page) => page.id)).not.toContain(child);
    expect((await call(M1, 'GET', `/v1/workspaces/${WS}/search?q=Findable`)).json).toEqual({
      pages: [],
    });

    await call(ADMIN, 'DELETE', pageGroupGrantPath(WS, parent, groupId));
    expect(await pageLevel(M1, parent)).toBe('manage');
    expect(await pageLevel(M1, child)).toBe('manage');

    // A group grant of none on an ancestor hides the subtree in lists, but a positive grant on the
    // child still wins for single-page checks (nearest explicit grant).
    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, parent, groupId), { level: 'none' });
    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, child, groupId), { level: 'edit' });
    expect(await pageLevel(M1, child)).toBe('edit');
    const subtree = (await call(M1, 'GET', `/v1/workspaces/${WS}/pages`)).json as {
      id: string;
    }[];
    expect(subtree.map((page) => page.id)).not.toContain(child);
    expect((await call(M1, 'GET', `/v1/workspaces/${WS}/search?q=Findable`)).json).toEqual({
      pages: [],
    });

    // An explicit user grant wins over the group grant at the same page, including none.
    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, sibling, groupId), { level: 'edit' });
    expect(await pageLevel(M1, sibling)).toBe('edit');
    await call(ADMIN, 'PUT', `${pageGrantsPath(WS, sibling)}/${M1}`, { level: 'read' });
    expect(await pageLevel(M1, sibling)).toBe('read');
    expect((await call(M1, 'PATCH', `/v1/pages/${sibling}`, { title: 'No' })).status).toBe(403);
    await call(ADMIN, 'PUT', `${pageGrantsPath(WS, sibling)}/${M1}`, { level: 'none' });
    expect(await pageLevel(M1, sibling)).toBe('none');
    const hiddenSibling = (await call(M1, 'GET', `/v1/workspaces/${WS}/pages`)).json as {
      id: string;
    }[];
    expect(hiddenSibling.map((page) => page.id)).not.toContain(sibling);
    await call(ADMIN, 'DELETE', `${pageGrantsPath(WS, sibling)}/${M1}`);
    expect(await pageLevel(M1, sibling)).toBe('edit');

    // Deleting the group removes its grants from the list and from access.
    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, sibling, groupId), { level: 'none' });
    expect(await pageLevel(M1, sibling)).toBe('none');
    expect((await call(ADMIN, 'DELETE', groupPath(WS, groupId))).status).toBe(204);
    expect(await pageLevel(M1, sibling)).toBe('manage');
    expect((await call(ADMIN, 'GET', pageGrantsPath(WS, sibling))).json).toEqual({
      grants: [],
      groupGrants: [],
    });
  });

  it('enforces group grant validation, manager requirement and self-lowering refusal', async () => {
    const { call } = await start();
    const groupId = await createGroup(call, WS, 'Editors');
    await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, M1));
    const pageId = await createPage(call, 'Page');

    for (const body of [
      { level: 'admin' },
      { level: 'read', extra: true },
      { level: 'read', groupId: M3 },
      {},
    ]) {
      const res = await call(ADMIN, 'PUT', pageGroupGrantPath(WS, pageId, groupId), body);
      expect([res.status, res.code], JSON.stringify(body)).toEqual([400, 'invalid_body']);
    }
    expect(
      (await call(ADMIN, 'PUT', pageGroupGrantPath(WS, pageId, M2), { level: 'read' })).code,
    ).toBe('group_not_found');
    expect((await call(ADMIN, 'DELETE', pageGroupGrantPath(WS, pageId, M2))).code).toBe(
      'group_not_found',
    );
    expect(
      (await call(OUT, 'PUT', pageGroupGrantPath(WS, pageId, groupId), { level: 'read' })).code,
    ).toBe('forbidden');
    expect((await call(OUT, 'GET', pageGrantsPath(WS, pageId))).code).toBe('forbidden');

    const selfGroup = await createGroup(call, WS, 'Admins');
    await call(ADMIN, 'PUT', groupMemberPath(WS, selfGroup, ADMIN));
    const lowered = await call(ADMIN, 'PUT', pageGroupGrantPath(WS, pageId, selfGroup), {
      level: 'read',
    });
    expect([lowered.status, lowered.code]).toEqual([409, 'manager_required']);
    const managed = await call(ADMIN, 'PUT', pageGroupGrantPath(WS, pageId, selfGroup), {
      level: 'manage',
    });
    expect(managed.status).toBe(200);
    expect((await call(ADMIN, 'DELETE', pageGroupGrantPath(WS, pageId, selfGroup))).status).toBe(
      204,
    );
  });

  it('blocks a member restricted only through a group from managing groups or adding members', async () => {
    const { call } = await start();
    const groupId = await createGroup(call, WS, 'Editors');
    await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, M1));
    const pageId = await createPage(call, 'Page');
    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, pageId, groupId), { level: 'read' });

    expect((await call(M1, 'GET', groupsPath(WS))).status).toBe(200);
    for (const [method, path, body] of [
      ['POST', groupsPath(WS), { name: 'Second' }],
      ['PATCH', groupPath(WS, groupId), { name: 'Renamed' }],
      ['DELETE', groupPath(WS, groupId), undefined],
      ['PUT', groupMemberPath(WS, groupId, M2), undefined],
      ['DELETE', groupMemberPath(WS, groupId, M2), undefined],
      ['POST', `/v1/workspaces/${WS}/members`, { userId: M2 }],
    ] as const) {
      const res = await call(M1, method, path, body);
      expect([res.status, res.code], `${method} ${path}`).toEqual([403, 'forbidden']);
    }

    // A positive group grant below manage on another group does not hide the restriction.
    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, pageId, groupId), { level: 'manage' });
    expect((await call(M1, 'POST', `/v1/workspaces/${WS}/members`, { userId: OUT })).status).toBe(
      201,
    );
  });

  it('blocks a member restricted only by a database group grant from managing groups or adding members', async () => {
    const { call } = await start();
    const groupId = await createGroup(call, WS, 'Database restricted');
    await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, M1));
    const created = await call(ADMIN, 'POST', `/v1/workspaces/${WS}/databases`, {
      title: 'Restricted database',
      properties: [{ name: 'Name', type: 'title' }],
    });
    const { id: dbId } = created.json as { id: string };
    await call(ADMIN, 'PUT', dbGroupGrantPath(WS, dbId, groupId), { level: 'read' });

    expect((await call(M1, 'GET', groupsPath(WS))).status).toBe(200);
    for (const [method, path, body] of [
      ['POST', groupsPath(WS), { name: 'Second' }],
      ['PATCH', groupPath(WS, groupId), { name: 'Renamed' }],
      ['DELETE', groupPath(WS, groupId), undefined],
      ['PUT', groupMemberPath(WS, groupId, M2), undefined],
      ['DELETE', groupMemberPath(WS, groupId, M2), undefined],
      ['POST', `/v1/workspaces/${WS}/members`, { userId: OUT }],
    ] as const) {
      const res = await call(M1, method, path, body);
      expect([res.status, res.code], `${method} ${path}`).toEqual([403, 'forbidden']);
    }

    await call(ADMIN, 'PUT', dbGroupGrantPath(WS, dbId, groupId), { level: 'manage' });
    expect((await call(M1, 'POST', groupsPath(WS), { name: 'Second' })).status).toBe(201);
  });

  it('refuses to add the caller to a group when that would restrict them', async () => {
    const { call } = await start();
    const groupId = await createGroup(call, WS, 'Lockout');
    const pageId = await createPage(call, 'Private');
    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, pageId, groupId), { level: 'none' });

    const selfAdd = await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, ADMIN));
    expect([selfAdd.status, selfAdd.code]).toEqual([409, 'manager_required']);
    expect((await call(ADMIN, 'GET', groupsPath(WS))).json).toEqual({
      groups: [{ id: groupId, name: 'Lockout', members: [] }],
    });

    const renamed = await call(ADMIN, 'PATCH', groupPath(WS, groupId), {
      name: 'Still manageable',
    });
    expect(renamed.status).toBe(200);
    expect((await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, M1))).status).toBe(204);
    expect((await call(ADMIN, 'DELETE', groupMemberPath(WS, groupId, M1))).status).toBe(204);
    expect((await call(ADMIN, 'GET', groupsPath(WS))).json).toEqual({
      groups: [{ id: groupId, name: 'Still manageable', members: [] }],
    });
  });

  it('resolves database access, rows and grants from group grants with user overrides', async () => {
    const { call } = await start();
    const groupId = await createGroup(call, WS, 'Editors');
    await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, M1));
    const created = await call(ADMIN, 'POST', `/v1/workspaces/${WS}/databases`, {
      title: 'Tasks',
      properties: [{ name: 'Name', type: 'title' }],
    });
    expect(created.status, created.text).toBe(201);
    const { id: dbId, dataSourceId } = created.json as { id: string; dataSourceId: string };
    const row = await call(
      ADMIN,
      'POST',
      `/v1/workspaces/${WS}/data-sources/${dataSourceId}/rows`,
      {
        values: { Name: 'Row 1' },
      },
    );
    expect(row.status, row.text).toBe(201);

    const put = await call(ADMIN, 'PUT', dbGroupGrantPath(WS, dbId, groupId), { level: 'edit' });
    expect(put.status, put.text).toBe(200);
    expect(put.json).toEqual({ databaseId: dbId, groupId, level: 'edit' });
    const listed = await call(ADMIN, 'GET', dbGrantsPath(WS, dbId));
    expect(listed.json).toEqual({
      grants: [],
      groupGrants: [{ databaseId: dbId, groupId, level: 'edit' }],
    });
    expect((await call(M1, 'GET', `/v1/workspaces/${WS}/databases/${dbId}`)).status).toBe(200);
    expect(
      (await call(M1, 'PATCH', `/v1/workspaces/${WS}/databases/${dbId}`, { title: 'Renamed' }))
        .status,
    ).toBe(200);
    expect(
      (await call(M1, 'GET', `/v1/workspaces/${WS}/data-sources/${dataSourceId}/rows`)).status,
    ).toBe(200);

    await call(ADMIN, 'PUT', dbGroupGrantPath(WS, dbId, groupId), { level: 'read' });
    expect(
      (await call(M1, 'PATCH', `/v1/workspaces/${WS}/databases/${dbId}`, { title: 'No' })).status,
    ).toBe(403);
    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const res = await call(
        M1,
        method,
        method === 'GET' ? dbGrantsPath(WS, dbId) : dbGroupGrantPath(WS, dbId, groupId),
        method === 'PUT' ? { level: 'manage' } : undefined,
      );
      expect(res.status, method).toBe(403);
    }
    expect(
      (
        await call(
          M1,
          'PATCH',
          `/v1/workspaces/${WS}/data-sources/${dataSourceId}/rows/${(row.json as { id: string }).id}`,
          {
            values: { Name: 'No' },
          },
        )
      ).status,
    ).toBe(403);

    await call(ADMIN, 'PUT', dbGroupGrantPath(WS, dbId, groupId), { level: 'none' });
    expect((await call(M1, 'GET', `/v1/workspaces/${WS}/databases/${dbId}`)).code).toBe(
      'database_not_found',
    );
    expect((await call(M1, 'GET', `/v1/workspaces/${WS}/databases`)).json).toEqual({
      databases: [],
    });
    expect(
      (await call(M1, 'GET', `/v1/workspaces/${WS}/data-sources/${dataSourceId}/rows`)).code,
    ).toBe('data_source_not_found');

    // An explicit user database grant wins over the group grant.
    await call(ADMIN, 'PUT', dbGroupGrantPath(WS, dbId, groupId), { level: 'edit' });
    await call(ADMIN, 'PUT', `${dbGrantsPath(WS, dbId)}/${M1}`, { level: 'read' });
    expect(
      (await call(M1, 'PATCH', `/v1/workspaces/${WS}/databases/${dbId}`, { title: 'No' })).status,
    ).toBe(403);
    await call(ADMIN, 'PUT', `${dbGrantsPath(WS, dbId)}/${M1}`, { level: 'none' });
    expect((await call(M1, 'GET', `/v1/workspaces/${WS}/databases/${dbId}`)).code).toBe(
      'database_not_found',
    );
    await call(ADMIN, 'DELETE', `${dbGrantsPath(WS, dbId)}/${M1}`);
    expect((await call(M1, 'GET', `/v1/workspaces/${WS}/databases/${dbId}`)).status).toBe(200);

    for (const body of [{ level: 'admin' }, { level: 'read', extra: true }, {}]) {
      const res = await call(ADMIN, 'PUT', dbGroupGrantPath(WS, dbId, groupId), body);
      expect([res.status, res.code], JSON.stringify(body)).toEqual([400, 'invalid_body']);
    }
    expect((await call(ADMIN, 'PUT', dbGroupGrantPath(WS, dbId, M2), { level: 'read' })).code).toBe(
      'group_not_found',
    );
    expect((await call(ADMIN, 'DELETE', dbGroupGrantPath(WS, dbId, M2))).code).toBe(
      'group_not_found',
    );
    expect(
      (await call(OUT, 'PUT', dbGroupGrantPath(WS, dbId, groupId), { level: 'read' })).code,
    ).toBe('workspace_not_found');

    // Deleting the group removes its database grant from the list and from access.
    await call(ADMIN, 'PUT', dbGroupGrantPath(WS, dbId, groupId), { level: 'none' });
    expect((await call(M1, 'GET', `/v1/workspaces/${WS}/databases/${dbId}`)).code).toBe(
      'database_not_found',
    );
    expect((await call(ADMIN, 'DELETE', groupPath(WS, groupId))).status).toBe(204);
    expect((await call(ADMIN, 'GET', dbGrantsPath(WS, dbId))).json).toEqual({
      grants: [],
      groupGrants: [],
    });
    expect((await call(M1, 'GET', `/v1/workspaces/${WS}/databases/${dbId}`)).status).toBe(200);
  });

  it("refuses to revoke the caller's own database grant when a group grant would leave them without manage", async () => {
    const { call } = await start();
    const groupId = await createGroup(call, WS, 'Db override');
    await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, M1));
    const created = await call(ADMIN, 'POST', `/v1/workspaces/${WS}/databases`, {
      title: 'Tasks',
      properties: [{ name: 'Name', type: 'title' }],
    });
    const { id: dbId } = created.json as { id: string };
    await call(ADMIN, 'PUT', dbGroupGrantPath(WS, dbId, groupId), { level: 'none' });
    await call(ADMIN, 'PUT', `${dbGrantsPath(WS, dbId)}/${M1}`, { level: 'manage' });
    expect((await call(M1, 'GET', `/v1/workspaces/${WS}/databases/${dbId}`)).status).toBe(200);

    const refused = await call(M1, 'DELETE', `${dbGrantsPath(WS, dbId)}/${M1}`);
    expect([refused.status, refused.code]).toEqual([409, 'manager_required']);
    expect((await call(ADMIN, 'GET', dbGrantsPath(WS, dbId))).json).toEqual({
      grants: [{ databaseId: dbId, userId: M1, level: 'manage' }],
      groupGrants: [{ databaseId: dbId, groupId, level: 'none' }],
    });
    expect(
      (
        await call(M1, 'PATCH', `/v1/workspaces/${WS}/databases/${dbId}`, {
          title: 'Still managed',
        })
      ).status,
    ).toBe(200);

    await call(ADMIN, 'PUT', dbGroupGrantPath(WS, dbId, groupId), { level: 'manage' });
    expect((await call(M1, 'DELETE', `${dbGrantsPath(WS, dbId)}/${M1}`)).status).toBe(204);
    expect((await call(ADMIN, 'GET', dbGrantsPath(WS, dbId))).json).toEqual({
      grants: [],
      groupGrants: [{ databaseId: dbId, groupId, level: 'manage' }],
    });
  });

  it('applies group grants to comments and page trash', async () => {
    const { call } = await start();
    const groupId = await createGroup(call, WS, 'Editors');
    await call(ADMIN, 'PUT', groupMemberPath(WS, groupId, M1));
    const pageId = await createPage(call, 'Discuss');
    const threadsPath = `/v1/workspaces/${WS}/pages/${pageId}/threads`;
    const threadBody = { parts: [{ type: 'text', text: 'hello' }], anchor: null };

    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, pageId, groupId), { level: 'comment' });
    expect((await call(M1, 'POST', threadsPath, threadBody)).status).toBe(201);
    expect((await call(M1, 'GET', threadsPath)).status).toBe(200);
    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, pageId, groupId), { level: 'read' });
    expect((await call(M1, 'POST', threadsPath, threadBody)).status).toBe(403);
    expect((await call(M1, 'GET', threadsPath)).status).toBe(200);
    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, pageId, groupId), { level: 'none' });
    expect((await call(M1, 'GET', threadsPath)).code).toBe('page_not_found');

    const trashable = await createPage(call, 'Trash me');
    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, trashable, groupId), { level: 'edit' });
    expect((await call(M1, 'POST', `/v1/pages/${trashable}/trash`)).status).toBe(403);
    await call(ADMIN, 'PUT', pageGroupGrantPath(WS, trashable, groupId), { level: 'manage' });
    expect((await call(M1, 'POST', `/v1/pages/${trashable}/trash`)).status).toBe(204);
    expect((await call(M1, 'GET', `/v1/workspaces/${WS}/trash`)).status).toBe(200);
    expect((await call(M1, 'POST', `/v1/pages/${trashable}/restore`)).status).toBe(200);
  });
});

describe('Postgres group grant store with a fake pool', () => {
  it('binds the group grant SQL, checks manage and refuses self-lowering', async () => {
    const pageId = '33333333-3333-4333-8333-333333333333';
    const groupId = '44444444-4444-4444-8444-444444444444';
    const grants = new Map<string, { page_id: string; group_id: string; level: string }>();
    const sqls: string[] = [];
    const paramsSeen: unknown[][] = [];
    let inGroup = false;
    const runSql = (sql: string, params: unknown[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.startsWith('SELECT set_config')) return { rows: [] };
      sqls.push(sql);
      paramsSeen.push(params);
      if (sql === MEMBERSHIP_SQL) {
        return { rows: String(params[1]) === M1 ? [{ ok: 1 }] : [] };
      }
      if (sql === LOCK_WORKSPACE_SQL) return { rows: [{ id: params[0] }] };
      if (sql === PAGE_ID_SQL) {
        return String(params[0]) === WS && String(params[1]) === pageId
          ? { rows: [{ id: pageId }] }
          : { rows: [] };
      }
      if (sql === CHAIN_GRANTS_CTE_SQL) {
        return { rows: [{ page_id: pageId, depth: 0, level: 'manage' }] };
      }
      if (sql === GROUP_EXISTS_SQL) {
        return String(params[0]) === WS && String(params[1]) === groupId
          ? { rows: [{ ok: 1 }] }
          : { rows: [] };
      }
      if (sql === GROUP_MEMBER_SQL) return { rows: inGroup ? [{ ok: 1 }] : [] };
      if (sql === UPSERT_PAGE_GROUP_GRANT_SQL) {
        const [ws, page, group, level] = params.map(String);
        const row = { page_id: String(page), group_id: String(group), level: String(level) };
        grants.set(`${String(ws)}:${String(page)}:${String(group)}`, row);
        return { rows: [row] };
      }
      if (sql === LIST_PAGE_GROUP_GRANTS_SQL) {
        return {
          rows: [...grants.values()]
            .filter((g) => g.page_id === String(params[1]))
            .sort((a, b) => (a.group_id < b.group_id ? -1 : 1)),
        };
      }
      if (sql === DELETE_PAGE_GROUP_GRANT_SQL) {
        const removed = grants.delete(
          `${String(params[0])}:${String(params[1])}:${String(params[2])}`,
        );
        return { rows: [], rowCount: removed ? 1 : 0 };
      }
      throw new Error(`unexpected SQL in fake pool: ${sql}`);
    };
    const client = {
      connection: { stream: { write: () => true } },
      query: async (sql: string, params: unknown[] = []) => runSql(sql, params),
      release: () => {},
    };
    const pool = {
      connect: async () => client,
      query: async () => {
        throw new Error('pool.query must not be used');
      },
    } as unknown as Pool;
    const adminPool = {
      query: async () => {
        throw new Error('adminPool must not be used');
      },
    } as unknown as Pool;
    const store = createPostgresWorkspacePageStore({ pool, adminPool });
    if (
      store.putPageGroupGrant === undefined ||
      store.listPageGroupGrants === undefined ||
      store.deletePageGroupGrant === undefined
    ) {
      throw new Error('group grant methods missing');
    }

    const put = await store.putPageGroupGrant(M1, WS, pageId, groupId, 'edit');
    expect(put).toEqual({ pageId, groupId, level: 'edit' });
    expect(sqls).toEqual([
      MEMBERSHIP_SQL,
      LOCK_WORKSPACE_SQL,
      PAGE_ID_SQL,
      CHAIN_GRANTS_CTE_SQL,
      GROUP_EXISTS_SQL,
      GROUP_MEMBER_SQL,
      UPSERT_PAGE_GROUP_GRANT_SQL,
    ]);
    expect(paramsSeen.at(-1)).toEqual([WS, pageId, groupId, 'edit']);

    const listed = await store.listPageGroupGrants(M1, WS, pageId);
    expect(listed).toEqual([{ pageId, groupId, level: 'edit' }]);

    inGroup = true;
    await expect(store.putPageGroupGrant(M1, WS, pageId, groupId, 'read')).rejects.toMatchObject({
      code: 'manager_required',
    });
    expect(grants.get(`${WS}:${pageId}:${groupId}`)?.level).toBe('edit');

    await expect(store.putPageGroupGrant(M1, WS, pageId, M2, 'read')).rejects.toMatchObject({
      code: 'group_not_found',
    });
    await expect(store.listPageGroupGrants(M1, WS, randomUUID())).rejects.toMatchObject({
      code: 'page_not_found',
    });

    inGroup = false;
    await store.deletePageGroupGrant(M1, WS, pageId, groupId);
    expect(grants.size).toBe(0);
    sqls.length = 0;
    await expect(store.deletePageGroupGrant(M1, WS, pageId, M2)).rejects.toMatchObject({
      code: 'group_not_found',
    });
  });
});
