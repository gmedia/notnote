import { describe, expect, it } from 'vitest';
import { ApiClientError, createWorkspaceAdminClient } from '../src/index.js';
import type { WorkspaceAdminClient } from '../src/index.js';
import { adminErrorMessage } from '../src/workspace-admin-client.js';

interface SentRequest {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Headers;
  readonly body: unknown;
}

function makeClient(answers: readonly Response[], workspaceId = 'ws', baseUrl?: string) {
  const queue = [...answers];
  const requests: SentRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    requests.push({
      url: String(input),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const next = queue.shift();
    if (next === undefined) throw new Error('Unexpected extra request');
    return next;
  };
  const client = createWorkspaceAdminClient({
    workspaceId,
    subject: 'alice',
    fetchImpl,
    ...(baseUrl === undefined ? {} : { baseUrl }),
  });
  return { client, requests };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const empty = () => new Response(null, { status: 204 });

const member = { userId: 'u1', displayName: 'Ann', createdAt: '2026-01-01T00:00:00.000Z' };
const group = { id: 'g1', name: 'Design', members: [{ userId: 'u1', displayName: 'Ann' }] };

interface Call {
  readonly name: string;
  readonly call: (client: WorkspaceAdminClient) => Promise<unknown>;
  readonly answer: () => Response;
  readonly method: string;
  readonly url: string;
  readonly body?: unknown;
  readonly result: unknown;
}

const CALLS: readonly Call[] = [
  {
    name: 'listMembers',
    call: (client) => client.listMembers(),
    answer: () => json(200, { members: [member] }),
    method: 'GET',
    url: '/v1/workspaces/ws%2F1/members',
    result: [member],
  },
  {
    name: 'addMember',
    call: (client) => client.addMember('u1'),
    answer: () => json(201, member),
    method: 'POST',
    url: '/v1/workspaces/ws%2F1/members',
    body: { userId: 'u1' },
    result: { member, added: true },
  },
  {
    name: 'listGroups',
    call: (client) => client.listGroups(),
    answer: () => json(200, { groups: [group] }),
    method: 'GET',
    url: '/v1/workspaces/ws%2F1/groups',
    result: [group],
  },
  {
    name: 'createGroup',
    call: (client) => client.createGroup('Design'),
    answer: () => json(201, group),
    method: 'POST',
    url: '/v1/workspaces/ws%2F1/groups',
    body: { name: 'Design' },
    result: group,
  },
  {
    name: 'renameGroup',
    call: (client) => client.renameGroup('g/1', 'Design'),
    answer: () => json(200, group),
    method: 'PATCH',
    url: '/v1/workspaces/ws%2F1/groups/g%2F1',
    body: { name: 'Design' },
    result: group,
  },
  {
    name: 'deleteGroup',
    call: (client) => client.deleteGroup('g/1'),
    answer: empty,
    method: 'DELETE',
    url: '/v1/workspaces/ws%2F1/groups/g%2F1',
    result: undefined,
  },
  {
    name: 'addGroupMember',
    call: (client) => client.addGroupMember('g/1', 'u?1'),
    answer: empty,
    method: 'PUT',
    url: '/v1/workspaces/ws%2F1/groups/g%2F1/members/u%3F1',
    result: undefined,
  },
  {
    name: 'removeGroupMember',
    call: (client) => client.removeGroupMember('g/1', 'u?1'),
    answer: empty,
    method: 'DELETE',
    url: '/v1/workspaces/ws%2F1/groups/g%2F1/members/u%3F1',
    result: undefined,
  },
];

describe('workspace admin client requests', () => {
  it.each(CALLS)('$name sends $method and returns the parsed answer', async (expected) => {
    const { client, requests } = makeClient([expected.answer()], 'ws/1');
    expect(await expected.call(client)).toEqual(expected.result);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.method).toBe(expected.method);
    expect(request?.url).toBe(expected.url);
    expect(request?.body).toEqual(expected.body);
    expect(request?.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(request?.headers.get('accept')).toBe('application/json');
    expect(request?.headers.get('content-type')).toBe(
      expected.body === undefined ? null : 'application/json',
    );
  });

  it('tells a new member from one who was a member already', async () => {
    const { client } = makeClient([json(201, member), json(200, member)]);
    expect(await client.addMember('u1')).toEqual({ member, added: true });
    expect(await client.addMember('u1')).toEqual({ member, added: false });
  });

  it.each([
    ['https://api.example.test/', 'https://api.example.test/v1/workspaces/ws/groups'],
    ['https://api.example.test///', 'https://api.example.test/v1/workspaces/ws/groups'],
    ['https://api.example.test/base', 'https://api.example.test/base/v1/workspaces/ws/groups'],
  ])('joins the base URL %s without a double slash', async (baseUrl, url) => {
    const { client, requests } = makeClient([json(200, { groups: [] })], 'ws', baseUrl);
    await client.listGroups();
    expect(requests[0]?.url).toBe(url);
  });

  it('refuses an invalid subject and sends nothing when it is created', () => {
    const { requests } = makeClient([]);
    expect(requests).toHaveLength(0);
    for (const subject of ['', 'a b', 'stub:alice']) {
      expect(() => createWorkspaceAdminClient({ workspaceId: 'ws', subject })).toThrow(
        'Invalid stub subject',
      );
    }
  });
});

describe('workspace admin client errors', () => {
  it.each([
    [400, 'invalid_body', 'Name is not valid'],
    [403, 'forbidden', 'Forbidden'],
    [404, 'group_not_found', 'Group not found'],
    [409, 'group_name_conflict', 'Group name already exists'],
    [409, 'manager_required', 'You cannot give up your own manage access'],
  ])('maps a %i %s of every call', async (status, code, message) => {
    for (const { call } of CALLS) {
      const { client } = makeClient([json(status, { error: { code, message } })]);
      const error: unknown = await call(client).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(ApiClientError);
      expect(error).toMatchObject({ status, code, message });
    }
  });

  it('reports a network failure', async () => {
    const { client } = makeClient([]);
    await expect(client.listMembers()).rejects.toMatchObject({ status: 0, code: 'network_error' });
  });

  it('explains a refusal, which the API sends without a text', async () => {
    const { client } = makeClient([json(403, { error: 'forbidden' })]);
    const error: unknown = await client.createGroup('x').catch((reason: unknown) => reason);
    expect(error).toMatchObject({ status: 403, code: 'forbidden' });
    expect(adminErrorMessage(error)).toBe(
      'Your own access is restricted, so you cannot change members or groups.',
    );
    expect(adminErrorMessage(new ApiClientError('Proxy', 403, null))).toBe('Proxy');
    expect(adminErrorMessage(new ApiClientError('User not found', 404, 'user_not_found'))).toBe(
      'User not found',
    );
    expect(adminErrorMessage(new TypeError('internal detail'))).toBe('Request failed');
  });
});

describe('workspace admin client answers', () => {
  it.each([
    null,
    [],
    {},
    { members: {} },
    { members: [null] },
    { members: [{ userId: 'u1', displayName: 'Ann' }] },
    { members: [{ ...member, userId: 1 }] },
    { members: [{ ...member, displayName: null }] },
  ])('refuses the member list %j', async (body) => {
    await expect(makeClient([json(200, body)]).client.listMembers()).rejects.toThrow('Invalid');
  });

  it.each([
    null,
    {},
    { groups: 'x' },
    { groups: [{ id: 'g1', name: 'Design' }] },
    { groups: [{ ...group, id: 1 }] },
    { groups: [{ ...group, members: [{ userId: 'u1' }] }] },
  ])('refuses the group list %j', async (body) => {
    await expect(makeClient([json(200, body)]).client.listGroups()).rejects.toThrow('Invalid');
  });

  it('refuses a malformed answer to a change', async () => {
    const { client } = makeClient([json(201, {}), json(201, {}), json(200, { id: 'g1' })]);
    await expect(client.addMember('u1')).rejects.toThrow('Invalid workspace member response');
    await expect(client.createGroup('x')).rejects.toThrow('Invalid workspace group response');
    await expect(client.renameGroup('g1', 'x')).rejects.toThrow('Invalid workspace group response');
  });
});
