import {
  checkedId,
  isListOf,
  isRecord,
  read,
  write,
  type SdkReadOptions,
  type SdkWriteOptions,
  type SendRequest,
} from './api-call.js';

export interface Workspace {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  /** ISO timestamp. */
  readonly createdAt: string;
}

export interface CreateWorkspaceInput {
  readonly name: string;
  readonly slug: string;
}

export interface WorkspacesApi {
  readonly list: (options?: SdkReadOptions) => Promise<readonly Workspace[]>;
  readonly create: (input: CreateWorkspaceInput, options?: SdkWriteOptions) => Promise<Workspace>;
  readonly get: (id: string, options?: SdkReadOptions) => Promise<Workspace>;
  readonly rename: (id: string, name: string, options?: SdkWriteOptions) => Promise<Workspace>;
}

export function createWorkspacesApi(send: SendRequest): WorkspacesApi {
  return {
    async list(options) {
      return read(
        send,
        { name: 'workspaces.list', path: '/v1/workspaces', accepts: isWorkspaceList },
        options,
      );
    },
    async create({ name, slug }, options) {
      return write(
        send,
        {
          name: 'workspaces.create',
          method: 'POST',
          path: '/v1/workspaces',
          json: { name, slug },
          accepts: isWorkspace,
        },
        options,
      );
    },
    async get(id, options) {
      return read(
        send,
        {
          name: 'workspaces.get',
          path: `/v1/workspaces/${checkedId('id', id)}`,
          accepts: isWorkspace,
        },
        options,
      );
    },
    async rename(id, name, options) {
      return write(
        send,
        {
          name: 'workspaces.rename',
          method: 'PATCH',
          path: `/v1/workspaces/${checkedId('id', id)}`,
          json: { name },
          accepts: isWorkspace,
        },
        options,
      );
    },
  };
}

function isWorkspace(value: unknown): value is Workspace {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['name'] === 'string' &&
    typeof value['slug'] === 'string' &&
    typeof value['createdAt'] === 'string'
  );
}

function isWorkspaceList(value: unknown): value is readonly Workspace[] {
  return isListOf(value, isWorkspace);
}
