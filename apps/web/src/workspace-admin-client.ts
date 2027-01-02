import {
  ApiClientError,
  formatRequestError,
  isValidStubSubject,
  parseErrorMessage,
} from './api.js';

export interface WorkspaceMember {
  readonly userId: string;
  readonly displayName: string;
  readonly createdAt: string;
}

export interface GroupMember {
  readonly userId: string;
  readonly displayName: string;
}

export interface WorkspaceGroup {
  readonly id: string;
  readonly name: string;
  readonly members: readonly GroupMember[];
}

export interface WorkspaceAdminClientOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface WorkspaceAdminClient {
  listMembers(): Promise<readonly WorkspaceMember[]>;
  /** `added` is `false` when the user was a member already. */
  addMember(userId: string): Promise<{ readonly member: WorkspaceMember; readonly added: boolean }>;
  listGroups(): Promise<readonly WorkspaceGroup[]>;
  createGroup(name: string): Promise<WorkspaceGroup>;
  renameGroup(groupId: string, name: string): Promise<WorkspaceGroup>;
  deleteGroup(groupId: string): Promise<void>;
  addGroupMember(groupId: string, userId: string): Promise<void>;
  removeGroupMember(groupId: string, userId: string): Promise<void>;
}

export type CreateWorkspaceAdminClient = (options: {
  readonly workspaceId: string;
  readonly subject: string;
}) => WorkspaceAdminClient;

/** The API sends `forbidden` without a text, and here it has only one reason. */
export function adminErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError && error.status === 403 && error.code === 'forbidden') {
    return 'Your own access is restricted, so you cannot change members or groups.';
  }
  return formatRequestError(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMember(value: unknown): WorkspaceMember {
  if (
    !isRecord(value) ||
    typeof value['userId'] !== 'string' ||
    typeof value['displayName'] !== 'string' ||
    typeof value['createdAt'] !== 'string'
  ) {
    throw new Error('Invalid workspace member response');
  }
  return {
    userId: value['userId'],
    displayName: value['displayName'],
    createdAt: value['createdAt'],
  };
}

function parseGroupMember(value: unknown): GroupMember {
  if (
    !isRecord(value) ||
    typeof value['userId'] !== 'string' ||
    typeof value['displayName'] !== 'string'
  ) {
    throw new Error('Invalid workspace group response');
  }
  return { userId: value['userId'], displayName: value['displayName'] };
}

function parseGroup(value: unknown): WorkspaceGroup {
  if (
    !isRecord(value) ||
    typeof value['id'] !== 'string' ||
    typeof value['name'] !== 'string' ||
    !Array.isArray(value['members'])
  ) {
    throw new Error('Invalid workspace group response');
  }
  return {
    id: value['id'],
    name: value['name'],
    members: value['members'].map(parseGroupMember),
  };
}

export function createWorkspaceAdminClient(
  options: WorkspaceAdminClientOptions,
): WorkspaceAdminClient {
  const subject = options.subject;
  if (!isValidStubSubject(subject)) throw new Error('Invalid stub subject');
  const rawBase = options.baseUrl ?? '';
  let baseEnd = rawBase.length;
  while (baseEnd > 0 && rawBase.charCodeAt(baseEnd - 1) === 47) {
    baseEnd -= 1;
  }
  const workspaceUrl = `${rawBase.slice(0, baseEnd)}/v1/workspaces/${encodeURIComponent(options.workspaceId)}`;
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  const send = async (
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    body?: Readonly<Record<string, string>>,
  ): Promise<Response> => {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer stub:${subject}`,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await fetchImpl(`${workspaceUrl}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ApiClientError('Could not reach the API', 0, 'network_error');
    }
    if (!res.ok) {
      const failure = await parseErrorMessage(res);
      throw new ApiClientError(failure.message, res.status, failure.code);
    }
    return res;
  };

  const groupPath = (groupId: string): string => `/groups/${encodeURIComponent(groupId)}`;
  const groupMemberPath = (groupId: string, userId: string): string =>
    `${groupPath(groupId)}/members/${encodeURIComponent(userId)}`;

  return {
    async listMembers() {
      const data: unknown = await (await send('/members', 'GET')).json();
      if (!isRecord(data) || !Array.isArray(data['members'])) {
        throw new Error('Invalid workspace members response');
      }
      return data['members'].map(parseMember);
    },
    async addMember(userId) {
      const res = await send('/members', 'POST', { userId });
      const data: unknown = await res.json();
      return { member: parseMember(data), added: res.status === 201 };
    },
    async listGroups() {
      const data: unknown = await (await send('/groups', 'GET')).json();
      if (!isRecord(data) || !Array.isArray(data['groups'])) {
        throw new Error('Invalid workspace groups response');
      }
      return data['groups'].map(parseGroup);
    },
    async createGroup(name) {
      const data: unknown = await (await send('/groups', 'POST', { name })).json();
      return parseGroup(data);
    },
    async renameGroup(groupId, name) {
      const data: unknown = await (await send(groupPath(groupId), 'PATCH', { name })).json();
      return parseGroup(data);
    },
    async deleteGroup(groupId) {
      await send(groupPath(groupId), 'DELETE');
    },
    async addGroupMember(groupId, userId) {
      await send(groupMemberPath(groupId, userId), 'PUT');
    },
    async removeGroupMember(groupId, userId) {
      await send(groupMemberPath(groupId, userId), 'DELETE');
    },
  };
}
